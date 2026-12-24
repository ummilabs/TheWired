/**
 * A moderator's message deletion (kind 9005) in the space's log: the relay
 * carries it out and records it in relay.deleted_events, the ingest worker
 * writes who removed whose messages. Ids only, never the text.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { desc, sql } from "drizzle-orm";
import { finalizeEvent } from "nostr-tools";
import { db } from "../../src/db/connection.js";
import { moderationAuditLog } from "../../src/db/schema/moderation.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { planIngest, processEvent, type IngestContext } from "../../src/workers/ingestHandlers.js";
import { flushSpaceSignal, resetSpaceSignalForTests, setSpaceSignalPublisherForTests, type SpaceSignalEvent } from "../../src/services/spaceSignalService.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { config } from "../../src/config.js";
import { DECKARD, LUNA, MARCUS, ZARA } from "../helpers/testUsers.js";

const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const SPACE = "mod-delete-space";
const ext: IngestContext = { relayUrl: "wss://ext", isOwnRelay: false, allowedSpaceIds: new Set([SPACE]) };
const id = (name: string) => createHash("sha256").update(`mod-delete:${name}`).digest("hex");

const mutable = config as unknown as { ingestSecretKey: string };
const savedKey = mutable.ingestSecretKey;
const nudges: SpaceSignalEvent[] = [];
let restore: () => void;

function deletion(targets: string[], over: { space?: string; secretKey?: Uint8Array } = {}) {
  return finalizeEvent(
    {
      kind: 9005, created_at: Math.floor(Date.now() / 1000), content: "",
      tags: [["h", over.space ?? SPACE], ...targets.map((t) => ["e", t])],
    },
    over.secretKey ?? DECKARD.secretKey,
  );
}
/** What the relay wrote down when it carried a deletion out. */
async function recorded(name: string, author: string, by = DECKARD.pubkey) {
  await db.execute(
    sql`INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by) VALUES (${id(name)}, ${author}, ${by})
        ON CONFLICT DO NOTHING`,
  );
  return id(name);
}
const log = async () =>
  (await db.select().from(moderationAuditLog).orderBy(desc(moderationAuditLog.targetPubkey))).map((e) => ({
    action: e.action, space: e.spaceId, actor: e.actorPubkey, target: e.targetPubkey, details: JSON.parse(e.details!),
  }));

beforeAll(() => {
  restore = setSpaceSignalPublisherForTests(async (e) => void nudges.push(e));
  mutable.ingestSecretKey ||= "1".repeat(64);
});
beforeEach(async () => {
  nudges.length = 0;
  await db.insert(spaces).values({ id: SPACE, name: "s", hostRelay: "wss://relay.test", creatorPubkey: LUNA.pubkey, createdAt: 1_700_000_000 });
});
afterEach(async () => {
  resetSpaceSignalForTests();
  await db.execute(sql`DELETE FROM relay.deleted_events WHERE deleted_by IN (${DECKARD.pubkey}, ${ZARA.pubkey})`);
});
afterAll(() => {
  restore();
  mutable.ingestSecretKey = savedKey;
});

describe("kind 9005 → the space's log", () => {
  it("is taken from our own relay only", () => {
    expect(planIngest(deletion([id("a")]), own)).toEqual({ action: "moderatorDelete", indexSearch: false });
    expect(planIngest(deletion([id("a")]), ext).action).toBeNull();
  });

  it("writes one entry per author with the ids, once, and nudges open screens", async () => {
    const a = await recorded("a", ZARA.pubkey);
    const b = await recorded("b", ZARA.pubkey);
    const c = await recorded("c", MARCUS.pubkey);
    const ev = deletion([a, b, c, a]);
    await processEvent(ev, own);
    await processEvent(ev, own); // replayed on reconnect

    const entries = await log();
    expect(entries).toHaveLength(2);
    for (const [author, ids] of [[ZARA.pubkey, [a, b]], [MARCUS.pubkey, [c]]] as const) {
      const entry = entries.find((e) => e.target === author)!;
      expect(entry).toMatchObject({ action: "message_delete", space: SPACE, actor: DECKARD.pubkey });
      expect(entry.details.count).toBe(ids.length);
      expect([...entry.details.eventIds].sort()).toEqual([...ids].sort());
    }
    await flushSpaceSignal(SPACE);
    expect(nudges).toHaveLength(1);
    expect(nudges[0].tags).toContainEqual(["what", "moderation"]);
  });

  it("is written for a shadowed moderator too: the message is gone for everyone", async () => {
    await db.execute(
      sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by, mode) VALUES (${DECKARD.pubkey}, 'admin', 'shadowed')`,
    );
    suspensionService.invalidate();
    try {
      await processEvent(deletion([await recorded("shadow", ZARA.pubkey)]), own);
      expect((await log()).map((e) => [e.actor, e.target])).toEqual([[DECKARD.pubkey, ZARA.pubkey]]);
    } finally {
      await db.execute(sql`DELETE FROM relay.suspended_pubkeys WHERE pubkey = ${DECKARD.pubkey}`);
      suspensionService.invalidate();
    }
  });

  it("says only what the relay did: not a target it left alone, nor one someone else deleted", async () => {
    const real = await recorded("real", ZARA.pubkey);
    const byAuthor = await recorded("by-author", ZARA.pubkey, ZARA.pubkey);
    await processEvent(deletion([real, byAuthor, id("never-existed")]), own);
    expect((await log()).map((e) => e.details)).toEqual([{ count: 1, eventIds: [real] }]);
  });

  it("is silent about someone's own messages, other groups, and an event that names nothing", async () => {
    const mine = await recorded("mine", DECKARD.pubkey);
    const theirs = await recorded("theirs", ZARA.pubkey);
    await processEvent(deletion([mine]), own);
    await processEvent(deletion([theirs], { space: "a-relay-native-group" }), own);
    await processEvent(deletion([]), own);
    expect(await log()).toEqual([]);
    await flushSpaceSignal(SPACE);
    expect(nudges).toEqual([]);
  });
});
