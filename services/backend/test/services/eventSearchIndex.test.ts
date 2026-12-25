/**
 * The post search index follows the relay's table: an article is one document
 * whatever its versions and the order they arrive in, and what is no longer
 * public is neither kept nor answered.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { eq, sql } from "drizzle-orm";

vi.mock("../../src/lib/meilisearch.js", async () =>
  (await import("../helpers/fakeSearchEngine.js")).meilisearchMock);

import { db } from "../../src/db/connection.js";
import { notificationQueue } from "../../src/db/schema/notifications.js";
import { processEvent, type IngestContext, type NostrEvent } from "../../src/workers/ingestHandlers.js";
import { eventsIndex, syncAddressDocs } from "../../src/services/eventSearchIndex.js";
import { searchService } from "../../src/services/searchService.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { addressDocId, searchAddressOf } from "../../src/lib/eventSearchDoc.js";
import { deleteRelayEventsByPubkey, insertRelayEvent, resetRelayModeration } from "../helpers/relayEvents.js";
import { searchEngine } from "../helpers/fakeSearchEngine.js";
import { givePhone } from "../helpers/pushTargets.js";

const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const T = 1_700_000_000;
const authors: string[] = [];
const newAuthor = () => {
  const sk = generateSecretKey();
  authors.push(getPublicKey(sk));
  return sk;
};
const index = () => searchEngine.index("events");

function signed(sk: Uint8Array, kind: number, tags: string[][] = [], content = "", created_at = T): NostrEvent {
  return finalizeEvent({ kind, created_at, tags, content }, sk) as NostrEvent;
}
const article = (sk: Uint8Array, d: string, title: string, created_at = T, extra: string[][] = []) =>
  signed(sk, 30023, [["d", d], ["title", title], ...extra], "body", created_at);

/** The relay stores an event, then sends it to us. */
async function arrive(event: NostrEvent) {
  await insertRelayEvent(event);
  await processEvent(event, own);
}
/** The relay drops what a kind 5 names, then sends the kind 5 to us. */
async function removeByAddress(sk: Uint8Array, address: string, created_at = T + 1000) {
  const [kind, pubkey, ...d] = address.split(":");
  await db.execute(
    sql`DELETE FROM relay.events
        WHERE kind = ${Number(kind)} AND pubkey = ${pubkey} AND d_tag = ${d.join(":")} AND created_at <= ${created_at}`,
  );
  await processEvent(signed(sk, 5, [["a", address], ["k", kind]], "", created_at), own);
}

beforeEach(async () => {
  searchEngine.reset();
  await resetRelayModeration();
  suspensionService.invalidate();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await deleteRelayEventsByPubkey(authors);
  await resetRelayModeration();
});

