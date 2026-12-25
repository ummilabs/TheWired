/**
 * Notification preferences — the server-side push gate the mobile client
 * mirrors its local settings into. PUT is a partial upsert; watchedPubkeys
 * rewrites the watched_by inverted index in the same transaction.
 *
 * Harness TRUNCATEs app.* between tests. Needs Postgres `thewired_test`.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, sql } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, JAYDEE } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { watchedBy } from "../../src/db/schema/notifications.js";

let server: FastifyInstance;

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await closeTestServer();
});

const get = (pubkey?: string) =>
  server.inject({
    method: "GET",
    url: "/notifications/preferences",
    headers: pubkey ? { "x-auth-pubkey": pubkey } : {},
  });

const put = (pubkey: string, payload: Record<string, unknown>) =>
  server.inject({
    method: "PUT",
    url: "/notifications/preferences",
    headers: { "x-auth-pubkey": pubkey },
    payload,
  });

describe("/notifications/preferences", () => {
  it("requires auth and defaults to everything on", async () => {
    expect((await get()).statusCode).toBe(401);
    const res = await get(LUNA.pubkey);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      enabled: true,
      mentions: true,
      replies: true,
      reactions: true,
      zaps: true,
      releases: true,
      friendRequests: true,
      spaceReports: true,
      spaceModes: {},
      watchedPubkeys: [],
      dndUntil: null,
    });
  });

  it("partial PUT keeps untouched fields and round-trips the new ones", async () => {
    expect((await put(LUNA.pubkey, { zaps: false, spaceModes: { s1: "mentions" } })).statusCode).toBe(200);
    expect((await put(LUNA.pubkey, { dndUntil: 1_800_000_000_000 })).statusCode).toBe(200);
    const data = (await get(LUNA.pubkey)).json().data;
    expect(data.zaps).toBe(false);
    expect(data.replies).toBe(true);
    expect(data.spaceModes).toEqual({ s1: "mentions" });
    expect(data.dndUntil).toBe(1_800_000_000_000);

    expect((await put(LUNA.pubkey, { dndUntil: null })).statusCode).toBe(200);
    expect((await get(LUNA.pubkey)).json().data.dndUntil).toBeNull();
  });

  it("reposts is null, not false, until a client sends it", async () => {
    expect((await get(LUNA.pubkey)).json().data).toHaveProperty("reposts", null);
    // A client that does not know the field makes the row, then changes it.
    expect((await put(LUNA.pubkey, { reactions: true })).statusCode).toBe(200);
    expect((await get(LUNA.pubkey)).json().data).toHaveProperty("reposts", null);
    expect((await put(LUNA.pubkey, { zaps: false })).statusCode).toBe(200);
    expect((await get(LUNA.pubkey)).json().data).toHaveProperty("reposts", null);
  });

  it("reposts comes back as sent, and is left alone by a client that does not send it", async () => {
    // false on the row's first write is a choice, not "never sent".
    expect((await put(LUNA.pubkey, { reposts: false })).statusCode).toBe(200);
    expect((await put(LUNA.pubkey, { reactions: true })).statusCode).toBe(200);
    expect((await get(LUNA.pubkey)).json().data.reposts).toBe(false);
    expect((await put(LUNA.pubkey, { reposts: true })).statusCode).toBe(200);
    expect((await put(LUNA.pubkey, { reactions: false })).statusCode).toBe(200);
    expect((await get(LUNA.pubkey)).json().data).toMatchObject({ reposts: true, reactions: false });
    expect((await put(LUNA.pubkey, { reposts: "yes" })).statusCode).toBe(400);
  });

  it("carries the musicUpdates switch (default on) and round-trips it", async () => {
    expect((await get(LUNA.pubkey)).json().data.musicUpdates).toBe(true);
    expect((await put(LUNA.pubkey, { musicUpdates: false })).statusCode).toBe(200);
    expect((await get(LUNA.pubkey)).json().data.musicUpdates).toBe(false);
    // Untouched by a PUT that doesn't mention it.
    await put(LUNA.pubkey, { zaps: false });
    expect((await get(LUNA.pubkey)).json().data).toMatchObject({ musicUpdates: false, zaps: false });
    expect((await put(LUNA.pubkey, { musicUpdates: "yes" })).statusCode).toBe(400);
  });

  it("carries the spaceReports switch (default on) and round-trips it", async () => {
    // A row from before the column existed counts as on, like no row at all.
    expect((await put(LUNA.pubkey, { zaps: false })).statusCode).toBe(200);
    expect((await get(LUNA.pubkey)).json().data.spaceReports).toBe(true);
    expect((await put(LUNA.pubkey, { spaceReports: false })).statusCode).toBe(200);
    await put(LUNA.pubkey, { zaps: true });
    expect((await get(LUNA.pubkey)).json().data).toMatchObject({ spaceReports: false, zaps: true });
    expect((await put(LUNA.pubkey, { spaceReports: "no" })).statusCode).toBe(400);
  });

  it("carries the @everyone switches and the mute end times, and round-trips them", async () => {
    const fresh = (await get(LUNA.pubkey)).json().data;
    expect(fresh).toMatchObject({ everyone: true, everyoneMutedSpaces: [], spaceMuteUntil: {} });

    const until = Math.floor(Date.now() / 1000) + 3600;
    const res = await put(LUNA.pubkey, {
      everyone: false,
      everyoneMutedSpaces: ["s1"],
      spaceMuteUntil: { s1: until, s2: null },
    });
    expect(res.statusCode).toBe(200);
    expect((await get(LUNA.pubkey)).json().data).toMatchObject({
      everyone: false,
      everyoneMutedSpaces: ["s1"],
      spaceMuteUntil: { s1: until, s2: null },
    });
    // A partial PUT that names neither leaves them alone…
    await put(LUNA.pubkey, { zaps: false });
    expect((await get(LUNA.pubkey)).json().data.spaceMuteUntil).toEqual({ s1: until, s2: null });
    // …and an unmute is an empty map.
    await put(LUNA.pubkey, { spaceMuteUntil: {} });
    expect((await get(LUNA.pubkey)).json().data.spaceMuteUntil).toEqual({});

    expect((await put(LUNA.pubkey, { spaceMuteUntil: { s1: "soon" } })).statusCode).toBe(400);
    expect((await put(LUNA.pubkey, { spaceMuteUntil: { s1: -5 } })).statusCode).toBe(400);
    expect((await put(LUNA.pubkey, { everyone: "no" })).statusCode).toBe(400);
  });

  it("a plain mute list written on its own clears mutes that ran out, so they cannot outrank it", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const live = { later: nowSec + 3600, always: null };
    await put(LUNA.pubkey, { spaceMuteUntil: { s1: nowSec - 60, ...live } });
    expect((await put(LUNA.pubkey, { mutedSpaces: ["s1"] })).statusCode).toBe(200);
    expect((await get(LUNA.pubkey)).json().data).toMatchObject({ mutedSpaces: ["s1"] });
    expect((await get(LUNA.pubkey)).json().data.spaceMuteUntil).toEqual(live);
    // Both written together are both kept as written.
    await put(LUNA.pubkey, { mutedSpaces: ["s2"], spaceMuteUntil: { s2: nowSec - 5 } });
    expect((await get(LUNA.pubkey)).json().data.spaceMuteUntil).toEqual({ s2: nowSec - 5 });
    // Nothing left in the map: an empty one, not null.
    await put(LUNA.pubkey, { mutedSpaces: [] });
    expect((await get(LUNA.pubkey)).json().data.spaceMuteUntil).toEqual({});
  });

  it("validates modes, pubkeys and sizes", async () => {
    expect((await put(LUNA.pubkey, { spaceModes: { s1: "loud" } })).statusCode).toBe(400);
    expect((await put(LUNA.pubkey, { watchedPubkeys: ["not-hex"] })).statusCode).toBe(400);
    expect((await put(LUNA.pubkey, { dndUntil: -1 })).statusCode).toBe(400);
    expect(
      (await put(LUNA.pubkey, { watchedPubkeys: Array.from({ length: 501 }, (_, i) => i.toString(16).padStart(64, "0")) }))
        .statusCode,
    ).toBe(400);
  });

  it("watchedPubkeys rewrites the inverted index for this watcher only", async () => {
    await put(LUNA.pubkey, { watchedPubkeys: [MARCUS.pubkey, JAYDEE.pubkey, MARCUS.pubkey] });
    await put(JAYDEE.pubkey, { watchedPubkeys: [MARCUS.pubkey] });

    let rows = await db.select().from(watchedBy).where(eq(watchedBy.authorPubkey, MARCUS.pubkey));
    expect(rows.map((r) => r.watcherPubkey).sort()).toEqual([JAYDEE.pubkey, LUNA.pubkey].sort());
    expect((await get(LUNA.pubkey)).json().data.watchedPubkeys).toEqual([MARCUS.pubkey, JAYDEE.pubkey]);

    // LUNA drops MARCUS; JAYDEE's watch survives.
    await put(LUNA.pubkey, { watchedPubkeys: [JAYDEE.pubkey] });
    rows = await db.select().from(watchedBy).where(eq(watchedBy.authorPubkey, MARCUS.pubkey));
    expect(rows.map((r) => r.watcherPubkey)).toEqual([JAYDEE.pubkey]);

    // A PUT without watchedPubkeys leaves the index alone.
    await put(LUNA.pubkey, { zaps: false });
    rows = await db.select().from(watchedBy).where(eq(watchedBy.watcherPubkey, LUNA.pubkey));
    expect(rows.map((r) => r.authorPubkey)).toEqual([JAYDEE.pubkey]);
  });

  it("a failed watched_by rewrite rolls the whole PUT back", async () => {
    // A trigger that rejects one specific author simulates a mid-transaction
    // insert failure AFTER the delete of the old rows: everything — the
    // preference upsert and the index delete — must roll back together.
    const POISON = "f".repeat(64);
    await db.execute(sql`
      CREATE OR REPLACE FUNCTION app.reject_poison_watch() RETURNS trigger AS $$
      BEGIN
        IF NEW.author_pubkey = '${sql.raw(POISON)}' THEN
          RAISE EXCEPTION 'poison author';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db.execute(sql`
      CREATE TRIGGER poison_watch_guard BEFORE INSERT ON app.watched_by
      FOR EACH ROW EXECUTE FUNCTION app.reject_poison_watch()`);
    try {
      expect((await put(LUNA.pubkey, { watchedPubkeys: [MARCUS.pubkey] })).statusCode).toBe(200);

      const res = await put(LUNA.pubkey, { zaps: false, watchedPubkeys: [JAYDEE.pubkey, POISON] });
      expect(res.statusCode).toBe(500);

      // The old watch survives (the delete rolled back) and the preference
      // change from the same request was not applied.
      const rows = await db.select().from(watchedBy).where(eq(watchedBy.watcherPubkey, LUNA.pubkey));
      expect(rows.map((r) => r.authorPubkey)).toEqual([MARCUS.pubkey]);
      const data = (await get(LUNA.pubkey)).json().data;
      expect(data.zaps).toBe(true);
      expect(data.watchedPubkeys).toEqual([MARCUS.pubkey]);
    } finally {
      await db.execute(sql`DROP TRIGGER IF EXISTS poison_watch_guard ON app.watched_by`);
      await db.execute(sql`DROP FUNCTION IF EXISTS app.reject_poison_watch()`);
    }
  });
});
