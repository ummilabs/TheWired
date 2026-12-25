/**
 * What an account deletion takes: what is from before the request. The purge
 * may run again or late (a step failed, the backend was restarted), and by then
 * the account may be in use again.
 *
 * DELETE /account itself is tested in test/routes/account.test.ts.
 * Harness TRUNCATEs app.* between tests; relay.* rows and files are cleaned here.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { eq, ne, sql, type SQL } from "drizzle-orm";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { ownerRows, sha256Hex } from "../helpers/media.js";
import { JAYDEE, LUNA, MARCUS, SAGE } from "../helpers/testUsers.js";
import { deleteRelayEventsByPubkey, insertMusicEvent, insertRelayEvent } from "../helpers/relayEvents.js";
import { db } from "../../src/db/connection.js";
import { config } from "../../src/config.js";
import { getRedis } from "../../src/lib/redis.js";
import { getMeilisearchClient } from "../../src/lib/meilisearch.js";
import { blobOwners, blobs, blobScopes } from "../../src/db/schema/blobs.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { invites } from "../../src/db/schema/invites.js";
import { memberRoles, spaceFeedSources, spaceMembers } from "../../src/db/schema/members.js";
import { musicUploads } from "../../src/db/schema/music.js";
import { notificationPreferences, watchedBy } from "../../src/db/schema/notifications.js";
import { nip05Identities } from "../../src/db/schema/nip05.js";
import { memberOnboardingState } from "../../src/db/schema/onboarding.js";
import { spaceRoles } from "../../src/db/schema/permissions.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import { relayTunnels } from "../../src/db/schema/relays.js";
import { accountDeletions, type OwnedSpacesMode } from "../../src/db/schema/reports.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { accountDeletionService } from "../../src/services/accountDeletionService.js";
import { lockBlob, recordBlobOwner, type Tx } from "../../src/services/blobStore.js";
import { cloudflareTunnelService } from "../../src/services/cloudflareTunnelService.js";
import { musicService } from "../../src/services/musicService.js";
import { relayDeletionRequests } from "../../src/services/relayDeletionRequests.js";
import { suspensionService } from "../../src/services/suspensionService.js";

const pk = MARCUS.pubkey;
const others = [SAGE.pubkey, LUNA.pubkey, JAYDEE.pubkey];
const BLOB_DIR = resolve(process.cwd(), config.blobDir);

let server: FastifyInstance;
beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await cleanRelay();
  await closeTestServer();
});
beforeEach(async () => {
  await cleanRelay();
  await getRedis().flushdb();
  vi.clearAllMocks();
  await db.insert(spaces).values(
    (["before", "after"] as const).map((when) => ({
      id: `joined-${when}`, name: when, hostRelay: "wss://relay.test", creatorPubkey: SAGE.pubkey, createdAt: 1, memberCount: 2,
    })),
  );
});

async function cleanRelay() {
  await deleteRelayEventsByPubkey([pk, ...others]);
  await db.execute(sql`DELETE FROM relay.groups WHERE group_id LIKE 'bounds-%'`);
  await db.execute(sql`DELETE FROM relay.vanished WHERE pubkey = ${pk}`);
  await db.execute(sql`DELETE FROM relay.deleted_events WHERE deleted_by = ${pk}`);
  await db.execute(sql`DELETE FROM relay.suspended_pubkeys WHERE pubkey = ${pk}`);
  suspensionService.invalidate();
}

/** The request is ten minutes old; a row is from ten minutes before it, or from now. */
type When = "before" | "after";
const now = () => Math.floor(Date.now() / 1000);
const REQUESTED_AGO = 600;
const sec = (when: When) => (when === "before" ? now() - 2 * REQUESTED_AGO : now());
const ts = (when: When) => sql`to_timestamp(${sec(when)}::bigint)`;

const vanish = (at = now()) =>
  finalizeEvent({ kind: 62, created_at: at, tags: [["relay", "ALL_RELAYS"]], content: "" }, MARCUS.secretKey);

/** A request from ten minutes ago whose purge has not finished. */
async function pendingRequest(ownedSpaces: OwnedSpacesMode | null = null, pubkey = pk) {
  const at = now() - REQUESTED_AGO;
  const event = vanish(at);
  await db.insert(accountDeletions).values({
    pubkey, vanishEventId: event.id, vanishCreatedAt: at,
    vanishEvent: event as unknown as Record<string, unknown>, requestedAt: new Date(at * 1000), ownedSpaces,
  });
  return event;
}

/** Runs `then` in the middle of the next purge: the account has a relay address
 *  from before the request, and the purge gives it back. */
async function duringPurge(then: (pubkey: string) => Promise<unknown>, ...pubkeys: string[]) {
  const updatedAt = new Date(sec("before") * 1000);
  await db.insert(relayTunnels).values(
    pubkeys.map((ownerPubkey) => ({ ownerPubkey, tunnelId: ownerPubkey, hostname: `${ownerPubkey}.relay.test`, updatedAt })),
  );
  const step = vi.spyOn(cloudflareTunnelService, "deprovision").mockImplementation(async (pubkey) => {
    step.mockRestore();
    await then(pubkey);
    return 0;
  });
}

async function purge() {
  expect(await accountDeletionService.resumePending()).toBe(1);
  expect((await accountDeletionService.get(pk))?.status).toBe("complete");
}

const del = (vanishEvent: ReturnType<typeof vanish>, ownedSpaces?: OwnedSpacesMode) =>
  server.inject({
    method: "DELETE",
    url: "/account",
    headers: { "x-auth-pubkey": pk },
    payload: { confirm: "delete-account", vanishEvent, ...(ownedSpaces ? { ownedSpaces } : {}) },
  });

const keys = async (query: SQL): Promise<string[]> =>
  ((await db.execute(sql`SELECT key FROM (${query}) AS t(key) ORDER BY key`)) as unknown as Array<{ key: string }>).map((r) => r.key);

const release = (when: string) => `31683:${pk}:bounds-${when}`;

/** An earlier version of a release, kept when the next one came. */
const revision = (when: When, of: string = when) =>
  sql`INSERT INTO app.music_revisions (id, addressable_id, kind, pubkey, version, event_id, event_json, created_at)
      VALUES (${when}, ${release(of)}, 31683, ${pk}, ${when === "before" ? 1 : 2}, ${when}, '{}', ${sec(when)})`;