describe("an article in the search index", () => {
  it("is one document after an edit, and says what the last version says", async () => {
    const sk = newAuthor();
    await arrive(article(sk, "essay", "First title"));
    const edited = article(sk, "essay", "Second title", T + 10);
    await arrive(edited);
    expect(index().docs()).toHaveLength(1);
    expect(index().docs()[0]).toMatchObject({ event_id: edited.id, content: "Second title\nbody" });
  });

  it("keeps the newest version when an older one is delivered after it", async () => {
    const sk = newAuthor();
    const old = article(sk, "essay", "First title");
    const edited = article(sk, "essay", "Second title", T + 10);
    await arrive(edited);
    await processEvent(old, own);
    expect(index().docs().map((d) => d.event_id)).toEqual([edited.id]);
  });

  it("keeps the newest version when the database answers out of turn", async () => {
    const sk = newAuthor();
    const old = article(sk, "essay", "First title");
    const edited = article(sk, "essay", "Second title", T + 10);
    await insertRelayEvent(old);

    // The first read of the table sees the old version, and comes back last.
    const execute = db.execute.bind(db);
    let answer = () => {};
    const held = new Promise<void>((done) => (answer = done));
    const read = new Promise<void>((done) => {
      vi.spyOn(db, "execute").mockImplementationOnce((async (query: Parameters<typeof execute>[0]) => {
        const rows = await execute(query);
        done();
        await held;
        return rows;
      }) as unknown as typeof db.execute);
    });
    const first = syncAddressDocs([searchAddressOf(old)!]);
    await read;
    await insertRelayEvent(edited);
    const second = syncAddressDocs([searchAddressOf(edited)!]);
    await Promise.race([second, new Promise((done) => setTimeout(done, 200))]);
    answer();
    await Promise.all([first, second]);

    expect(index().docs().map((d) => d.event_id)).toEqual([edited.id]);
  });

  it.each([
    ["private", [["visibility", "private"]]],
    ["unlisted", [["visibility", "unlisted"]]],
    ["part of a space", [["h", "some-space"]]],
  ])("goes when its new version is %s", async (_name, tags) => {
    const sk = newAuthor();
    await arrive(article(sk, "essay", "For everybody"));
    expect(index().docs()).toHaveLength(1);
    await arrive(article(sk, "essay", "Not any more", T + 10, tags));
    expect(index().docs()).toEqual([]);
  });

  it("goes when it is deleted by its address, and only then", async () => {
    const sk = newAuthor();
    const gone = article(sk, "essay", "Essay");
    const kept = article(sk, "other", "Other");
    await arrive(gone);
    await arrive(kept);
    // A stranger's kind 5 takes nothing.
    await processEvent(signed(newAuthor(), 5, [["a", searchAddressOf(gone)!]], "", T + 1), own);
    expect(index().docs()).toHaveLength(2);
    await removeByAddress(sk, searchAddressOf(gone)!);
    expect(index().docs().map((d) => d.event_id)).toEqual([kept.id]);
  });

  it("stays when the deletion is older than the version we hold", async () => {
    const sk = newAuthor();
    const current = article(sk, "essay", "Written after the deletion", T + 500);
    await arrive(current);
    await removeByAddress(sk, searchAddressOf(current)!, T + 100);
    expect(index().docs().map((d) => d.event_id)).toEqual([current.id]);
  });

  it("goes when the deletion names its event id", async () => {
    const sk = newAuthor();
    const post = article(sk, "essay", "Essay");
    await arrive(post);
    await db.execute(sql`DELETE FROM relay.events WHERE id = ${post.id}`);
    await processEvent(signed(newAuthor(), 5, [["e", post.id]], "", T + 1), own);
    expect(index().docs()).toHaveLength(1);
    await processEvent(signed(sk, 5, [["e", post.id]], "", T + 1), own);
    expect(index().docs()).toEqual([]);
  });

  it("does not cost a search when a like is taken back", async () => {
    const sk = newAuthor();
    await processEvent(signed(sk, 5, [["e", "9".repeat(64)], ["k", "7"]], "", T), own);
    expect(index().searches).toEqual([]);
  });

  it("stays as it is when the database cannot be read", async () => {
    const sk = newAuthor();
    const post = article(sk, "essay", "Essay");
    await arrive(post);
    vi.spyOn(db, "execute").mockRejectedValue(new Error("connection lost"));
    await expect(syncAddressDocs([searchAddressOf(post)!])).rejects.toThrow("connection lost");
    expect(index().has(addressDocId(searchAddressOf(post)!))).toBe(true);
  });
});

it("a playlist its owner took back leaves the search index", async () => {
  const sk = newAuthor();
  await arrive(signed(sk, 30119, [["d", "mix"], ["title", "Night drive"]]));
  expect(index().docs()).toHaveLength(1);
  await arrive(signed(sk, 30119, [["d", "mix"], ["deleted", "true"]], "", T + 10));
  expect(index().docs()).toEqual([]);
});

