/**
 * Account deletions that start from a request to vanish (kind 62) our relay
 * took: which requests count, which accounts are purged, and what a call to
 * DELETE /account does when it comes later.
 *
 * What the purge takes is tested in accountDeletionBounds.test.ts, which also
 * tries each table by itself. Harness TRUNCATEs app.* between tests; relay.*
 * rows are cleaned here.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { DrizzleQueryError, eq, sql } from "drizzle-orm";
import { finalizeEvent } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { DECKARD, JAYDEE, LUNA, MARCUS, SAGE } from "../helpers/testUsers.js";
import { deleteRelayEventsByPubkey, insertRelayEvent } from "../helpers/relayEvents.js";
import { db } from "../../src/db/connection.js";
import { getRedis } from "../../src/lib/redis.js";
import { getMeilisearchClient } from "../../src/lib/meilisearch.js";
import { jobRuns, runInstrumentedJob } from "../../src/lib/metrics/index.js";
import { invites } from "../../src/db/schema/invites.js";
import { spaceMembers } from "../../src/db/schema/members.js";
import { nip05Identities } from "../../src/db/schema/nip05.js";
import { notificationPreferences } from "../../src/db/schema/notifications.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import { accountDeletions, reports } from "../../src/db/schema/reports.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { accountDeletionService } from "../../src/services/accountDeletionService.js";
import { relayDeletionRequests } from "../../src/services/relayDeletionRequests.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { reportOlderRequests, runAccountDeletions } from "../../src/workers/accountDeletionWorker.js";

const pk = MARCUS.pubkey;
const all = [pk, SAGE.pubkey, LUNA.pubkey, JAYDEE.pubkey];
const HOUR = 3600;
const DAY = 24 * HOUR;
const now = () => Math.floor(Date.now() / 1000);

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
  accountDeletionService.invalidate();
  // The backend looked for such requests for the first time a week ago.
  await firstLook(7 * DAY);
});

async function cleanRelay() {
  await deleteRelayEventsByPubkey(all);
  await db.execute(sql`DELETE FROM relay.vanished`);
  await db.execute(sql`DELETE FROM relay.groups WHERE group_id LIKE 'rdr-%'`);
  await db.execute(sql`DELETE FROM relay.suspended_pubkeys WHERE pubkey = ${pk}`);
  suspensionService.invalidate();
}

const firstLook = (agoSec: number) =>
  db.execute(sql`INSERT INTO app.relay_requests_since (since) VALUES (to_timestamp(${now() - agoSec}))
                 ON CONFLICT (only_row) DO UPDATE SET since = excluded.since`);

const request = (createdAt: number, sk = MARCUS.secretKey) =>
  finalizeEvent({ kind: 62, created_at: createdAt, tags: [["relay", "ALL_RELAYS"]], content: "" }, sk);

/** The relay took a request: dated `dated` seconds ago (or `at`), received `taken` ago. */
async function relayTook(
  pubkey = pk,
  { dated = HOUR, at = now() - dated, taken = dated, id = `rdr-${pubkey}-${dated}` }: {
    dated?: number; at?: number; taken?: number; id?: string;
  } = {},
): Promise<number> {
  await db.execute(sql`
    INSERT INTO relay.vanished (pubkey, vanished_upto, event_id, recorded_at)
    VALUES (${pubkey}, ${at}, ${id}, to_timestamp(${now() - taken}))
    ON CONFLICT (pubkey) DO UPDATE SET vanished_upto = excluded.vanished_upto, event_id = excluded.event_id,
                                       recorded_at = excluded.recorded_at`);
  return at;
}

/** A name from `ago` seconds ago: one row that is enough to be known here. */
const nameOf = (pubkey: string, ago = 2 * DAY) =>
  db.insert(nip05Identities).values({ username: pubkey.slice(0, 8), pubkey, createdAt: new Date((now() - ago) * 1000) });
const names = async () => (await db.select({ pubkey: nip05Identities.pubkey }).from(nip05Identities)).map((r) => r.pubkey);
const deletion = (pubkey = pk) => accountDeletionService.get(pubkey);

