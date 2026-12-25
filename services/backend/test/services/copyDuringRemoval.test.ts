/**
 * A post that is sent again at the moment an operator removes it. The relay has
 * let the copy through and is storing it; the removal waits for that, so that
 * its delete finds the copy (`event_lock_key` in the relay's db/event_store.rs).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { finalizeEvent } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { DECKARD, LUNA } from "../helpers/testUsers.js";
import { hold, waiting } from "../helpers/atOnce.js";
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

/** What the relay does with a copy of a stored event: it takes the lock, sees no
 *  removal, and inserts the event when the test lets it go. */
async function relayStoring(id: string) {
  const [row] = (await db.execute(sql`SELECT * FROM relay.events WHERE id = ${id}`)) as unknown as unknown[];
  return hold(
    sql`SELECT pg_advisory_xact_lock_shared(('x' || left(${id}, 16))::bit(64)::bigint)`,
    sql`INSERT INTO relay.events SELECT * FROM jsonb_populate_record(NULL::relay.events, ${JSON.stringify(row)}::jsonb)
        ON CONFLICT (id) DO NOTHING`,
  );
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
    await Promise.race([removal, waiting()]);
    await copy.letGo();

    expect(await removal).toMatchObject({ ok: true, removed: [note.id] });
    expect(await isStored(note.id)).toBe(false);
  });

  it("goes with the track", async () => {
    const slug = "copy-during-removal";
    const id = await insertMusicEvent({ kind: 31683, pubkey: LUNA.pubkey, slug });
    const copy = await relayStoring(id);
    const removal = removeMusic({ coordinate: `31683:${LUNA.pubkey}:${slug}` }, ctx);
    await Promise.race([removal, waiting()]);
    await copy.letGo();

    expect(await removal).toMatchObject({ ok: true, removed: [id] });
    expect(await isStored(id)).toBe(false);
  });
});