it("a lifted suspension brings back what is public, one document for an article", async () => {
  const sk = newAuthor();
  const pubkey = getPublicKey(sk);
  const essay = [0, 1].map((i) => article(sk, "essay", `Version ${i}`, T + i));
  const note = signed(sk, 1, [], "still here");
  const removed = signed(sk, 1, [], "removed by an operator");
  const deleted = article(sk, "draft", "Taken back");
  const expired = signed(sk, 1, [["expiration", String(T + 1)]], "expired");
  // The row of what was deleted is still there: the relay drops it in its own time.
  for (const e of [...essay, note, removed, deleted, expired]) await insertRelayEvent(e);
  await insertRelayEvent(signed(sk, 5, [["a", searchAddressOf(deleted)!]], "", T + 5));
  await db.execute(
    sql`INSERT INTO relay.tombstones (event_id, pubkey, kind, removed_by) VALUES (${removed.id}, ${pubkey}, 1, 'test')`,
  );

  await suspensionService.reindexSearchDocs(pubkey);
  const held = index().docs().map((d) => [d.id, d.event_id]);
  expect(held.sort()).toEqual([[note.id, note.id], [addressDocId(searchAddressOf(essay[1])!), essay[1].id]].sort());
});

it("a lifted suspension brings the music back too", async () => {
  const sk = newAuthor();
  const release = (kind: number, title: string, tags: string[][] = []) =>
    signed(sk, kind, [["d", title], ["title", title], ...tags]);
  for (const e of [release(31683, "Song"), release(33123, "Record"), release(31683, "Secret", [["visibility", "private"]])]) {
    await insertRelayEvent(e);
  }
  await suspensionService.reindexSearchDocs(getPublicKey(sk));
  const held = (name: string) => searchEngine.index(name).docs().map((d) => d.title);
  expect([held("tracks"), held("albums"), held("events")]).toEqual([["Song"], ["Record"], []]);
});

it("pushes still go out when the search engine is away", async () => {
  const [reader, replier] = [newAuthor(), newAuthor()];
  const to = getPublicKey(reader);
  await givePhone(to);
  const post = signed(reader, 1, [], "Anybody here?");
  await insertRelayEvent(post);
  const add = vi.spyOn(index(), "addDocuments").mockRejectedValue(new Error("fetch failed"));
  vi.spyOn(console, "error").mockImplementation(() => {});

  const now = Math.floor(Date.now() / 1000);
  await processEvent(signed(replier, 1, [["e", post.id, "", "root"], ["p", to]], "Me!", now), own);
  expect(add).toHaveBeenCalled();
  const queued = await db.select().from(notificationQueue).where(eq(notificationQueue.pubkey, to));
  expect(queued).toHaveLength(1);
});

