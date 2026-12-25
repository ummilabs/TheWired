/**
 * The nightly sweep brings an index that is wrong in any way back in line with
 * the relay's table. The first pass after an update is what moves the documents
 * of an older version over, so it may be stopped anywhere and started again.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { sql } from "drizzle-orm";

vi.mock("../../src/lib/meilisearch.js", async () =>
  (await import("../helpers/fakeSearchEngine.js")).meilisearchMock);

import { db } from "../../src/db/connection.js";
import { getRedis } from "../../src/lib/redis.js";
import type { NostrEvent } from "../../src/workers/ingestHandlers.js";
import { sweepSearchIndex } from "../../src/workers/searchIndexSweep.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { addressDocId, searchAddressOf, searchDocId } from "../../src/lib/eventSearchDoc.js";
import { insertRelayEvent, resetRelayModeration } from "../helpers/relayEvents.js";
import { searchEngine, type Doc } from "../helpers/fakeSearchEngine.js";

const T = 1_700_000_000;
const author = generateSecretKey();
const index = () => searchEngine.index("events");
const sweep = (opts = {}) => sweepSearchIndex({ pauseMs: 0, ...opts });

function signed(kind: number, tags: string[][] = [], content = "", created_at = T, sk = author): NostrEvent {
  return finalizeEvent({ kind, created_at, tags, content }, sk) as NostrEvent;
}
const article = (d: string, title: string, created_at = T) => signed(30023, [["d", d], ["title", title]], "body", created_at);

/** What an older version wrote: every version keyed by its event id. */
const oldDoc = (e: NostrEvent): Doc => ({
  id: e.id, kind: e.kind, pubkey: e.pubkey, content: e.content, created_at: e.created_at, tags: e.tags,
});
/** Each document's key and the event it stands for. */
const held = () =>
  index()
    .docs()
    .map((d) => [d.id, d.event_id ?? d.id])
    .sort();
const expected = (...events: NostrEvent[]) => events.map((e) => [searchDocId(e), e.id]).sort();

const cleanRelay = () => db.execute(sql`DELETE FROM relay.events`);
beforeEach(async () => {
  searchEngine.reset();
  await getRedis().flushall();
  await cleanRelay();
  await resetRelayModeration();
  suspensionService.invalidate();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await cleanRelay();
  await resetRelayModeration();
});

/** Three versions of each of `n` articles, a note between them, in the shape
 *  an older version left behind. Returns what should be left of it. */
async function oldIndex(n: number): Promise<NostrEvent[]> {
  const live: NostrEvent[] = [];
  const docs: Doc[] = [];
  for (let i = 0; i < n; i++) {
    const versions = [0, 1, 2].map((v) => article(`essay-${i}`, `Essay ${i} v${v}`, T + i * 10 + v));
    const note = signed(1, [], `note ${i}`, T + i);
    for (const e of [...versions, note]) await insertRelayEvent(e);
    docs.push(...versions.slice(0, 2).map(oldDoc), oldDoc(note), oldDoc(versions[2]));
    live.push(versions[2], note);
  }
  await index().addDocuments(docs);
  index().writes = [];
  return live;
}

