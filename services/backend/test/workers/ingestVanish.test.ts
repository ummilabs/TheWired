/**
 * A request to vanish (NIP-62, kind 62) that our relay took from any client.
 * The relay deletes the account's events; what the backend holds goes through
 * the same purge as DELETE /account, a few minutes later so that call can
 * still bring an answer about the account's own spaces.
 *
 * Harness TRUNCATEs app.* between tests; relay.* rows are cleaned here.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, type Mock } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, sql } from "drizzle-orm";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, SAGE } from "../helpers/testUsers.js";
import { deleteRelayEventsByPubkey, insertRelayEvent, resetRelayModeration } from "../helpers/relayEvents.js";
import { givePhone } from "../helpers/pushTargets.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { blobOwners, blobs } from "../../src/db/schema/blobs.js";
import { spaceMembers } from "../../src/db/schema/members.js";
import { musicPlayDaily, musicPlayListeners } from "../../src/db/schema/musicPlays.js";
import { pushDevices } from "../../src/db/schema/notifications.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import { accountDeletions } from "../../src/db/schema/reports.js";
import { savedAlbumVersions } from "../../src/db/schema/savedVersions.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { getMeilisearchClient } from "../../src/lib/meilisearch.js";
import { getRedis } from "../../src/lib/redis.js";
import { accountDeletionService, VANISH_WINDOW_SEC } from "../../src/services/accountDeletionService.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { authorBlocked, planIngest, processEvent, type IngestContext } from "../../src/workers/ingestHandlers.js";

const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const ext: IngestContext = { relayUrl: "wss://ext", isOwnRelay: false, allowedSpaceIds: new Set(["s"]) };

let server: FastifyInstance;
beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await deleteRelayEventsByPubkey([MARCUS.pubkey]);
  await resetRelayModeration();
  await closeTestServer();
});
beforeEach(async () => {
  await deleteRelayEventsByPubkey([MARCUS.pubkey]);
  await resetRelayModeration();
  await getRedis().flushdb();
  suspensionService.invalidate();
  accountDeletionService.invalidate();
});

const now = () => Math.floor(Date.now() / 1000);

function vanish(at = now(), tags: string[][] = [["relay", "ALL_RELAYS"]]) {
  return finalizeEvent({ kind: 62, created_at: at, tags, content: "" }, MARCUS.secretKey);
}

async function row() {
  const [found] = await db.select().from(accountDeletions).where(eq(accountDeletions.pubkey, MARCUS.pubkey));
  return found;
}

/** The wait is over. */
async function letItRun() {
  await db.update(accountDeletions).set({ runAfter: new Date(Date.now() - 1000) });
  return accountDeletionService.resumePending();
}

async function ownSpace(id: string) {
  await db.insert(spaces).values({
    id,
    name: id,
    hostRelay: "wss://relay.test",
    creatorPubkey: MARCUS.pubkey,
    createdAt: Date.now(),
    memberCount: 2,
  });
  await db.insert(spaceMembers).values([MARCUS, SAGE].map((u) => ({ spaceId: id, pubkey: u.pubkey })));
}

function deleteAccount(vanishEvent: unknown, ownedSpaces?: "delete" | "orphan") {
  return server.inject({
    method: "DELETE",
    url: "/account",
    headers: { "x-auth-pubkey": MARCUS.pubkey },
    payload: { confirm: "delete-account", vanishEvent, ...(ownedSpaces ? { ownedSpaces } : {}) },
  });
}