describe("post search", () => {
  /** What an index written by an older version holds: keyed by event id. */
  const oldDoc = (e: NostrEvent) => ({
    id: e.id, kind: e.kind, pubkey: e.pubkey, content: e.content, created_at: e.created_at, tags: e.tags,
  });

  it("answers with the current version, once, even from an index full of old documents", async () => {
    const sk = newAuthor();
    const versions = [0, 1, 2].map((i) => article(sk, "essay", `Harbour ${i}`, T + i));
    await eventsIndex().addDocuments(versions.map(oldDoc) as never[]);
    for (const v of versions) await arrive(v);
    expect(index().docs()).toHaveLength(4);
    const found = await searchService.search("harbour", {});
    expect(found.map((e) => e.id)).toEqual([versions[2].id]);
    expect(found[0]).toEqual({
      id: versions[2].id, pubkey: versions[2].pubkey, created_at: T + 2, kind: 30023,
      tags: versions[2].tags, content: "body", sig: versions[2].sig,
    });
  });

  it("leaves out what is deleted, expired, private, in a space or by a suspended account", async () => {
    const sk = newAuthor();
    const suspended = newAuthor();
    const post = (key: Uint8Array, tags: string[][], text: string) => signed(key, 1, tags, `lantern ${text}`);
    const kept = post(sk, [], "kept");
    const hidden = [
      post(sk, [["expiration", String(T + 1)]], "expired"),
      post(sk, [["visibility", "private"]], "private"),
      post(sk, [["h", "space"]], "space"),
      post(suspended, [], "suspended"),
    ];
    const neverStored = post(sk, [], "deleted, but its document stayed");
    for (const e of [kept, ...hidden]) await insertRelayEvent(e);
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${getPublicKey(suspended)}, 'test')`);
    await eventsIndex().addDocuments([kept, ...hidden, neverStored].map(oldDoc) as never[]);
    expect((await searchService.search("lantern", { limit: 20 })).map((e) => e.id)).toEqual([kept.id]);
  });

  it("keeps the engine's order and the limit", async () => {
    const sk = newAuthor();
    const posts = Array.from({ length: 6 }, (_, i) => signed(sk, 1, [], `compass ${i}`, T + i));
    for (const e of posts) await insertRelayEvent(e);
    const ranked = [posts[3], posts[0], posts[5], posts[1], posts[4], posts[2]];
    // A document that stands for nothing does not cost the reader a result.
    const neverStored = signed(sk, 1, [], "compass, gone");
    await eventsIndex().addDocuments([neverStored, ...ranked].map(oldDoc) as never[]);
    const found = await searchService.search("compass", { limit: 4 });
    expect(found.map((e) => e.id)).toEqual(ranked.slice(0, 4).map((e) => e.id));
  });

  describe("behind many documents that stand for nothing any more", () => {
    const gone = (sk: Uint8Array, n: number) =>
      Array.from({ length: n }, (_, i) => signed(sk, 1, [["expiration", String(T + 1)]], `beacon ${i}`, T - i));

    it("finds what is public, in the engine's order", async () => {
      const sk = newAuthor();
      const live = Array.from({ length: 3 }, (_, i) => signed(sk, 1, [], `beacon ${i}`, T + i));
      const old = gone(sk, 300);
      for (const e of [...live, old[0], old[299]]) await insertRelayEvent(e);
      const ranked = [live[2], ...old.slice(0, 150), live[0], ...old.slice(150), live[1]];
      await eventsIndex().addDocuments(ranked.map(oldDoc) as never[]);
      const found = await searchService.search("beacon", { limit: 20 });
      expect(found.map((e) => e.id)).toEqual([live[2].id, live[0].id, live[1].id]);
    });

    it("answers once for an event that is on two pages", async () => {
      const sk = newAuthor();
      const live = article(sk, "essay", "beacon");
      await insertRelayEvent(live);
      const both = [oldDoc(live), ...gone(sk, 60).map(oldDoc), { ...oldDoc(live), id: "its-address", event_id: live.id }];
      await eventsIndex().addDocuments(both as never[]);
      expect((await searchService.search("beacon", { limit: 5 })).map((e) => e.id)).toEqual([live.id]);
    });

    it("asks for no more pages than it needs, and stops at a limit", async () => {
      const sk = newAuthor();
      await eventsIndex().addDocuments(gone(sk, 900).map(oldDoc) as never[]);
      expect(await searchService.search("beacon", { limit: 20 })).toEqual([]);
      const pages = index().searches.map(({ opts }) => [opts.offset, opts.limit]);
      expect(pages).toEqual([[0, 40], [40, 200], [240, 200], [440, 60]]);

      index().searches = [];
      const live = Array.from({ length: 5 }, (_, i) => signed(sk, 1, [], `lighthouse ${i}`, T + i));
      for (const e of live) await insertRelayEvent(e);
      await eventsIndex().addDocuments(live.map(oldDoc) as never[]);
      expect(await searchService.search("lighthouse", { limit: 2 })).toHaveLength(2);
      expect(await searchService.search("lighthouse", { limit: 20 })).toHaveLength(5);
      expect(index().searches).toHaveLength(2);
    });
  });

  it("asks only for the kinds it was given", async () => {
    const sk = newAuthor();
    await arrive(signed(sk, 1, [], "meridian"));
    const video = signed(sk, 22, [["title", "meridian"]]);
    await arrive(video);
    expect((await searchService.search("meridian", { kinds: [20, 21, 22] })).map((e) => e.id)).toEqual([video.id]);
    expect(await searchService.search("meridian", {})).toHaveLength(2);
  });
});