const space = (id: string, over: Partial<typeof spaces.$inferInsert> = {}) =>
  db.insert(spaces).values({
    id, name: id, hostRelay: "wss://relay.test", creatorPubkey: pk, createdAt: (now() - 2 * DAY) * 1000, memberCount: 1, ...over,
  });
/** The spaces there are: `id`, with a `*` while the account is their creator. */
const spacesNow = async () =>
  (await db.select({ id: spaces.id, by: spaces.creatorPubkey }).from(spaces)).map((s) => (s.by === pk ? `${s.id}*` : s.id)).sort();

const searchDeletes = () =>
  vi.mocked(getMeilisearchClient().index("events").deleteDocuments).mock.calls.map(([q]) => (q as { filter: string }).filter);

const del = (vanishEvent: ReturnType<typeof request>, ownedSpaces?: "delete" | "orphan") =>
  server.inject({
    method: "DELETE",
    url: "/account",
    headers: { "x-auth-pubkey": pk },
    payload: { confirm: "delete-account", vanishEvent, ...(ownedSpaces ? { ownedSpaces } : {}) },
  });

describe("which requests count", () => {
  it("purges the account up to the date of the request, ten minutes after the relay took it", async () => {
    await nameOf(pk);
    await relayTook(pk, { dated: 9 * 60 });
    await runAccountDeletions();
    expect(await deletion()).toBeNull();
    expect(await names()).toEqual([pk]);

    const at = await relayTook(pk, { dated: 11 * 60 });
    await runAccountDeletions();
    expect(await names()).toEqual([]);
    expect(await deletion()).toMatchObject({
      status: "complete", fromRelay: true, vanishCreatedAt: at, vanishEventId: `rdr-${pk}-${11 * 60}`,
      requestedAt: new Date(at * 1000), ownedSpaces: null, vanishEvent: {},
    });
  });

  it("counts one that was signed days before the relay got it, for what was there at its date", async () => {
    await nameOf(pk, 4 * DAY);
    await relayTook(pk, { dated: 5 * DAY, taken: HOUR });
    await runAccountDeletions();
    expect(await deletion()).toMatchObject({ status: "complete" });
    expect(await names()).toEqual([pk]);

    await db.delete(nip05Identities);
    await nameOf(pk, 6 * DAY);
    await relayTook(pk, { dated: 5 * DAY - 1, taken: HOUR });
    await runAccountDeletions();
    expect(await names()).toEqual([]);
  });

  it("takes what is there now for one that is dated ahead, and nothing from after that", async () => {
    await nameOf(pk);
    const at = await relayTook(pk, { at: now() + HOUR, taken: 11 * 60 });
    await relayDeletionRequests.take();
    const taken = await deletion();
    expect(taken).toMatchObject({ status: "pending", vanishCreatedAt: at });
    // The database has a clock of its own.
    expect(taken!.requestedAt.getTime()).toBeLessThan(Date.now() + 10_000);
    // A purge that comes later, or again, finds a name registered since.
    await db.update(nip05Identities).set({ createdAt: new Date(Date.now() + 60_000) });
    await accountDeletionService.resumePending();
    expect(await names()).toEqual([pk]);
  });

  it("counts one of a suspended account", async () => {
    await nameOf(pk);
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${pk}, 'admin')`);
    suspensionService.invalidate();
    await relayTook();
    await runAccountDeletions();
    expect(await names()).toEqual([]);
  });

  it("leaves those from before the first look alone, also when the relay records them later, and says how many", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await db.execute(sql`DELETE FROM app.relay_requests_since`);
    for (const known of [pk, SAGE.pubkey, LUNA.pubkey]) await nameOf(known);
    await relayTook(pk);
    // Nothing of theirs is here, and one was deleted by DELETE /account.
    await relayTook(JAYDEE.pubkey);
    const covered = await relayTook(LUNA.pubkey);
    await db.insert(accountDeletions).values({
      pubkey: LUNA.pubkey, vanishEventId: "e", vanishCreatedAt: covered, vanishEvent: {}, status: "complete",
    });

    await runAccountDeletions();
    // One the relay had stored before, and records when it starts to act on
    // them; and one it took before, with a date that is later.
    await firstLook(30 * 60);
    await relayTook(SAGE.pubkey, { dated: HOUR, taken: 20 * 60 });
    await relayTook(pk, { dated: 25 * 60, taken: HOUR });
    await runAccountDeletions();
    expect((await names()).sort()).toEqual([pk, SAGE.pubkey, LUNA.pubkey].sort());
    expect(await deletion()).toBeNull();
    expect(searchDeletes()).toEqual([]);

    // This one's deletion is under way.
    await nameOf(DECKARD.pubkey);
    const older = await relayTook(DECKARD.pubkey);
    const underWay = { pubkey: DECKARD.pubkey, vanishEventId: "e", vanishCreatedAt: older - 1, vanishEvent: { id: "e" } };
    await db.insert(accountDeletions).values(underWay);
    await reportOlderRequests();
    expect(warn.mock.calls.flat().filter((line) => String(line).includes("asked our relay"))).toEqual([
      expect.stringMatching(/^\[account-deletion\] 2 account\(s\) with data here asked our relay to vanish before 2\d{3}-/),
    ]);

    // An earlier starting point takes them in.
    await firstLook(7 * DAY);
    warn.mockClear();
    await reportOlderRequests();
    expect(warn).not.toHaveBeenCalled();
    await runAccountDeletions();
    expect(await names()).toEqual([LUNA.pubkey]);
    warn.mockRestore();
  });

  it("finds none while the relay keeps no record of them", async () => {
    await nameOf(pk);
    await db.insert(accountDeletions).values({ pubkey: pk, vanishEventId: "e", vanishCreatedAt: now(), vanishEvent: {} });
    // A run that was stopped here has left it.
    await db.execute(sql`DROP TABLE IF EXISTS relay.vanished_away`);
    await db.execute(sql`ALTER TABLE relay.vanished RENAME TO vanished_away`);
    try {
      expect(await relayDeletionRequests.take()).toBe(0);
      expect(await relayDeletionRequests.clearTheRest()).toBe(0);
      expect(await relayDeletionRequests.older()).toBeNull();
    } finally {
      await db.execute(sql`ALTER TABLE relay.vanished_away RENAME TO vanished`);
    }
  });
});

describe("a request after a deletion", () => {
  it("does nothing when DELETE /account has covered it", async () => {
    const event = request(now() - 60);
    expect((await del(event)).statusCode).toBe(200);
    const done = await deletion();
    await nameOf(pk, 30);
    await relayTook(pk, { at: event.created_at, taken: HOUR, id: event.id });
    await runAccountDeletions();
    expect(await deletion()).toEqual(done);
    expect(await names()).toEqual([pk]);
  });

  it("is purged on its own, and leaves the spaces made since to their members", async () => {
    await space("first");
    await db.insert(accountDeletions).values({
      pubkey: pk, vanishEventId: "e", vanishCreatedAt: now() - 3 * DAY, vanishEvent: { id: "e" }, completedAt: new Date(),
      requestedAt: new Date((now() - 3 * DAY) * 1000), ownedSpaces: "delete", status: "complete", steps: { outbound: 1 },
    });
    await db.insert(spaceMembers).values([{ spaceId: "first", pubkey: pk }, { spaceId: "first", pubkey: SAGE.pubkey }]);
    await nameOf(pk);
    const at = await relayTook();
    await relayDeletionRequests.take();
    expect(await deletion()).toMatchObject({
      status: "pending", completedAt: null, vanishEventId: `rdr-${pk}-${HOUR}`, vanishCreatedAt: at,
      fromRelay: true, requestedAt: new Date(at * 1000), ownedSpaces: null,
    });
    // Of the event itself nothing is kept, neither the new one nor the one before.
    expect((await deletion())?.vanishEvent).toEqual({});
    await runAccountDeletions();
    expect(await names()).toEqual([]);
    expect(await spacesNow()).toEqual(["first"]);
    expect(await deletion()).toMatchObject({ status: "complete", vanishCreatedAt: at });
  });

  it("is no purge of its own when nothing of the account is here any more", async () => {
    await db.insert(accountDeletions).values({
      pubkey: pk, vanishEventId: "e", vanishCreatedAt: now() - 3 * DAY, vanishEvent: { id: "e" }, status: "complete", steps: { outbound: 1 },
    });
    const at = await relayTook();
    expect(await relayDeletionRequests.take()).toBe(0);
    expect(await relayDeletionRequests.clearTheRest()).toBe(1);
    expect(await deletion()).toMatchObject({ status: "complete", vanishCreatedAt: at, completedAt: expect.any(Date) });
  });

  it("waits until the one before is through, whose choice for the spaces holds", async () => {
    await space("first", { createdAt: (now() - 4 * DAY) * 1000 });
    await space("since", { createdAt: (now() - DAY) * 1000 });
    for (const id of ["first", "since"]) {
      await db.insert(spaceMembers).values([{ spaceId: id, pubkey: pk }, { spaceId: id, pubkey: SAGE.pubkey }]);
    }
    await db.insert(accountDeletions).values({
      pubkey: pk, vanishEventId: "e", vanishCreatedAt: now() - 3 * DAY, vanishEvent: { id: "e" },
      requestedAt: new Date((now() - 3 * DAY) * 1000), ownedSpaces: "delete",
    });
    const at = await relayTook();

    await runAccountDeletions();
    expect(await spacesNow()).toEqual(["since*"]);
    expect(await deletion()).toMatchObject({ status: "complete", vanishEventId: "e", fromRelay: false });

    await runAccountDeletions();
    expect(await spacesNow()).toEqual(["since"]);
    expect(await deletion()).toMatchObject({ status: "complete", vanishCreatedAt: at, fromRelay: true });
  });
});

describe("a newer request while the purge of an older one has not come through", () => {
  it("takes its place when both came through the relay", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await nameOf(pk);
    // One step fails: nothing can be taken out of a list that is none.
    await db.insert(notificationPreferences).values({
      pubkey: SAGE.pubkey, watchedPubkeys: pk as never, updatedAt: new Date((now() - 2 * DAY) * 1000),
    });
    await relayTook(pk, { dated: DAY });
    await runAccountDeletions();
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
    expect(await deletion()).toMatchObject({ status: "pending", vanishEventId: `rdr-${pk}-${DAY}` });
    expect(await names()).toEqual([]);

    // Nothing is left in any table, and still it is not one of the others.
    const at = await relayTook(pk, { dated: HOUR });
    expect(await relayDeletionRequests.clearTheRest()).toBe(0);
    expect(await relayDeletionRequests.take()).toBe(1);
    expect(await deletion()).toMatchObject({ status: "pending", vanishCreatedAt: at, requestedAt: new Date(at * 1000) });
    await db.delete(notificationPreferences);
    await runAccountDeletions();
    expect(await deletion()).toMatchObject({ status: "complete", vanishCreatedAt: at });
  });
});

describe("a call to DELETE /account at the moment the relay's requests are read", () => {
  it.each([
    ["take", "pending"],
    ["take", "complete"],
    ["clearTheRest", "pending"],
    ["clearTheRest", "complete"],
  ] as const)("keeps what it wrote: %s, %s", async (part, status) => {
    if (part === "take") await nameOf(pk);
    const at = await relayTook();
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const own = {
      // A pending one is left alone whatever its date; one that is through,
      // when it covers the relay's request.
      pubkey: pk, vanishEventId: "own", vanishCreatedAt: status === "pending" ? at - 1 : at, vanishEvent: { id: "own" },
      ownedSpaces: "orphan" as const, status,
    };
    const calling = db.transaction(async (tx) => {
      await tx.insert(accountDeletions).values(own);
      await held;
    });
    const reading = relayDeletionRequests[part]();
    await vi.waitFor(async () => {
      const waiting = await db.execute(sql`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%app.account_deletions%'`);
      expect(waiting).toHaveLength(1);
    }, 10_000);
    letGo();
    await calling;
    expect(await reading).toBe(0);
    expect(await deletion()).toMatchObject({ ...own, fromRelay: false });
  });
});

