/**
 * A post that is sent again at the moment an operator removes it. The relay has
 * let the copy through and is storing it; the removal waits for that, so that
 * its delete finds the copy (`event_lock_key` in the relay's db/event_store.rs).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { finalizeEvent } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { DECKARD, LUNA } from "../helpers/testUsers.js";
import { deleteRelayEventsByPubkey, insertMusicEvent, insertRelayEvent, resetRelayModeration } from "../helpers/relayEvents.js";
import { db } from "../../src/db/connection.js";
import { removeEvent, removeMusic } from "../../src/services/platformModeration.js";

const ctx = { actor: DECKARD.pubkey };

beforeAll(async () => {
  await buildTestServer();
});

beforeEach(async () => {
  await resetRelayModeration();
  await deleteRelayEventsByPubkey([LUNA.pubkey]);
});

afterAll(async () => {
  await deleteRelayEventsByPubkey([LUNA.pubkey]);
  await resetRelayModeration();
  await closeTestServer();
});

async function isStored(id: string): Promise<boolean> {
  return ((await db.execute(sql`SELECT 1 FROM relay.events WHERE id = ${id}`)) as unknown as unknown[]).length > 0;
}

/** Until somebody in this database waits for an advisory lock, for 5 s at most. */
async function somebodyWaits(): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const waiting = (await db.execute(
      sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    )) as unknown as unknown[];
    if (waiting.length > 0) return;
    await sleep(10);
  }
}

/** What the relay does with a copy of a stored event: it takes the lock, sees no
 *  removal, and inserts the event when the test says so. */
async function relayStoring(id: string) {
  const [row] = (await db.execute(sql`SELECT * FROM relay.events WHERE id = ${id}`)) as unknown as unknown[];
  let locked!: () => void;
  let insert!: () => void;
  const hasLock = new Promise<void>((resolve) => (locked = resolve));
  const mayInsert = new Promise<void>((resolve) => (insert = resolve));
  const done = db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(('x' || left(${id}, 16))::bit(64)::bigint)`);
    locked();
    await mayInsert;
    await tx.execute(
      sql`INSERT INTO relay.events SELECT * FROM jsonb_populate_record(NULL::relay.events, ${JSON.stringify(row)}::jsonb)
          ON CONFLICT (id) DO NOTHING`,
    );
  });
  await hasLock;
  return { finish: () => (insert(), done) };
}

describe("a copy the relay is storing while an operator removes the event", () => {
  it("goes with the post", async () => {
    const note = finalizeEvent(
      { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: "sent again" },
      LUNA.secretKey,
    );
    await insertRelayEvent(note);
    const copy = await relayStoring(note.id);
    const removal = removeEvent({ eventId: note.id }, ctx);
    await Promise.race([removal, somebodyWaits()]);
    await copy.finish();

    expect(await removal).toMatchObject({ ok: true, removed: [note.id] });
    expect(await isStored(note.id)).toBe(false);
  });

  it("goes with the track", async () => {
    const slug = "copy-during-removal";
    const id = await insertMusicEvent({ kind: 31683, pubkey: LUNA.pubkey, slug });
    const copy = await relayStoring(id);
    const removal = removeMusic({ coordinate: `31683:${LUNA.pubkey}:${slug}` }, ctx);
    await Promise.race([removal, somebodyWaits()]);
    await copy.finish();

    expect(await removal).toMatchObject({ ok: true, removed: [id] });
    expect(await isStored(id)).toBe(false);
  });
});
