/**
 * How much of one kind 5 is acted on. It may name any number of targets, and
 * each costs database and search calls: the first hundred addresses and the
 * first hundred events of its author are, and what it says of other people's
 * does not use the hundred up.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { sql } from "drizzle-orm";
import { processEvent, type IngestContext, type NostrEvent } from "../../src/workers/ingestHandlers.js";
import { db } from "../../src/db/connection.js";
import { pinnedMessages } from "../../src/db/schema/content.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { deleteRelayEventsByPubkey, ensureRelayEventsTable, insertRelayEvent } from "../helpers/relayEvents.js";

const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const sk = generateSecretKey();
const AUTHOR = getPublicKey(sk);
const OTHER = "0".repeat(64);
const T = 1_700_000_000;
const SPACE = "deletion-limits";
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

const sign = (kind: number, tags: string[][], createdAt = T) =>
  finalizeEvent({ kind, created_at: createdAt, tags, content: "" }, sk) as NostrEvent;

beforeEach(async () => {
  await ensureRelayEventsTable();
  await deleteRelayEventsByPubkey([AUTHOR]);
});
afterAll(() => deleteRelayEventsByPubkey([AUTHOR]));

describe("one kind 5", () => {
  it("deletes the first hundred releases it names, whatever else it names before them", async () => {
    for (const i of range(101)) await insertRelayEvent(sign(31683, [["d", `t${i}`]]));
    const foreign = range(150).map((i) => ["a", `31683:${OTHER}:t${i}`]);
    const mine = range(101).map((i) => ["a", `31683:${AUTHOR}:t${i}`]);
    await processEvent(sign(5, [...foreign, ...mine], T + 1), own);
    const left = (await db.execute(sql`SELECT d_tag FROM relay.events WHERE pubkey = ${AUTHOR}`)) as unknown;
    expect(left).toEqual([{ d_tag: "t100" }]);
  });

  it("takes the first hundred events it names off the pins", async () => {
    await db.insert(spaces).values({ id: SPACE, hostRelay: "wss://relay.test", name: SPACE, createdAt: T });
    const notes = range(101).map((i) => sign(9, [["h", SPACE], ["n", String(i)]]));
    for (const note of notes) await insertRelayEvent(note);
    await db.insert(pinnedMessages).values(
      notes.map((note, i) => ({ id: `p${i}`, spaceId: SPACE, channelId: "general", eventId: note.id, pinnedBy: AUTHOR })),
    );
    const malformed = range(150).map(() => ["e", "not-an-id"]);
    await processEvent(sign(5, [...malformed, ...notes.map((n) => ["e", n.id])], T + 1), own);
    expect((await db.select().from(pinnedMessages)).map((p) => p.id)).toEqual(["p100"]);
  });
});