/** One row of the account's per table and time, and what is left of them. */
const TABLES: Array<[table: string, insert: (when: When) => SQL, left: SQL]> = [
  [
    "push_devices",
    (w) => sql`INSERT INTO app.push_devices (id, pubkey, provider, token, platform, created_at, last_seen_at)
               VALUES (${w}, ${pk}, 'expo', ${w}, 'ios', ${ts("before")}, ${ts(w)})`,
    sql`SELECT id FROM app.push_devices`,
  ],
  [
    "push_subscriptions",
    (w) => sql`INSERT INTO app.push_subscriptions (id, pubkey, endpoint, p256dh, auth, created_at)
               VALUES (${w}, ${pk}, ${`https://push/${w}`}, 'k', 'a', ${ts(w)})`,
    sql`SELECT id FROM app.push_subscriptions`,
  ],
  [
    "notification_queue",
    (w) => sql`INSERT INTO app.notification_queue (id, pubkey, type, title, body, created_at)
               VALUES (${w}, ${pk}, 'reply', 't', 'b', ${ts(w)})`,
    sql`SELECT id FROM app.notification_queue`,
  ],
  [
    "reports",
    (w) => sql`INSERT INTO app.reports (id, source, reporter_pubkey, target_type, target_event_id, category, created_at)
               VALUES (${w}, 'http', ${pk}, 'event', ${w}, 'spam', ${ts(w)})`,
    sql`SELECT id FROM app.reports WHERE reporter_pubkey = ${pk}`,
  ],
  [
    "account_clients",
    (w) => sql`INSERT INTO app.account_clients (pubkey, client, version, first_seen, last_seen)
               VALUES (${pk}, ${w === "before" ? "desktop" : "mobile"}, ${w}, ${ts("before")}, ${ts(w)})`,
    sql`SELECT version FROM app.account_clients`,
  ],
  [
    "spaces",
    (w) => sql`INSERT INTO app.spaces (id, name, host_relay, creator_pubkey, created_at)
               VALUES (${`own-${w}`}, ${w}, 'wss://relay.test', ${pk}, ${sec(w) * 1000})`,
    sql`SELECT name FROM app.spaces WHERE id LIKE 'own-%'`,
  ],
  [
    "space_members",
    (w) => sql`INSERT INTO app.space_members (space_id, pubkey, joined_at) VALUES (${`joined-${w}`}, ${pk}, ${ts(w)})`,
    sql`SELECT replace(space_id, 'joined-', '') FROM app.space_members`,
  ],
  [
    "member_roles",
    (w) => sql`WITH role AS (INSERT INTO app.space_roles (id, space_id, name) VALUES (${w}, ${`joined-${w}`}, ${w}))
               INSERT INTO app.member_roles (space_id, pubkey, role_id, assigned_at) VALUES (${`joined-${w}`}, ${pk}, ${w}, ${ts(w)})`,
    sql`SELECT role_id FROM app.member_roles`,
  ],
  [
    "member_onboarding_state",
    (w) => sql`INSERT INTO app.member_onboarding_state (space_id, pubkey, created_at) VALUES (${`joined-${w}`}, ${pk}, ${ts(w)})`,
    sql`SELECT replace(space_id, 'joined-', '') FROM app.member_onboarding_state`,
  ],
  [
    "member_engagement",
    (w) => sql`INSERT INTO app.member_engagement (space_id, pubkey, date, message_count)
               VALUES (${`joined-${w}`}, ${pk}, ${new Date((sec(w) + (w === "after" ? 86_400 : 0)) * 1000).toISOString().slice(0, 10)}, 1)`,
    sql`SELECT replace(space_id, 'joined-', '') FROM app.member_engagement`,
  ],
  [
    "space_feed_sources",
    (w) => sql`INSERT INTO app.space_feed_sources (space_id, pubkey, added_at) VALUES (${`joined-${w}`}, ${pk}, ${ts(w)})`,
    sql`SELECT replace(space_id, 'joined-', '') FROM app.space_feed_sources`,
  ],
  [
    "invites",
    (w) => sql`INSERT INTO app.invites (code, space_id, created_by, created_at) VALUES (${w}, 'joined-before', ${pk}, ${ts(w)})`,
    sql`SELECT code FROM app.invites`,
  ],
  [
    "listing_requests",
    (w) => sql`INSERT INTO app.listing_requests (id, space_id, requester_pubkey, reason, created_at)
               VALUES (${w}, 'joined-before', ${pk}, 'r', ${ts(w)})`,
    sql`SELECT id FROM app.listing_requests`,
  ],
  [
    "space_relays",
    (w) => sql`INSERT INTO app.space_relays (relay_url, space_id, registered_by, created_at)
               VALUES (${`wss://${w}`}, 'joined-before', ${pk}, ${ts(w)})`,
    sql`SELECT replace(relay_url, 'wss://', '') FROM app.space_relays WHERE registered_by = ${pk}`,
  ],
  [
    "pinned_messages",
    (w) => sql`INSERT INTO app.pinned_messages (id, space_id, channel_id, event_id, pinned_by, pinned_at)
               VALUES (${w}, 'joined-before', 'c', ${w}, ${pk}, ${ts(w)})`,
    sql`SELECT id FROM app.pinned_messages`,
  ],
  [
    "scheduled_messages",
    (w) => sql`INSERT INTO app.scheduled_messages (id, space_id, channel_id, content, scheduled_by, scheduled_at, created_at)
               VALUES (${w}, 'joined-before', 'c', 'x', ${pk}, 1, ${ts(w)})`,
    sql`SELECT id FROM app.scheduled_messages`,
  ],
  [
    "relay.group_members",
    (w) => sql`WITH g AS (INSERT INTO relay.groups (group_id) VALUES (${`bounds-${w}`}))
               INSERT INTO relay.group_members (group_id, pubkey, joined_at) VALUES (${`bounds-${w}`}, ${pk}, ${ts(w)})`,
    sql`SELECT replace(group_id, 'bounds-', '') FROM relay.group_members WHERE pubkey = ${pk}`,
  ],
  [
    "relay.group_roles",
    (w) => sql`WITH g AS (INSERT INTO relay.groups (group_id) VALUES (${`bounds-role-${w}`}))
               INSERT INTO relay.group_roles (group_id, pubkey, role, assigned_at) VALUES (${`bounds-role-${w}`}, ${pk}, 'admin', ${ts(w)})`,
    sql`SELECT replace(group_id, 'bounds-role-', '') FROM relay.group_roles WHERE pubkey = ${pk}`,
  ],
  [
    "relay.group_member_changes",
    (w) => sql`WITH g AS (INSERT INTO relay.groups (group_id) VALUES (${`bounds-change-${w}`}))
               INSERT INTO relay.group_member_changes (group_id, pubkey, changed_at) VALUES (${`bounds-change-${w}`}, ${pk}, ${sec(w)})`,
    sql`SELECT replace(group_id, 'bounds-change-', '') FROM relay.group_member_changes WHERE pubkey = ${pk}`,
  ],
  [
    "play counts of the account's releases",
    (w) => sql`INSERT INTO app.music_play_daily (addressable_id, date, play_count) VALUES (${release(w)}, '2026-12-01', 3)`,
    sql`SELECT split_part(addressable_id, ':bounds-', 2) FROM app.music_play_daily`,
  ],
  [
    "listeners of the account's releases",
    (w) => sql`INSERT INTO app.music_play_listeners (addressable_id, pubkey) VALUES (${release(w)}, ${LUNA.pubkey})`,
    sql`SELECT split_part(addressable_id, ':bounds-', 2) FROM app.music_play_listeners WHERE pubkey = ${LUNA.pubkey}`,
  ],
  [
    "saved versions of the account's releases",
    (w) => sql`INSERT INTO app.saved_album_versions (pubkey, addressable_id, saved_event_id, saved_created_at)
               VALUES (${LUNA.pubkey}, ${release(w)}, ${w}, 1)`,
    sql`SELECT split_part(addressable_id, ':bounds-', 2) FROM app.saved_album_versions WHERE pubkey = ${LUNA.pubkey}`,
  ],
  [
    "what the account listened to",
    (w) => sql`INSERT INTO app.music_play_listeners (addressable_id, pubkey, first_played_at)
               VALUES (${`31683:${SAGE.pubkey}:${w}`}, ${pk}, ${ts(w)})`,
    sql`SELECT split_part(addressable_id, ':', 3) FROM app.music_play_listeners WHERE pubkey = ${pk}`,
  ],
  [
    "versions the account saved",
    (w) => sql`INSERT INTO app.saved_album_versions (pubkey, addressable_id, saved_event_id, saved_created_at, saved_at)
               VALUES (${pk}, ${`33123:${SAGE.pubkey}:${w}`}, 'e', 1, ${ts(w)})`,
    sql`SELECT split_part(addressable_id, ':', 3) FROM app.saved_album_versions WHERE pubkey = ${pk}`,
  ],
  [
    "music_uploads",
    (w) => sql`WITH file AS (INSERT INTO app.blobs (sha256, size, type, uploaded)
                             VALUES (${sha256Hex(`bounds ${w}`)}, 1, 'audio/mpeg', ${sec(w)}) RETURNING sha256)
               INSERT INTO app.music_uploads (id, pubkey, original_filename, storage_path, url, sha256, mime_type, file_size, created_at)
               SELECT ${w}, ${pk}, 'a.mp3', '/a', '/a', sha256, 'audio/mpeg', 1, ${ts(w)} FROM file`,
    sql`SELECT id FROM app.music_uploads`,
  ],
  [
    "music_revisions",
    (w) => revision(w),
    sql`SELECT id FROM app.music_revisions`,
  ],
  [
    "proposals of the account",
    (w) => sql`INSERT INTO app.music_proposals (id, proposal_id, addressable_id, target_album, proposer_pubkey, owner_pubkey, title, changes, event_id, created_at)
               VALUES (${`by-${w}`}, ${`by-${w}`}, ${`by-${w}`}, 't', ${pk}, ${SAGE.pubkey}, 't', '[]', ${`by-${w}`}, ${sec(w)})`,
    sql`SELECT replace(id, 'by-', '') FROM app.music_proposals WHERE proposer_pubkey = ${pk}`,
  ],
  [
    "proposals to the account",
    (w) => sql`INSERT INTO app.music_proposals (id, proposal_id, addressable_id, target_album, proposer_pubkey, owner_pubkey, title, changes, event_id, created_at)
               VALUES (${`to-${w}`}, ${`to-${w}`}, ${`to-${w}`}, 't', ${SAGE.pubkey}, ${pk}, 't', '[]', ${`to-${w}`}, ${sec(w)})`,
    sql`SELECT replace(id, 'to-', '') FROM app.music_proposals WHERE owner_pubkey = ${pk}`,
  ],
];