describe("the search index sweep", () => {
  it("moves the documents of an older version over: one per article, keyed by its address", async () => {
    const live = await oldIndex(4);
    const result = await sweep();
    expect(held()).toEqual(expected(...live));
    expect(result).toMatchObject({ removed: 12, added: 0 });
    const essay = index().get(addressDocId(searchAddressOf(live[0])!))!;
    expect(essay).toMatchObject({ content: "Essay 0 v2\nbody", event_id: live[0].id });
  });

  it("misses nothing when there are more documents than one step looks at", async () => {
    const live = await oldIndex(130); // 520 documents, 200 at a time
    await sweep();
    expect(held()).toEqual(expected(...live));
  }, 60_000);

  it("never leaves an article without a document on the way", async () => {
    const live = await oldIndex(3);
    const articles = new Set(live.filter((e) => e.kind === 30023).map((e) => e.id));
    const add = index().addDocuments;
    const remove = index().deleteDocuments;
    const check = () => {
      const events = new Set(index().docs().map((d) => d.event_id ?? d.id));
      for (const id of articles) expect(events.has(id)).toBe(true);
    };
    index().addDocuments = (batch) => { const task = add(batch); check(); return task; };
    index().deleteDocuments = (what) => { const task = remove(what); check(); return task; };
    await sweep();
    expect(index().writes.length).toBeGreaterThan(1);
  });

  it("ends in the same place when it was stopped after any of its writes", async () => {
    const live = await oldIndex(3);
    const before = index().docs();
    await sweep();
    const steps = index().writes.length;
    expect(steps).toBeGreaterThan(1);
    for (let stopAfter = 0; stopAfter < steps; stopAfter++) {
      searchEngine.reset();
      await index().addDocuments(before);
      // The process ends here: every later write is lost.
      const cut = (write: (arg: never) => unknown) => (arg: never) => {
        if (index().writes.length > stopAfter) throw new Error("gone");
        return write(arg);
      };
      const { addDocuments, deleteDocuments } = index();
      Object.assign(index(), { addDocuments: cut(addDocuments), deleteDocuments: cut(deleteDocuments) });
      await sweep().catch(() => undefined);
      Object.assign(index(), { addDocuments, deleteDocuments });
      await sweep();
      expect(held()).toEqual(expected(...live));
    }
  });

  it("takes out what is not public any more, and chat", async () => {
    const stranger = generateSecretKey();
    const kept = signed(1, [], "kept");
    const expired = signed(1, [["expiration", String(T + 1)]], "expired");
    const suspended = signed(1, [], "suspended", T, stranger);
    const chat = signed(9, [], "chat without a space");
    const deleted = signed(1, [], "deleted while the engine was away");
    for (const e of [kept, expired, suspended, chat]) await insertRelayEvent(e);
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${getPublicKey(stranger)}, 'test')`);
    await index().addDocuments([kept, expired, suspended, chat, deleted].map(oldDoc));
    await sweep();
    expect(held()).toEqual(expected(kept));
  });

  it("brings an address document up to date, or takes it out", async () => {
    const [v1, v2] = [article("essay", "One"), article("essay", "Two", T + 5)];
    const lost = article("lost", "Its deletion never reached us");
    const doc = (e: NostrEvent): Doc => ({
      id: searchDocId(e), event_id: e.id, address: searchAddressOf(e)!, kind: e.kind, pubkey: e.pubkey, content: "", created_at: e.created_at,
    });
    await insertRelayEvent(v2);
    await index().addDocuments([doc(v1), doc(lost)]);
    await sweep();
    expect(held()).toEqual(expected(v2));
  });

  it("adds the public posts that have no document, the newest first", async () => {
    const notes = Array.from({ length: 450 }, (_, i) => signed(1, [], `note ${i}`, T + i));
    for (const e of notes) await insertRelayEvent(e);
    await insertRelayEvent(signed(1, [["h", "space"]], "in a space", T + 9999));
    await insertRelayEvent(article("essay", "Essay", T + 9999));
    expect(await sweep()).toMatchObject({ added: 451 });
    const docs = index().docs();
    expect(docs).toHaveLength(451);
    // It writes 50 at a time, in no particular order among those.
    expect(Math.min(...docs.slice(0, 50).map((doc) => doc.created_at as number))).toBe(T + 401);
  }, 60_000);

  describe("with more posts than one pass looks at", () => {
    const window = 50;
    const pass = (opts = {}) => sweep({ fillWindow: window, ...opts });
    /** 230 notes, sent in three seconds: many more in one than a pass takes. */
    let notes: NostrEvent[];
    beforeEach(async () => {
      notes = Array.from({ length: 230 }, (_, i) => signed(1, [], `note ${i}`, T + Math.floor(i / 80)));
      for (const e of notes) await insertRelayEvent(e);
    });

    it("has every post back after some passes, the newest first", async () => {
      const counts: number[] = [];
      for (let i = 0; i < 4; i++) {
        await pass();
        counts.push(index().docs().length);
      }
      expect(counts).toEqual([100, 150, 200, 230]);
      expect(held()).toEqual(expected(...notes));
      expect(Math.min(...index().docs().slice(0, 50).map((doc) => doc.created_at as number))).toBe(T + 2);
    });

    it("starts over at the end, so a document lost later comes back too", async () => {
      for (let i = 0; i < 4; i++) await pass();
      const lost = index().docs()[180].id;
      await index().deleteDocument(lost);
      let passes = 0;
      while (!index().has(lost) && passes < 10) {
        await pass();
        passes++;
      }
      expect(passes).toBeLessThanOrEqual(4);
      expect(held()).toEqual(expected(...notes));
    });

    it("leaves nothing out after a pass that failed or was stopped", async () => {
      await pass();
      index().failTasks = true;
      await expect(pass()).rejects.toThrow("no space left");
      index().failTasks = false;
      const stopping = new AbortController();
      const add = index().addDocuments;
      index().addDocuments = (batch) => {
        stopping.abort();
        return add(batch.slice(0, 1));
      };
      await pass({ signal: stopping.signal });
      index().addDocuments = add;
      for (let i = 0; i < 3; i++) await pass();
      expect(held()).toEqual(expected(...notes));
    });

    it("does its work without Redis, as far as it gets", async () => {
      vi.spyOn(getRedis(), "get").mockRejectedValue(new Error("away"));
      vi.spyOn(getRedis(), "set").mockRejectedValue(new Error("away"));
      expect(await pass()).toMatchObject({ added: 100 });
      expect(await pass()).toMatchObject({ added: 0 });
    });
  });

  it("writes nothing when the index is in order", async () => {
    await oldIndex(3);
    await sweep();
    index().writes = [];
    expect(await sweep()).toMatchObject({ checked: 6, removed: 0, added: 0 });
    expect(index().writes).toEqual([]);
  });

  it("does not touch the index when the table is empty", async () => {
    await index().addDocuments([oldDoc(signed(1, [], "the only copy"))]);
    expect(await sweep()).toBeNull();
    expect(index().docs()).toHaveLength(1);
  });

  it("stops when the engine could not do what it was asked", async () => {
    await oldIndex(2);
    const before = held();
    index().failTasks = true;
    await expect(sweep()).rejects.toThrow("no space left");
    expect(index().writes).toHaveLength(1);
    index().failTasks = false;
    expect(held()).toEqual(before);
  });

  it("stops between two steps when the backend shuts down", async () => {
    await oldIndex(2);
    index().writes = [];
    const stopping = new AbortController();
    stopping.abort();
    await sweep({ signal: stopping.signal });
    expect(index().writes).toEqual([]);
  });
});