describe("the order of a pass", () => {
  it("starts with what was asked for at DELETE /account", async () => {
    await nameOf(pk);
    await relayTook(pk, { dated: DAY });
    await db.insert(accountDeletions).values([SAGE, LUNA].map(({ pubkey }, i) => ({
      pubkey, vanishEventId: "e", vanishCreatedAt: now(), vanishEvent: { id: "e" }, requestedAt: new Date(Date.now() - i * 60_000),
    })));
    const run = vi.spyOn(accountDeletionService, "run");
    await runAccountDeletions();
    expect(run.mock.calls.map(([row]) => row.pubkey)).toEqual([LUNA.pubkey, SAGE.pubkey, pk]);
    run.mockRestore();
  });

  it("stops with the relay's requests after three minutes, and starts from the top the next time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // A purge takes two minutes here.
    const run = vi.spyOn(accountDeletionService, "run").mockImplementation(async (row) => {
      vi.setSystemTime(Date.now() + 2 * 60_000);
      const done = db.update(accountDeletions).set({ status: "complete" }).where(eq(accountDeletions.pubkey, row.pubkey));
      return (await done.returning())[0];
    });
    const purged = () => run.mock.calls.map(([row]) => row.pubkey);
    try {
      for (const [i, { pubkey }] of [MARCUS, SAGE, LUNA].entries()) {
        await nameOf(pubkey);
        await relayTook(pubkey, { dated: DAY - i * HOUR });
      }
      await runAccountDeletions();
      expect(purged()).toEqual([MARCUS.pubkey, SAGE.pubkey]);

      await db.insert(accountDeletions).values([JAYDEE, DECKARD].map(({ pubkey }, i) => ({
        pubkey, vanishEventId: "e", vanishCreatedAt: now(), vanishEvent: { id: "e" }, requestedAt: new Date(Date.now() + i),
      })));
      run.mockClear();
      await runAccountDeletions();
      expect(purged()).toEqual([JAYDEE.pubkey, DECKARD.pubkey, LUNA.pubkey]);
    } finally {
      run.mockRestore();
      vi.useRealTimers();
    }
  });

  it("runs the pending deletions when the relay's record cannot be read, and logs why without the query", async () => {
    const take = vi.spyOn(relayDeletionRequests, "take").mockRejectedValue(new DrizzleQueryError("SELECT $1", [pk], new Error("away")));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failures = () => jobRuns.get({ job: "accountDeletionWorker", result: "failure" });
    const before = failures();
    await db.insert(accountDeletions).values({ pubkey: pk, vanishEventId: "e", vanishCreatedAt: now(), vanishEvent: {} });
    await runInstrumentedJob("accountDeletionWorker", runAccountDeletions);
    expect(await deletion()).toMatchObject({ status: "complete" });
    expect(failures()).toBe(before + 1);
    expect(error.mock.calls).toEqual([["[account-deletion] reading the relay's requests failed:", "away"]]);
    take.mockRestore();
    error.mockRestore();
  });
});