const note = (when: When, over: { content?: string; tags?: string[][]; kind?: number } = {}, by = MARCUS) =>
  finalizeEvent({ kind: over.kind ?? 1, created_at: sec(when), tags: over.tags ?? [], content: over.content ?? when }, by.secretKey);

const eventIds = (...ids: string[]) =>
  keys(sql`SELECT id FROM relay.events WHERE id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);

/** The events (or people) of all documents a call of this kind sent to the search engine. */
const indexed = (call: "addDocuments" | "updateDocuments"): string[] =>
  vi.mocked(getMeilisearchClient().index("events")[call]).mock.calls
    .flatMap(([docs]) => docs as unknown as Array<{ event_id?: string; id?: string; pubkey: string }>)
    .map((d) => d.event_id ?? d.id ?? d.pubkey);

describe("a purge that runs some time after the request", () => {
  it("takes the rows from before it and leaves the ones since, table by table", async () => {
    await pendingRequest("delete");
    for (const when of ["before", "after"] as const) {
      await insertMusicEvent({ kind: 31683, pubkey: pk, slug: `bounds-${when}`, createdAt: sec(when) });
      for (const [, insert] of TABLES) await db.execute(insert(when));
      await getRedis().mset(`play_count:${release(when)}`, "3", `daily_plays:${release(when)}:2026-12-01`, "3");
      await getRedis().zadd(`listening_history:${pk}`, sec(when), when);
    }

    await purge();

    for (const [table, , left] of TABLES) expect(await keys(left), table).toEqual(["after"]);
    // The space itself keeps both relays.
    expect(await keys(sql`SELECT relay_url FROM app.space_relays`)).toEqual(["wss://after", "wss://before"]);
    const counts = await db.select({ id: spaces.id, n: spaces.memberCount }).from(spaces).where(eq(spaces.creatorPubkey, SAGE.pubkey));
    expect(Object.fromEntries(counts.map((c) => [c.id, c.n]))).toEqual({ "joined-before": 1, "joined-after": 2 });
    expect(await getRedis().exists(`play_count:${release("before")}`, `daily_plays:${release("before")}:2026-12-01`)).toBe(0);
    expect(await getRedis().exists(`play_count:${release("after")}`, `daily_plays:${release("after")}:2026-12-01`)).toBe(2);
    expect(await getRedis().zrange(`listening_history:${pk}`, 0, -1)).toEqual(["after"]);
  });

  it("takes a row that has no time", async () => {
    await pendingRequest();
    await db.execute(sql`INSERT INTO app.space_members (space_id, pubkey, joined_at) VALUES ('joined-before', ${pk}, NULL)`);
    await db.execute(sql`INSERT INTO app.nip05_identities (username, pubkey, created_at) VALUES ('marcus', ${pk}, NULL)`);
    await purge();
    expect(await keys(sql`SELECT space_id FROM app.space_members`)).toEqual([]);
    expect(await db.select().from(nip05Identities)).toEqual([]);
  });

  it("leaves the name, the profile, the settings and the relay address the account has now", async () => {
    await pendingRequest();
    await db.insert(nip05Identities).values({ username: "marcus", pubkey: pk });
    await db.insert(cachedProfiles).values({ pubkey: pk, name: "marcus", createdAt: now(), fetchedAt: Date.now() });
    // Set up before the request, and used again since.
    await db.insert(relayTunnels).values({
      ownerPubkey: pk, tunnelId: "tun", hostname: "x.relay.test", createdAt: new Date(sec("before") * 1000), updatedAt: new Date(),
    });
    await db.insert(notificationPreferences).values([
      { pubkey: pk, watchedPubkeys: [JAYDEE.pubkey] },
      { pubkey: SAGE.pubkey, watchedPubkeys: [pk] },
      { pubkey: LUNA.pubkey, watchedPubkeys: [pk, JAYDEE.pubkey], updatedAt: new Date(sec("before") * 1000) },
    ]);
    await db.insert(watchedBy).values([
      { authorPubkey: JAYDEE.pubkey, watcherPubkey: pk },
      { authorPubkey: pk, watcherPubkey: SAGE.pubkey },
      { authorPubkey: pk, watcherPubkey: LUNA.pubkey },
      { authorPubkey: JAYDEE.pubkey, watcherPubkey: LUNA.pubkey },
    ]);

    await purge();

    expect(await db.select().from(nip05Identities)).toHaveLength(1);
    expect(await db.select().from(cachedProfiles)).toHaveLength(1);
    expect(getMeilisearchClient().index("profiles").deleteDocument).not.toHaveBeenCalled();
    expect(await db.select().from(relayTunnels)).toHaveLength(1);
    const watched = await db.select({ pk: notificationPreferences.pubkey, w: notificationPreferences.watchedPubkeys }).from(notificationPreferences);
    expect(Object.fromEntries(watched.map((r) => [r.pk, r.w]))).toEqual({
      [pk]: [JAYDEE.pubkey], [SAGE.pubkey]: [pk], [LUNA.pubkey]: [JAYDEE.pubkey],
    });
    const index = await db.select().from(watchedBy);
    expect(index.map((r) => `${r.watcherPubkey} ${r.authorPubkey}`).sort()).toEqual(
      [`${pk} ${JAYDEE.pubkey}`, `${SAGE.pubkey} ${pk}`, `${LUNA.pubkey} ${JAYDEE.pubkey}`].sort(),
    );
  });

  it("leaves the posts and releases since, and puts them back into search", async () => {
    await pendingRequest();
    const old = note("before");
    const fresh = note("after");
    const oldList = note("before", { kind: 30119, tags: [["d", "bounds-old-list"]] });
    const newList = note("after", { kind: 30119, tags: [["d", "bounds-new-list"]] });
    for (const ev of [old, fresh, oldList, newList]) await insertRelayEvent(ev);
    const oldTrack = await insertMusicEvent({ kind: 31683, pubkey: pk, slug: "bounds-old", createdAt: sec("before") });
    const newTrack = await insertMusicEvent({ kind: 31683, pubkey: pk, slug: "bounds-new", createdAt: sec("after") });

    await purge();

    expect(await eventIds(old.id, fresh.id, oldList.id, newList.id, oldTrack, newTrack)).toEqual(
      [fresh.id, newList.id, newTrack].sort(),
    );
    // Every document of the account goes at once; what is still there returns.
    expect(getMeilisearchClient().index("events").deleteDocuments).toHaveBeenCalledWith({ filter: `pubkey = "${pk}"` });
    expect(indexed("addDocuments").sort()).toEqual([fresh.id, newList.id, newTrack].sort());
  });

  it("leaves a release that is published again while the purge is at it", async () => {
    await pendingRequest();
    const at = { kind: 31683 as const, pubkey: pk, slug: "bounds-again" };
    await insertMusicEvent({ ...at, createdAt: sec("before") });
    await db.execute(revision("before", "again"));
    let newer = "";
    const real = musicService.deleteMusic;
    vi.spyOn(musicService, "deleteMusic").mockImplementationOnce(async (...args) => {
      await db.execute(sql`DELETE FROM relay.events WHERE pubkey = ${pk} AND d_tag = ${at.slug}`);
      newer = await insertMusicEvent({ ...at, createdAt: sec("after") });
      await db.execute(revision("after", "again"));
      await getRedis().set(`play_count:${release("again")}`, "1");
      return real(...args);
    });

    await purge();

    expect(await eventIds(newer)).toEqual([newer]);
    expect(await keys(sql`SELECT id FROM app.music_revisions`)).toEqual(["after"]);
    expect(await getRedis().get(`play_count:${release("again")}`)).toBe("1");
  });

  it("does not put a suspended account back into search", async () => {
    await pendingRequest();
    await insertRelayEvent(note("after"));
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${pk}, 'admin')`);
    suspensionService.invalidate();
    await purge();
    expect(indexed("addDocuments")).toEqual([]);
  });

  it("puts any number of posts back into search, some at a time", async () => {
    await pendingRequest();
    await db.execute(sql`
      INSERT INTO relay.events (id, pubkey, created_at, kind, content, sig)
      SELECT encode(sha256(('bounds-many-' || i)::bytea), 'hex'), ${pk}, ${sec("after")}, 1, 'after', 's'
      FROM generate_series(1, 450) AS i`);
    await purge();
    const calls = vi.mocked(getMeilisearchClient().index("events").addDocuments).mock.calls;
    expect(Math.max(...calls.map(([docs]) => docs.length))).toBeLessThanOrEqual(200);
    expect(new Set(indexed("addDocuments")).size).toBe(450);
  });

  it("is told of new messages from the first phone it registers, also while a step is still failing", async () => {
    await pendingRequest();
    accountDeletionService.invalidate();
    expect(await accountDeletionService.takesNoMessages(pk)).toBe(true);
    await db.execute(TABLES[0][1]("before"));
    accountDeletionService.invalidate();
    expect(await accountDeletionService.takesNoMessages(pk)).toBe(true);
    await db.execute(TABLES[0][1]("after"));
    accountDeletionService.invalidate();
    expect(await accountDeletionService.takesNoMessages(pk)).toBe(false);
  });
});