describe("a request to vanish from another client", () => {
  it("is taken from the platform relay only", () => {
    expect(planIngest(vanish(), own)).toEqual({ action: "vanish", indexSearch: false });
    expect(planIngest(vanish(), ext).action).toBeNull();
  });

  it("is recorded at once and purges what the backend holds after the wait", async () => {
    const pk = MARCUS.pubkey;
    const release = `31683:${pk}:first-light`;
    const others = `31683:${SAGE.pubkey}:kept`;
    await ownSpace("vanish-mine");
    await db.insert(cachedProfiles).values({ pubkey: pk, name: "marcus", fetchedAt: Date.now() });
    await givePhone(pk);
    await db.insert(blobs).values({ sha256: "a".repeat(64), size: 1, uploaded: now() });
    await db.insert(blobOwners).values({ sha256: "a".repeat(64), pubkey: pk });
    // The relay deleted the release itself; what is kept per address is left.
    await db.insert(musicPlayDaily).values([release, others].map((addressableId) => ({ addressableId, date: "2026-12-01", playCount: 3 })));
    await db.insert(musicPlayListeners).values([release, others].map((addressableId) => ({ addressableId, pubkey: LUNA.pubkey })));
    await db.insert(savedAlbumVersions).values(
      [release, others].map((addressableId) => ({ pubkey: LUNA.pubkey, addressableId, savedEventId: "e".repeat(64), savedCreatedAt: 1 })),
    );
    await getRedis().mset(`play_count:${release}`, "3", `daily_plays:${release}:2026-12-01`, "3", `play_count:${others}`, "3");
    // One wrap from before the request, one the relay took since.
    const wrap = (at: number) =>
      finalizeEvent({ kind: 1059, created_at: at, tags: [["p", pk]], content: "x" }, generateSecretKey());
    const request = vanish(now() - 60);
    const before = wrap(request.created_at - 3600);
    const since = wrap(request.created_at + 30);
    for (const ev of [before, since]) await insertRelayEvent(ev);

    await processEvent(request, own);

    // On record: nothing dated before it is taken in again, and nothing is
    // gone yet.
    expect(await row()).toMatchObject({ vanishEventId: request.id, status: "pending", ownedSpaces: null });
    expect((await row()).runAfter!.getTime()).toBeGreaterThan(Date.now() + 60_000);
    const old = finalizeEvent({ kind: 1, created_at: request.created_at - 5, tags: [], content: "old" }, MARCUS.secretKey);
    expect(await authorBlocked(old)).toBe(true);
    expect(await accountDeletionService.resumePending()).toBe(0);
    expect(await db.select().from(cachedProfiles)).toHaveLength(1);

    const deleteDocuments = getMeilisearchClient().index("tracks").deleteDocuments as Mock;
    deleteDocuments.mockClear();
    expect(await letItRun()).toBe(1);

    expect(await row()).toMatchObject({ status: "complete" });
    expect(await db.select().from(cachedProfiles)).toHaveLength(0);
    expect(await db.select().from(pushDevices)).toHaveLength(0);
    expect(await db.select().from(blobs)).toHaveLength(0);
    expect(deleteDocuments).toHaveBeenCalledWith({ filter: `pubkey = "${pk}"` });
    // Their space goes on without them.
    const [space] = await db.select().from(spaces).where(eq(spaces.id, "vanish-mine"));
    expect(space).toMatchObject({ creatorPubkey: null, memberCount: 1 });
    expect((await db.select().from(spaceMembers)).map((m) => m.pubkey)).toEqual([SAGE.pubkey]);
    // Nothing is left under their releases, and nobody else's is touched.
    expect((await db.select().from(musicPlayDaily)).map((r) => r.addressableId)).toEqual([others]);
    expect((await db.select().from(musicPlayListeners)).map((r) => r.addressableId)).toEqual([others]);
    expect((await db.select().from(savedAlbumVersions)).map((r) => r.addressableId)).toEqual([others]);
    expect(await getRedis().exists(`play_count:${release}`, `daily_plays:${release}:2026-12-01`)).toBe(0);
    expect(await getRedis().exists(`play_count:${others}`)).toBe(1);
    // A message sent after the request is not part of it.
    const left = (await db.execute(
      sql`SELECT id FROM relay.events WHERE id IN (${before.id}, ${since.id})`,
    )) as unknown as Array<{ id: string }>;
    expect(left.map((r) => r.id)).toEqual([since.id]);

    await db.execute(sql`DELETE FROM relay.events WHERE id = ${since.id}`);
    await db.execute(sql`DELETE FROM relay.deleted_events WHERE event_id = ${before.id}`);
  });

  it("a DELETE /account that follows still decides about the account's spaces", async () => {
    await ownSpace("vanish-asked");
    const request = vanish();
    await processEvent(request, own);

    const ask = await deleteAccount(request);
    expect(ask.statusCode).toBe(409);
    expect(ask.json()).toMatchObject({ code: "OWNS_SPACES", spaces: [{ id: "vanish-asked" }] });
    const answer = await deleteAccount(request, "delete");
    expect(answer.statusCode).toBe(200);
    expect(answer.json().data.status).toBe("complete");
    expect(await db.select().from(spaces)).toHaveLength(0);
    expect(await letItRun()).toBe(0);
  });

  it("counts from a suspended account too", async () => {
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${MARCUS.pubkey}, 'admin')`);
    suspensionService.invalidate();
    await processEvent(vanish(), own);
    expect(await row()).toMatchObject({ status: "pending" });
  });

  it("does not count when it is old, names another relay or belongs to a group", async () => {
    // The purge takes what the account has now. A request from long ago that
    // somebody sends again says nothing about that.
    await processEvent(vanish(now() - VANISH_WINDOW_SEC - 60), own);
    await processEvent(vanish(now(), [["relay", "wss://some.other.relay"]]), own);
    await processEvent(vanish(now(), []), own);
    await processEvent(vanish(now(), [["relay", "ALL_RELAYS"], ["h", "a-space"]]), own);
    expect(await row()).toBeUndefined();

    // Named by its own address, in any spelling the relay itself takes.
    const address = config.publicRelayUrl.replace(/^[a-z]+:\/\//, "");
    await processEvent(vanish(now(), [["relay", `WSS://${address.toUpperCase()}/`]]), own);
    expect(await row()).toBeDefined();
  });

  it("a later request runs again without the earlier choice, an older one changes nothing", async () => {
    const first = vanish(now() - 600);
    expect((await deleteAccount(first, "delete")).statusCode).toBe(200);
    // The same key starts over and makes a space other people join.
    await ownSpace("vanish-again");

    await processEvent(vanish(now() - 900), own);
    expect(await row()).toMatchObject({ vanishEventId: first.id, status: "complete" });

    const second = vanish();
    await processEvent(second, own);
    expect(await row()).toMatchObject({ vanishEventId: second.id, status: "pending", ownedSpaces: null, completedAt: null });
    expect(await letItRun()).toBe(1);
    const [space] = await db.select().from(spaces).where(eq(spaces.id, "vanish-again"));
    expect(space).toMatchObject({ creatorPubkey: null });
  });

  it("an account that comes back and registers a phone is told about messages again", async () => {
    // Somebody else's phone, and the one the account had, say nothing.
    await givePhone(SAGE.pubkey, MARCUS.pubkey);
    const wrap = finalizeEvent(
      { kind: 1059, created_at: now(), tags: [["p", MARCUS.pubkey]], content: "x" },
      generateSecretKey(),
    );
    await processEvent(vanish(now() - 60), own);
    expect(await authorBlocked(wrap)).toBe(true);
    await letItRun();
    accountDeletionService.invalidate();
    expect(await authorBlocked(wrap)).toBe(true);

    await givePhone(MARCUS.pubkey);
    accountDeletionService.invalidate();
    expect(await authorBlocked(wrap)).toBe(false);
  });
});