describe("DELETE /account after a request that came through the relay", () => {
  it("runs the purge up to now, and asks about the spaces made since", async () => {
    const event = request(now() - 9 * 60);
    await nameOf(pk);
    await relayTook(pk, { at: event.created_at, taken: 11 * 60, id: event.id });
    await runAccountDeletions();
    expect(await deletion()).toMatchObject({ status: "complete", vanishEventId: event.id });

    await nameOf(pk, 60);
    await space("since", { createdAt: Date.now() - 60_000 });
    const ask = await del(event);
    expect(ask.statusCode).toBe(409);
    expect(ask.json()).toMatchObject({ code: "OWNS_SPACES", spaces: [{ id: "since" }] });
    expect((await del(event, "delete")).statusCode).toBe(200);
    expect(await names()).toEqual([]);
    expect(await spacesNow()).toEqual([]);
    const row = await deletion();
    expect(row).toMatchObject({ status: "complete", fromRelay: false, ownedSpaces: "delete", vanishEvent: { id: event.id } });
    expect(row?.requestedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("needs a fresh event for it", async () => {
    const event = request(now() - 20 * 60);
    await nameOf(pk);
    await relayTook(pk, { at: event.created_at, id: event.id });
    await runAccountDeletions();
    await nameOf(pk, 60);
    expect((await del(event)).json()).toMatchObject({ code: "STALE_EVENT" });
    expect(await names()).toEqual([pk]);
  });

  it("keeps the later date of the two requests", async () => {
    await nameOf(pk);
    const at = await relayTook(pk, { dated: 60, taken: HOUR });
    await runAccountDeletions();
    await nameOf(pk, 30);
    expect((await del(request(now() - 5 * 60))).statusCode).toBe(200);
    expect(await names()).toEqual([]);
    expect(await deletion()).toMatchObject({
      vanishCreatedAt: at, vanishEventId: `rdr-${pk}-60`, fromRelay: false, status: "complete",
    });
  });

  it("stays pending for its own purge when that of the relay's request ends meanwhile", async () => {
    await nameOf(pk);
    const event = request(now() - HOUR);
    await relayTook(pk, { id: event.id });
    await relayDeletionRequests.take();
    const asItWas = await deletion();
    await db.update(accountDeletions).set({ fromRelay: false, requestedAt: new Date() }).where(eq(accountDeletions.pubkey, pk));
    await accountDeletionService.run(asItWas!);
    expect(await deletion()).toMatchObject({ status: "pending", completedAt: null });
  });
});

describe("spaces nobody was asked about", () => {
  beforeEach(async () => {
    await space("alone");
    await space("with-others");
    await space("alone-without-a-row");
    await space("made-since", { createdAt: Date.now() });
    await space("relay-native", { spaceMode: "nip29" });
    await space("rdr-others");
    await db.insert(spaceMembers).values([
      { spaceId: "alone", pubkey: pk },
      { spaceId: "with-others", pubkey: pk },
      { spaceId: "with-others", pubkey: SAGE.pubkey },
      { spaceId: "made-since", pubkey: pk },
    ]);
    await db.execute(sql`INSERT INTO relay.groups (group_id) VALUES ('rdr-others')`);
    await db.execute(sql`INSERT INTO relay.group_members (group_id, pubkey) VALUES ('rdr-others', ${SAGE.pubkey})`);
  });

  it("go with their creator when nobody else is in them, and stay for their members otherwise", async () => {
    await relayTook();
    await runAccountDeletions();
    expect(await spacesNow()).toEqual(["made-since*", "rdr-others", "relay-native", "with-others"].sort());
  });

  it("stay the account's own, and with it in them, when it has used them since", async () => {
    await db.insert(invites).values(["alone", "with-others"].map((id) => ({ code: `since-${id}`, spaceId: id, createdBy: pk })));
    await relayTook();
    await runAccountDeletions();
    expect(await spacesNow()).toEqual(["alone*", "made-since*", "rdr-others", "relay-native", "with-others*"].sort());
    const memberOf = await db.select({ id: spaceMembers.spaceId }).from(spaceMembers).where(eq(spaceMembers.pubkey, pk));
    expect(memberOf.map((m) => m.id).sort()).toEqual(["alone", "made-since", "with-others"]);
  });

  it("stay for somebody who is joining at that moment", async () => {
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const joining = db.transaction(async (tx) => {
      await tx.insert(spaceMembers).values({ spaceId: "alone", pubkey: SAGE.pubkey });
      await held;
    });
    await relayTook();
    const pass = runAccountDeletions();
    // The purge has come to the space the other transaction holds on to.
    await vi.waitFor(async () => {
      const waiting = await db.execute(sql`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%app.spaces%'`);
      expect(waiting).toHaveLength(1);
    }, 10_000);
    letGo();
    await joining;
    await pass;
    expect(await spacesNow()).toContain("alone");
  });

  it("all stay when the account chose that", async () => {
    expect((await del(request(now()), "orphan")).statusCode).toBe(200);
    expect(await spacesNow()).toEqual(
      ["alone", "alone-without-a-row", "made-since", "rdr-others", "relay-native", "with-others"].sort(),
    );
  });
});

describe("accounts that have nothing here", () => {
  it("lose their search documents and are done", async () => {
    const step = vi.spyOn(accountDeletionService, "run");
    const at = await relayTook();
    await runAccountDeletions();
    expect(searchDeletes()).toEqual(Array(4).fill(`pubkey IN ["${pk}"]`));
    expect(step).not.toHaveBeenCalled();
    step.mockRestore();
    expect(await deletion()).toMatchObject({
      status: "complete", completedAt: expect.any(Date), vanishCreatedAt: at, steps: {}, fromRelay: true,
    });

    await runAccountDeletions();
    expect(searchDeletes()).toHaveLength(4);
  });

  it("lose their profile and their name on reports, as far as that is from before the request", async () => {
    const at = await relayTook();
    for (const { pubkey } of [SAGE, LUNA]) await relayTook(pubkey, { at });
    // Too early for this one, and another has not asked.
    await relayTook(DECKARD.pubkey, { at, taken: 5 * 60 });
    const profile = (pubkey: string, createdAt: number | null) => ({ pubkey, name: pubkey.slice(0, 8), createdAt, fetchedAt: 1 });
    await db.insert(cachedProfiles).values([
      profile(pk, at), profile(SAGE.pubkey, at + 1), profile(LUNA.pubkey, null), profile(JAYDEE.pubkey, at), profile(DECKARD.pubkey, at),
    ]);
    const report = (id: string, reporterPubkey: string, sec: number) => ({
      id, source: "nostr" as const, reporterPubkey, targetType: "event" as const, targetEventId: id, category: "spam" as const,
      createdAt: new Date(sec * 1000),
    });
    await db.insert(reports).values([
      report("before", pk, at), report("since", pk, at + 1), report("else", JAYDEE.pubkey, at), report("early", DECKARD.pubkey, at),
    ]);
    const purge = vi.spyOn(accountDeletionService, "run");

    await runAccountDeletions();

    expect(purge).not.toHaveBeenCalled();
    purge.mockRestore();
    for (const { pubkey } of [MARCUS, SAGE, LUNA]) expect(await deletion(pubkey)).toMatchObject({ status: "complete" });
    const profiles = (await db.select().from(cachedProfiles)).map((p) => p.pubkey);
    expect(profiles.sort()).toEqual([SAGE.pubkey, JAYDEE.pubkey, DECKARD.pubkey].sort());
    const filed = await db.select({ id: reports.id, by: reports.reporterPubkey }).from(reports);
    expect(Object.fromEntries(filed.map((r) => [r.id, r.by]))).toEqual({ before: null, since: pk, else: JAYDEE.pubkey, early: DECKARD.pubkey });
    // The profile that stays is in search again. Our relay does not have it.
    const back = vi.mocked(getMeilisearchClient().index("profiles").updateDocuments).mock.calls.flatMap(([docs]) => docs);
    expect(back).toMatchObject([{ pubkey: SAGE.pubkey }]);
  });

  it("get back what they have published since, unless they are suspended", async () => {
    const noteOf = (sk: Uint8Array) => finalizeEvent({ kind: 1, created_at: now() - 60, tags: [], content: "since" }, sk);
    const note = noteOf(SAGE.secretKey);
    for (const ev of [note, noteOf(MARCUS.secretKey), request(now() - HOUR, LUNA.secretKey)]) await insertRelayEvent(ev);
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${pk}, 'admin')`);
    suspensionService.invalidate();
    for (const pubkey of all) await relayTook(pubkey);
    const back = vi.spyOn(suspensionService, "reindexSearchDocs");
    await runAccountDeletions();
    // Nobody else has anything to put back.
    expect(back.mock.calls).toEqual([[SAGE.pubkey]]);
    back.mockRestore();
    const added = vi.mocked(getMeilisearchClient().index("events").addDocuments).mock.calls.flatMap(([docs]) => docs);
    expect(added).toMatchObject([{ id: note.id }]);
  });

  it("are tried again when the search engine is away", async () => {
    vi.mocked(getMeilisearchClient().index("events").deleteDocuments).mockRejectedValueOnce(new Error("away"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await relayTook();
    await runAccountDeletions();
    expect(await deletion()).toBeNull();
    await runAccountDeletions();
    expect(await deletion()).toMatchObject({ status: "complete" });
    error.mockRestore();
  });

  /** That many others asked the relay to vanish; all it left here is a profile. */
  const others = (n: number) =>
    db.execute(sql`
      WITH asked AS (
        INSERT INTO relay.vanished (pubkey, vanished_upto, event_id, recorded_at)
        SELECT repeat(md5(i::text), 2), ${now() - 2 * HOUR}, 'rdr-' || i, to_timestamp(${now() - 2 * HOUR})
        FROM generate_series(1, ${n}::int) AS i RETURNING pubkey)
      INSERT INTO app.cached_profiles (pubkey, created_at, fetched_at) SELECT pubkey, 1, 1 FROM asked`);

  it("take a minute of a pass, and the rest of them the next one", async () => {
    await others(700);
    const { deleteDocuments } = vi.mocked(getMeilisearchClient().index("events"));
    vi.useFakeTimers({ toFake: ["Date"] });
    // The search engine takes twenty seconds for each request here.
    deleteDocuments.mockImplementation((async () => void vi.setSystemTime(Date.now() + 20_000)) as never);
    try {
      expect(await relayDeletionRequests.clearTheRest()).toBe(500);
      expect(await relayDeletionRequests.clearTheRest()).toBe(200);
    } finally {
      deleteDocuments.mockResolvedValue({ taskUid: 0 } as never);
      vi.useRealTimers();
    }
  });

  it("come in any number, after the deletions, and are not kept in memory", async () => {
    await others(1200);
    await nameOf(pk);
    await relayTook();
    let whenTheyCame: string | undefined;
    vi.mocked(getMeilisearchClient().index("events").deleteDocuments).mockImplementation((async (q: { filter: string }) => {
      if (q.filter.startsWith("pubkey IN")) whenTheyCame ??= (await deletion())?.status;
      return { taskUid: 0 };
    }) as never);
    const purge = vi.spyOn(accountDeletionService, "run");

    await runAccountDeletions();

    expect(purge.mock.calls.map(([row]) => row.pubkey)).toEqual([pk]);
    purge.mockRestore();
    expect(await db.select().from(cachedProfiles)).toEqual([]);
    expect(whenTheyCame).toBe("complete");
    expect(searchDeletes().filter((f) => f.startsWith("pubkey IN"))).toHaveLength(3 * 4);
    const [{ n }] = (await db.execute(
      sql`SELECT COUNT(*)::int AS n FROM app.account_deletions WHERE status = 'complete'`,
    )) as unknown as Array<{ n: number }>;
    expect(n).toBe(1201);
    accountDeletionService.invalidate();
    expect([...(await accountDeletionService.deletedVanishTimes()).keys()]).toEqual([pk]);
  });
});

describe("the list the ingester goes by", () => {
  it("has an account from the moment its request is taken, and every deletion asked for at DELETE /account", async () => {
    const listed = async () => [...(await accountDeletionService.deletedVanishTimes()).keys()].sort();
    await db.insert(accountDeletions).values({
      pubkey: SAGE.pubkey, vanishEventId: "e", vanishCreatedAt: now(), vanishEvent: { id: "e" }, status: "complete",
    });
    await nameOf(pk);
    await relayTook();
    expect(await listed()).toEqual([SAGE.pubkey]);
    await relayDeletionRequests.take();
    expect(await listed()).toEqual([pk, SAGE.pubkey].sort());
  });
});