describe("files", () => {
  const shas = new Set<string>();
  afterAll(async () => {
    for (const sha of shas) await rm(join(BLOB_DIR, sha), { force: true });
  });

  /** A file of the account's, on disk; `owners` have it too. */
  async function file(name: string, uploaded: When, owners: string[] = []): Promise<string> {
    const sha = sha256Hex(`bounds file ${name}`);
    shas.add(sha);
    await mkdir(BLOB_DIR, { recursive: true });
    await writeFile(join(BLOB_DIR, sha), name);
    await db.insert(blobs).values({ sha256: sha, size: 1, type: "image/png", uploaded: sec(uploaded) });
    await db.insert(blobOwners).values([pk, ...owners].map((pubkey) => ({ sha256: sha, pubkey })));
    return sha;
  }
  const upload = (sha: string, when: When, conn: Pick<typeof db, "insert"> = db) =>
    conn.insert(musicUploads).values({
      id: `${when}-${sha.slice(0, 8)}`, pubkey: pk, originalFilename: "a.mp3", storagePath: join(BLOB_DIR, sha),
      url: `${config.publicUrl}/${sha}`, sha256: sha, mimeType: "audio/mpeg", fileSize: 1, createdAt: new Date(sec(when) * 1000),
    });
  const mine = () => keys(sql`SELECT sha256 FROM app.blob_owners WHERE pubkey = ${pk}`);

  it("from before the request go, the ones since stay", async () => {
    await pendingRequest();
    const old = await file("old", "before");
    const shared = await file("shared", "before", [SAGE.pubkey]);
    const fresh = await file("fresh", "after");
    await purge();
    expect(await mine()).toEqual([fresh]);
    expect([old, shared, fresh].map((sha) => existsSync(join(BLOB_DIR, sha)))).toEqual([false, true, true]);
    expect(await keys(sql`SELECT sha256 FROM app.blobs`)).toEqual([shared, fresh].sort());
  });

  it("stay when something the account has published since names them", async () => {
    await pendingRequest();
    const audio = await file("audio", "before");
    const cover = await file("cover", "before");
    const photo = await file("photo", "before");
    const unused = await file("unused", "before");
    await upload(audio, "before");
    await upload(unused, "before");
    await insertMusicEvent({
      kind: 31683, pubkey: pk, slug: "bounds-again", createdAt: sec("after"), imetaSha: audio, imageUrl: `${config.publicUrl}/${cover}`,
    });
    await insertRelayEvent(note("after", { content: `look ${config.publicUrl}/${photo}.png` }));
    // An older post of the account does not hold a file back, it goes as well.
    await insertRelayEvent(note("before", { content: `${config.publicUrl}/${unused}` }));

    await purge();

    expect(await mine()).toEqual([audio, cover, photo].sort());
    expect(await keys(sql`SELECT sha256 FROM app.music_uploads`)).toEqual([audio]);
    expect([audio, cover, photo, unused].map((sha) => existsSync(join(BLOB_DIR, sha)))).toEqual([true, true, true, false]);
  });

  it("of an older release stay when one published since has them too", async () => {
    await pendingRequest();
    const audio = await file("audio of both", "before");
    const cover = await file("cover of both", "before");
    const olderAudio = await file("audio of an older one", "before");
    const olderCover = await file("cover of an older one", "before");
    for (const sha of [audio, olderAudio]) await upload(sha, "before");
    const track = (slug: string, when: When, imetaSha: string, image: string) =>
      insertMusicEvent({
        kind: 31683, pubkey: pk, slug: `bounds-${slug}`, createdAt: sec(when), imetaSha, imageUrl: `${config.publicUrl}/${image}`,
      });
    const older = [await track("single", "before", audio, olderCover), await track("b-side", "before", olderAudio, cover)];
    const newer = await track("album-version", "after", audio, cover);

    await purge();

    expect(await eventIds(...older, newer)).toEqual([newer]);
    expect(await mine()).toEqual([audio, cover].sort());
    expect(await keys(sql`SELECT sha256 FROM app.music_uploads`)).toEqual([audio]);
    expect([audio, cover, olderAudio, olderCover].map((sha) => existsSync(join(BLOB_DIR, sha)))).toEqual([true, true, false, false]);
  });

  it("stay when the account has uploaded them again, though the bytes are older", async () => {
    await pendingRequest();
    const track = await file("track again", "before", [SAGE.pubkey]);
    const scoped = await file("scoped again", "before", [SAGE.pubkey]);
    const once = await file("uploaded once", "before", [SAGE.pubkey]);
    await upload(track, "before");
    await upload(track, "after");
    await upload(scoped, "before");
    await db.insert(blobScopes).values([
      { sha256: scoped, spaceId: "joined-after", pubkey: pk, createdAt: sec("after") },
      { sha256: once, spaceId: "joined-before", pubkey: pk, createdAt: sec("before") },
    ]);
    await purge();
    expect(await mine()).toEqual([track, scoped].sort());
    // What is known of the uploads from before the request goes.
    expect(await keys(sql`SELECT id FROM app.music_uploads`)).toEqual([`after-${track.slice(0, 8)}`]);
  });

  it.each<[string, string, (sha: string, tx: Tx) => Promise<unknown>]>([
    ["somebody else", SAGE.pubkey, (sha, tx) => recordBlobOwner(sha, SAGE.pubkey, { state: "neutral" }, tx)],
    ["the account", pk, (sha, tx) => upload(sha, "after", tx)],
  ])("stay when %s uploads them at the moment the purge comes to them", async (_who, owner, store) => {
    await pendingRequest();
    const sha = await file(`uploaded meanwhile by ${owner}`, "before");
    let run: Promise<unknown> = Promise.resolve();
    await db.transaction(async (tx) => {
      // As an upload does it: it has the file from here on, and commits last.
      await lockBlob(sha, tx);
      run = purge();
      await Promise.race([run, sleep(500)]);
      await store(sha, tx);
    });
    await run;
    expect((await ownerRows(sha)).map((r) => r.pubkey)).toEqual([owner]);
    expect(existsSync(join(BLOB_DIR, sha))).toBe(true);
  });

  it("go although only an upload row says that the account has them", async () => {
    await pendingRequest();
    const sha = await file("no ownership", "before");
    await upload(sha, "before");
    await db.delete(blobOwners).where(eq(blobOwners.sha256, sha));
    await purge();
    expect(await keys(sql`SELECT sha256 FROM app.blobs`)).toEqual([]);
    expect(existsSync(join(BLOB_DIR, sha))).toBe(false);
  });
});

describe("messages to the account", () => {
  /** A gift wrap: signed by a one-time key and dated up to two days back. */
  async function wrap(stored: When) {
    const ev = finalizeEvent(
      { kind: 1059, created_at: sec("before") - 3600, tags: [["p", pk]], content: "x" },
      generateSecretKey(),
    );
    await insertRelayEvent(ev);
    await db.execute(sql`UPDATE relay.events SET first_seen = ${ts(stored)} WHERE id = ${ev.id}`);
    return ev.id;
  }
  const refused = (...ids: string[]) =>
    keys(sql`SELECT event_id FROM relay.deleted_events WHERE event_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);

  it("that came after the request stay, whatever their date says", async () => {
    await pendingRequest();
    const old = await wrap("before");
    const fresh = await wrap("after");
    await purge();
    expect(await eventIds(old, fresh)).toEqual([fresh]);
    expect(await refused(old, fresh)).toEqual([old]);
  });

  it("are left to the relay once it has honoured the request itself", async () => {
    // It took what was there then. This one came between that and our request.
    const { created_at } = await pendingRequest();
    const between = await wrap("before");
    await db.execute(
      sql`INSERT INTO relay.vanished (pubkey, vanished_upto, event_id) VALUES (${pk}, ${created_at}, 'e')`,
    );
    await purge();
    expect(await eventIds(between)).toEqual([between]);
    expect(await refused(between)).toEqual([]);
  });

  it("go when the relay has honoured an older request only", async () => {
    const { created_at } = await pendingRequest();
    const old = await wrap("before");
    await db.execute(
      sql`INSERT INTO relay.vanished (pubkey, vanished_upto, event_id) VALUES (${pk}, ${created_at - 1}, 'e')`,
    );
    await purge();
    expect(await eventIds(old)).toEqual([]);
  });
});

describe("the choice for the spaces the account created", () => {
  const space = (id: string, when: When) =>
    db.insert(spaces).values({ id, name: id, hostRelay: "wss://relay.test", creatorPubkey: pk, createdAt: sec(when) * 1000 });
  const owned = () => keys(sql`SELECT id FROM app.spaces WHERE creator_pubkey = ${pk}`);
  const asked = (res: Awaited<ReturnType<typeof del>>) => (res.json().spaces as Array<{ id: string }>).map((s) => s.id);

  it("belongs to the deletion it was made for", async () => {
    await space("first", "before");
    expect((await del(vanish(now() - 60), "delete")).statusCode).toBe(200);
    expect(await owned()).toEqual([]);

    await space("second", "after");
    const res = await del(vanish());
    expect(res.statusCode).toBe(409);
    expect(asked(res)).toEqual(["second"]);
    expect(await owned()).toEqual(["second"]);
  });

  it("holds for a retry that is signed anew, but not for a space made since", async () => {
    await pendingRequest("delete");
    await space("first", "before");
    await space("since", "after");
    const res = await del(vanish());
    expect(res.statusCode).toBe(409);
    expect(asked(res)).toEqual(["since"]);

    await db.delete(spaces).where(eq(spaces.id, "since"));
    expect((await del(vanish())).statusCode).toBe(200);
    expect(await owned()).toEqual([]);
    expect(await keys(sql`SELECT id FROM app.spaces WHERE id = 'first'`)).toEqual([]);
  });

  it("is asked for on a retry of the same request only when it meets a space", async () => {
    const event = await pendingRequest();
    await space("since", "after");
    expect((await del(event)).statusCode).toBe(200);
    expect(await owned()).toEqual(["since"]);

    await db.update(accountDeletions).set({ status: "pending" });
    await space("missed", "before");
    const res = await del(event);
    expect(res.statusCode).toBe(409);
    expect(asked(res)).toEqual(["missed"]);
  });

  it("moves the bound along with a newer request", async () => {
    await pendingRequest("delete");
    await space("since", "after");
    const second = vanish();
    expect((await del(second, "orphan")).statusCode).toBe(200);
    const [row] = await db.select().from(accountDeletions);
    expect(row).toMatchObject({ vanishEventId: second.id, ownedSpaces: "orphan", status: "complete" });
    expect(row.requestedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(await keys(sql`SELECT id FROM app.spaces WHERE creator_pubkey IS NULL`)).toEqual(["since"]);
  });
});

describe("a space the account created before the request and has used since", () => {
  const space = (id: string) =>
    db.insert(spaces).values({
      id, name: id, hostRelay: "wss://relay.test", creatorPubkey: pk, createdAt: sec("before") * 1000, memberCount: 2,
    });
  const joins = (id: string, pubkey: string) =>
    db.insert(spaceMembers).values({ spaceId: id, pubkey, joinedAt: new Date(sec("before") * 1000) });
  const post = (id: string, when: When = "after", by = MARCUS) =>
    insertRelayEvent(note(when, { kind: 9, tags: [["h", id]] }, by));
  const invite = (id: string, when: When = "after", createdBy = pk) =>
    db.insert(invites).values({ code: `${id}-${when}`, spaceId: id, createdBy, createdAt: new Date(sec(when) * 1000) });
  const channel = (id: string, when: When = "after") =>
    db.insert(spaceChannels).values({
      id: `${id}-${when}`, spaceId: id, type: "chat", label: when, createdAt: new Date(sec(when) * 1000),
    });
  const owned = () => keys(sql`SELECT id FROM app.spaces WHERE creator_pubkey = ${pk}`);
  const there = () => keys(sql`SELECT id FROM app.spaces WHERE creator_pubkey IS DISTINCT FROM ${SAGE.pubkey}`);

  it.each([
    ["delete", []],
    ["orphan", ["not-used", "used-by-others"]],
  ] as const)("stays its own when the choice for its spaces was %s", async (choice, orphaned) => {
    await pendingRequest(choice);
    const used = ["a-channel", "an-invite", "written-in"];
    for (const id of [...used, "not-used", "used-by-others"]) {
      await space(id);
      await joins(id, pk);
    }
    for (const id of ["an-invite", "written-in", "used-by-others"]) await joins(id, SAGE.pubkey);
    await channel("a-channel");
    await invite("an-invite");
    await post("written-in");
    // All of it from before the request.
    await channel("not-used", "before");
    await invite("not-used", "before");
    await post("not-used", "before");
    // Not the account's, and a channel that can be anybody's.
    await channel("used-by-others");
    await invite("used-by-others", "after", SAGE.pubkey);
    await post("used-by-others", "after", SAGE);

    await purge();

    expect(await owned()).toEqual(used);
    expect(await there()).toEqual([...used, ...orphaned].sort());
  });

  it("knows a member that only the relay has, and the account itself among the relay's", async () => {
    await pendingRequest("delete");
    for (const [id, member] of [["bounds-with-sage", SAGE.pubkey], ["bounds-own", pk]]) {
      await space(id);
      await channel(id);
      await db.execute(sql`INSERT INTO relay.groups (group_id) VALUES (${id})`);
      await db.execute(sql`INSERT INTO relay.group_members (group_id, pubkey) VALUES (${id}, ${member})`);
    }
    await purge();
    expect(await there()).toEqual(["bounds-own"]);
  });

  it("keeps the account's place in it, and no other does", async () => {
    await pendingRequest("orphan");
    const at = new Date(sec("before") * 1000);
    for (const spaceId of ["bounds-used", "bounds-left"]) {
      await space(spaceId);
      for (const pubkey of [pk, SAGE.pubkey]) await joins(spaceId, pubkey);
      await db.insert(spaceRoles).values({ id: `role-${spaceId}`, spaceId, name: "Crew" });
      await db.insert(memberRoles).values({ spaceId, pubkey: pk, roleId: `role-${spaceId}`, assignedAt: at });
      await db.insert(memberOnboardingState).values({ spaceId, pubkey: pk, createdAt: at });
      await db.insert(spaceFeedSources).values({ spaceId, pubkey: pk, addedAt: at });
      await db.execute(sql`INSERT INTO relay.groups (group_id) VALUES (${spaceId})`);
      await db.execute(sql`INSERT INTO relay.group_members (group_id, pubkey, joined_at) VALUES (${spaceId}, ${pk}, ${ts("before")})`);
      await db.execute(
        sql`INSERT INTO relay.group_roles (group_id, pubkey, role, assigned_at) VALUES (${spaceId}, ${pk}, 'admin', ${ts("before")})`,
      );
      await db.execute(
        sql`INSERT INTO relay.group_member_changes (group_id, pubkey, changed_at) VALUES (${spaceId}, ${pk}, ${sec("before")})`,
      );
    }
    await post("bounds-used");

    await purge();

    for (const [table, column] of [
      ["app.space_members", "space_id"], ["app.member_roles", "space_id"], ["app.member_onboarding_state", "space_id"],
      ["app.space_feed_sources", "space_id"], ["relay.group_members", "group_id"], ["relay.group_roles", "group_id"],
      ["relay.group_member_changes", "group_id"],
    ]) {
      expect(await keys(sql`SELECT ${sql.raw(column)} FROM ${sql.raw(table)} WHERE pubkey = ${pk}`), table).toEqual(["bounds-used"]);
    }
    expect(await keys(sql`SELECT id || ' ' || member_count FROM app.spaces WHERE id LIKE 'bounds-%'`)).toEqual([
      "bounds-left 1", "bounds-used 2",
    ]);
  });

  it("counts what is being added at the moment the purge comes to it", async () => {
    await pendingRequest("delete");
    await space("busy");
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const adding = db.transaction(async (tx) => {
      await tx.insert(invites).values({ code: "busy", spaceId: "busy", createdBy: pk });
      await held;
    });
    const run = purge();
    await vi.waitFor(async () => {
      const waiting = await db.execute(sql`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%app.spaces%'`);
      expect(waiting).toHaveLength(1);
    }, 10_000);
    letGo();
    await adding;
    await run;
    expect(await owned()).toEqual(["busy"]);
  });
});

describe("a step that fails", () => {
  it("is logged with what the database said, and not with the statement and the key in it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await pendingRequest();
    // Nothing can be taken out of a list that is none.
    await db.insert(notificationPreferences).values({
      pubkey: SAGE.pubkey, watchedPubkeys: pk as never, updatedAt: new Date(sec("before") * 1000),
    });
    await accountDeletionService.resumePending();
    expect(error.mock.calls).toEqual([
      [`[account-deletion] step outbound failed for ${pk.slice(0, 12)}…:`, "cannot delete from scalar"],
    ]);
    error.mockRestore();
    await db.delete(notificationPreferences);
    await purge();
  });

  it.each([
    ["the profile goes", "deleteDocument", 1],
    ["a post since goes back", "addDocuments", 1],
    ["a track since goes back", "addDocuments", 31683],
    ["an album since goes back", "addDocuments", 33123],
    ["the profile since goes back", "updateDocuments", 1],
  ] as const)("runs again when the search engine fails as %s", async (_what, call, kind) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await pendingRequest();
    await insertRelayEvent(note("after", { kind, tags: [["d", "since"], ["title", "since"]] }));
    if (call === "updateDocuments") {
      await db.insert(cachedProfiles).values({ pubkey: pk, name: "marcus", createdAt: now(), fetchedAt: Date.now() });
    }
    const engine = vi.mocked(getMeilisearchClient().index("events")[call]);
    engine.mockRejectedValueOnce(new Error(`no answer about ${pk}`));

    await accountDeletionService.resumePending();
    expect((await accountDeletionService.get(pk))?.status).toBe("pending");
    expect(error.mock.calls.map(([, reason]) => reason)).toEqual([`no answer about ${pk.slice(0, 12)}…`]);

    await purge();
    expect(engine).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});

describe("a request that changes while purges run", () => {
  const nameOf = (pubkey: string) => ({ username: pubkey.slice(0, 8), pubkey, createdAt: new Date(sec("before") * 1000) });

  it("is not purged again when it is through by the time its turn comes", async () => {
    await pendingRequest();
    await pendingRequest(null, SAGE.pubkey);
    await db.insert(nip05Identities).values([nameOf(pk), nameOf(SAGE.pubkey)]);
    let first = "";
    await duringPurge((pubkey) => {
      first = pubkey;
      return db.update(accountDeletions).set({ status: "complete" }).where(ne(accountDeletions.pubkey, pubkey));
    }, pk, SAGE.pubkey);

    expect(await accountDeletionService.resumePending()).toBe(1);
    const left = first === pk ? SAGE.pubkey : pk;
    expect(await keys(sql`SELECT pubkey FROM app.nip05_identities`)).toEqual([left]);
  });

  it("is purged with the choice for the spaces that is on record at that moment", async () => {
    await pendingRequest();
    await db.insert(spaces).values({
      id: "own", name: "own", hostRelay: "wss://relay.test", creatorPubkey: pk, createdAt: sec("before") * 1000,
    });
    await duringPurge(() => db.update(accountDeletions).set({ ownedSpaces: "delete" }), pk);
    await purge();
    expect(await keys(sql`SELECT id FROM app.spaces WHERE id = 'own'`)).toEqual([]);
  });

  it("stays pending when a newer request came in meanwhile, which has a purge of its own", async () => {
    await pendingRequest();
    const newer = vanish();
    await duringPurge(
      () => db.update(accountDeletions).set({ vanishEventId: newer.id, vanishCreatedAt: newer.created_at, requestedAt: new Date() }),
      pk,
    );
    await insertRelayEvent(note("before"));
    await accountDeletionService.resumePending();
    expect(await accountDeletionService.get(pk)).toMatchObject({ status: "pending", vanishEventId: newer.id, completedAt: null });
    expect(await accountDeletionService.resumePending()).toBe(1);
    expect(await accountDeletionService.get(pk)).toMatchObject({ status: "complete" });
  });
});

describe("a request that came through our relay", () => {
  const ROWS: Array<[name: string, insert: SQL]> = [
    ...TABLES.map(([table, insert]): [string, SQL] => [table, insert("before")]),
    ["nip05_identities", sql`INSERT INTO app.nip05_identities (username, pubkey) VALUES ('marcus', ${pk})`],
    ["cached_profiles", sql`INSERT INTO app.cached_profiles (pubkey, fetched_at) VALUES (${pk}, 1)`],
    ["relay_tunnels", sql`INSERT INTO app.relay_tunnels (owner_pubkey, tunnel_id, hostname) VALUES (${pk}, 't', 'x.relay.test')`],
    ["notification_preferences", sql`INSERT INTO app.notification_preferences (pubkey) VALUES (${pk})`],
    ["somebody who watches the account", sql`INSERT INTO app.watched_by (author_pubkey, watcher_pubkey) VALUES (${pk}, ${SAGE.pubkey})`],
    ["somebody the account watches", sql`INSERT INTO app.watched_by (author_pubkey, watcher_pubkey) VALUES (${SAGE.pubkey}, ${pk})`],
    [
      "blob_owners",
      sql`WITH file AS (INSERT INTO app.blobs (sha256, size, uploaded) VALUES (${sha256Hex("bounds")}, 1, 1))
          INSERT INTO app.blob_owners (sha256, pubkey) VALUES (${sha256Hex("bounds")}, ${pk})`,
    ],
  ];

  beforeEach(async () => {
    await db.execute(sql`INSERT INTO app.relay_requests_since (since) VALUES (now() - interval '1 day')`);
    await db.execute(sql`INSERT INTO relay.vanished (pubkey, vanished_upto, event_id, recorded_at)
                         VALUES (${pk}, ${sec("before")}, 'bounds', ${ts("before")})`);
  });

  const add = (name: string) => db.execute(ROWS.find(([n]) => n === name)![1]);
  /** The ingester keeps these of anybody. */
  const NO_PURGE = ["cached_profiles", "reports"];

  it.each(ROWS.map(([name]) => name).filter((name) => !NO_PURGE.includes(name)))(
    "finds an account that has nothing here but %s",
    async (name) => {
      await add(name);
      expect(await relayDeletionRequests.take()).toBe(1);
    },
  );

  it.each(NO_PURGE)("starts no purge for %s alone, but counts them among the older requests", async (name) => {
    await add(name);
    expect(await relayDeletionRequests.take()).toBe(0);
    await db.execute(sql`UPDATE app.relay_requests_since SET since = now()`);
    expect(await relayDeletionRequests.older()).toMatchObject({ count: 1 });
  });

  it("finds nothing of an account that has no row in any of them", async () => {
    expect(await relayDeletionRequests.take()).toBe(0);
  });
});
