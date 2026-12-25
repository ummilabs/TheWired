/**
 * A kind 5 must also take the deleted event's id out of the stores that list
 * events by id: pinned messages, the trending snapshots and every cached
 * personalized feed.
 *
 * Only the target's author gets that. For an `e` tag the proof is the relay's
 * row while the relay still has it, else the public search doc (the relay
 * drops the row before it broadcasts the kind 5), else the relay's own record
 * of the deletion; for an `a` tag it is the address itself. A target whose author cannot be shown stays listed.
 *
 * Meilisearch is an in-memory fake. Postgres (app.* and relay.events) and
 * ioredis-mock as usual.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { eq, sql } from "drizzle-orm";

const meili = vi.hoisted(() => {
  type Doc = Record<string, unknown>;
  const indexes = new Map<string, Map<string, Doc>>();
  const docs = (name: string) => {
    if (!indexes.has(name)) indexes.set(name, new Map());
    return indexes.get(name)!;
  };
  // `field = "text"` and `field = 123` clauses, joined by AND.
  const matches = (doc: Doc, filter?: string) =>
    !filter ||
    filter.split(" AND ").every((clause) => {
      const m = clause.match(/^(\w+) = (?:"(.*)"|(\d+))$/);
      if (!m) throw new Error(`fake meilisearch: unsupported filter clause ${clause}`);
      return m[2] !== undefined ? doc[m[1]] === m[2] : doc[m[1]] === Number(m[3]);
    });
  // Writes apply at once. Like the client's EnqueuedTaskPromise, the result
  // also carries waitTask.
  const applied = (write: () => void) => {
    write();
    return Object.assign(Promise.resolve({ taskUid: 1 }), {
      waitTask: async () => ({ status: "succeeded" }),
    });
  };
  const index = (name: string) => ({
    addDocuments: (batch: Doc[]) => applied(() => batch.forEach((d) => docs(name).set(d.id as string, d))),
    deleteDocument: (id: string) => applied(() => docs(name).delete(id)),
    deleteDocuments: (ids: string[]) => applied(() => ids.forEach((id) => docs(name).delete(id))),
    getDocument: async (id: string) => {
      const d = docs(name).get(id);
      if (!d) throw Object.assign(new Error("document_not_found"), { code: "document_not_found" });
      return d;
    },
    search: async (_q: string, opts: { filter?: string; limit?: number } = {}) => {
      const hits = [...docs(name).values()].filter((d) => matches(d, opts.filter)).slice(0, opts.limit ?? 20);
      return { hits, estimatedTotalHits: hits.length };
    },
  });
  return { indexes, docs, client: { index } };
});
vi.mock("../../src/lib/meilisearch.js", () => ({ getMeilisearchClient: () => meili.client }));

import { processEvent, type IngestContext, type NostrEvent } from "../../src/workers/ingestHandlers.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { pinnedMessages } from "../../src/db/schema/content.js";
import { trendingSnapshots } from "../../src/db/schema/feeds.js";
import { contentService } from "../../src/services/contentService.js";
import { feedService } from "../../src/services/feedService.js";
import { getRedis } from "../../src/lib/redis.js";
import { nanoid } from "../../src/lib/id.js";
import { deleteRelayEventsByPubkey, insertRelayEvent } from "../helpers/relayEvents.js";

const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const redis = getRedis();

const SPACE = "deletion-references";
const PINNER = "f".repeat(64);
const VIEWERS = ["a".repeat(64), "b".repeat(64)];
/** Stays in every cached feed, so a read never falls through to a rebuild. */
const ANCHOR = "0".repeat(64);
const T = 1_800_000_000;

/** What `listedIn` reports for an id that `listEverywhere` listed. */
const LISTED = { pins: 1, trending: 2, feeds: VIEWERS.length };
const CLEARED = { pins: 0, trending: 0, feeds: 0 };

/** Authors with relay.events rows to remove (that table is not truncated). */
const relayAuthors: string[] = [];
const recorded: string[] = [];

function signed(
  sk: Uint8Array,
  over: { kind: number; tags?: string[][]; content?: string; created_at?: number },
): NostrEvent {
  return finalizeEvent(
    {
      kind: over.kind,
      created_at: over.created_at ?? Math.floor(Date.now() / 1000),
      tags: over.tags ?? [],
      content: over.content ?? "",
    },
    sk,
  ) as NostrEvent;
}

/** Pin each id, put it in two trending periods and in every viewer's cached feed. */
async function listEverywhere(...ids: string[]) {
  await db
    .insert(spaces)
    .values({ id: SPACE, hostRelay: `${config.publicRelayUrl}/`, name: "Deletion references", createdAt: T })
    .onConflictDoNothing();
  for (const viewer of VIEWERS) await redis.zadd(`personalized:${viewer}:feed`, 1, ANCHOR);
  for (const id of ids) {
    await contentService.pinMessage(SPACE, "general", id, PINNER);
    await db.insert(trendingSnapshots).values(
      ["24h", "7d"].map((period) => ({ id: nanoid(16), period, kind: 1, eventId: id, score: 100 })),
    );
    for (const viewer of VIEWERS) await redis.zadd(`personalized:${viewer}:feed`, 100, id);
  }
}

/** Where an id is still listed, read the way the app reads it. */
async function listedIn(id: string) {
  const pins = await db.select().from(pinnedMessages).where(eq(pinnedMessages.eventId, id));
  const trending = await db.select().from(trendingSnapshots).where(eq(trendingSnapshots.eventId, id));
  let feeds = 0;
  for (const viewer of VIEWERS) {
    const page = await feedService.getPersonalized(viewer, { page: 1, pageSize: 100 });
    if (page.some((item) => item.eventId === id)) feeds += 1;
  }
  return { pins: pins.length, trending: trending.length, feeds };
}

beforeEach(async () => {
  meili.indexes.clear();
  await redis.flushall();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await deleteRelayEventsByPubkey(relayAuthors);
  for (const id of recorded) await db.execute(sql`DELETE FROM relay.deleted_events WHERE event_id = ${id}`);
});

describe("kind 5 with an e tag → pins, trending, personalized feeds", () => {
  it("clears the author's note everywhere it is listed, and only that note", async () => {
    const author = generateSecretKey();
    const note = signed(author, { kind: 1, content: "posted, listed, then deleted" });
    const kept = signed(generateSecretKey(), { kind: 1, content: "someone else's note, stays" });
    await processEvent(note, own);
    await processEvent(kept, own);
    await listEverywhere(note.id, kept.id);
    // A sorted set that holds the id but is nobody's cached feed.
    await redis.zadd("not-a-feed", 1, note.id);
    expect(await listedIn(note.id)).toEqual(LISTED);

    // A stranger naming the note changes nothing.
    await processEvent(signed(generateSecretKey(), { kind: 5, tags: [["e", note.id]] }), own);
    expect(await listedIn(note.id)).toEqual(LISTED);

    // No relay.events row was ever written here: the state after the relay
    // deleted the note and then broadcast the kind 5.
    await processEvent(signed(author, { kind: 5, tags: [["e", note.id]] }), own);
    expect(await listedIn(note.id)).toEqual(CLEARED);
    expect(await listedIn(kept.id)).toEqual(LISTED);
    expect(await redis.zscore(`personalized:${VIEWERS[0]}:feed`, ANCHOR)).not.toBeNull();
    expect(await redis.zscore("not-a-feed", note.id)).not.toBeNull();
  });

  it("reaches every cached feed, however many SCAN steps the keyspace takes", async () => {
    const author = generateSecretKey();
    const note = signed(author, { kind: 1, content: "in a great many feeds" });
    await processEvent(note, own);
    // More keys than one SCAN step looks at, feeds and other keys interleaved.
    const viewers = Array.from({ length: 1200 }, (_, i) => i.toString(16).padStart(64, "0"));
    const seed = redis.pipeline();
    for (const viewer of viewers) {
      seed.zadd(`personalized:${viewer}:feed`, 1, ANCHOR, 100, note.id);
      seed.set(`unrelated:${viewer}`, "1");
    }
    await seed.exec();

    await processEvent(signed(author, { kind: 5, tags: [["e", note.id]] }), own);

    const check = redis.pipeline();
    for (const viewer of viewers) check.zscore(`personalized:${viewer}:feed`, note.id);
    const stillListed = ((await check.exec()) ?? []).filter(([, score]) => score !== null);
    expect(stillListed).toHaveLength(0);
    expect(await redis.zcard(`personalized:${viewers[viewers.length - 1]}:feed`)).toBe(1);
  });

  it("deletions that arrive during a pass share the next one", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(64, "d"));
    for (const id of ids) await redis.zadd(`personalized:${VIEWERS[0]}:feed`, 1, id);
    await redis.zadd(`personalized:${VIEWERS[0]}:feed`, 1, ANCHOR);
    const scan = vi.spyOn(redis, "scan");
    await Promise.all(ids.map((id) => feedService.removeFromPersonalizedFeeds([id])));
    const passes = scan.mock.calls.filter(([cursor]) => String(cursor) === "0").length;
    expect(passes).toBeLessThanOrEqual(2);
    expect(await redis.zrange(`personalized:${VIEWERS[0]}:feed`, 0, -1)).toEqual([ANCHOR]);
  });

  it("a pass that fails does not block the next one", async () => {
    await redis.zadd(`personalized:${VIEWERS[0]}:feed`, 1, ANCHOR, 2, "gone");
    vi.spyOn(redis, "scan").mockRejectedValueOnce(new Error("redis away"));
    await expect(feedService.removeFromPersonalizedFeeds(["gone"])).rejects.toThrow("redis away");
    await feedService.removeFromPersonalizedFeeds(["gone"]);
    expect(await redis.zrange(`personalized:${VIEWERS[0]}:feed`, 0, -1)).toEqual([ANCHOR]);
  });

  /** What the relay leaves behind when it accepts a kind 5 for an id it does
   *  not hold from anyone else (handle_deletion): the row gone, a record kept. */
  const relayDeleted = async (id: string, sender: string) => {
    await db.execute(sql`DELETE FROM relay.events WHERE id = ${id}`);
    await db.execute(
      sql`INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by) VALUES (${id}, ${sender}, ${sender}) ON CONFLICT DO NOTHING`,
    );
    recorded.push(id);
  };

  it("clears a space message, which only the relay's deletion record still knows", async () => {
    const author = generateSecretKey();
    // h-tagged, so it never enters the public search index.
    const message = signed(author, { kind: 9, tags: [["h", SPACE]], content: "pinned, then deleted" });
    await insertRelayEvent(message);
    relayAuthors.push(message.pubkey);
    await listEverywhere(message.id);
    expect(meili.docs("events").has(message.id)).toBe(false);

    // The relay holds it as somebody else's: it records nothing for a stranger.
    await processEvent(signed(generateSecretKey(), { kind: 5, tags: [["e", message.id]] }), own);
    expect(await listedIn(message.id)).toEqual(LISTED);

    await relayDeleted(message.id, message.pubkey);
    await processEvent(signed(author, { kind: 5, tags: [["e", message.id]] }), own);
    expect(await listedIn(message.id)).toEqual(CLEARED);
  });

  it("keeps the pin of a message on another relay, whose deletion our relay's record cannot prove", async () => {
    const message = signed(generateSecretKey(), { kind: 9, tags: [["h", SPACE]], content: "never on our relay" });
    await listEverywhere(message.id);
    await db.update(spaces).set({ hostRelay: "wss://their.relay" }).where(eq(spaces.id, SPACE));
    const stranger = generateSecretKey();
    await relayDeleted(message.id, getPublicKey(stranger));
    await processEvent(signed(stranger, { kind: 5, tags: [["e", message.id]] }), own);
    expect((await listedIn(message.id)).pins).toBe(1);
  });

  it("does not take the record over a search doc that names another author", async () => {
    const note = signed(generateSecretKey(), { kind: 1, content: "indexed" });
    await processEvent(note, own);
    await listEverywhere(note.id);
    const stranger = generateSecretKey();
    await relayDeleted(note.id, getPublicKey(stranger));
    await processEvent(signed(stranger, { kind: 5, tags: [["e", note.id]] }), own);
    expect(await listedIn(note.id)).toEqual(LISTED);
  });

  it("clears nothing for a target whose author it cannot show", async () => {
    const sender = generateSecretKey();
    const mine = signed(sender, { kind: 1, content: "indexed, so provably the sender's" });
    await processEvent(mine, own);
    // Neither in relay.events nor in the search index: only the sender's word
    // says whose event this is.
    const unproven = getPublicKey(generateSecretKey());
    await listEverywhere(mine.id, unproven);

    await processEvent(signed(sender, { kind: 5, tags: [["e", unproven], ["e", mine.id]] }), own);
    expect(await listedIn(unproven)).toEqual(LISTED);
    expect(await listedIn(mine.id)).toEqual(CLEARED);
  });

  it("still proves the author from the search doc when relay.events cannot be read", async () => {
    const author = generateSecretKey();
    const note = signed(author, { kind: 1, content: "deleted while the relay schema is away" });
    await processEvent(note, own);
    await listEverywhere(note.id);

    // Fail only the handler's lookup of the target in relay.events.
    const execute = db.execute.bind(db);
    let refused = 0;
    vi.spyOn(db, "execute").mockImplementation(((query: Parameters<typeof execute>[0]) => {
      const chunks = (query as { queryChunks?: unknown[] }).queryChunks ?? [];
      const text = chunks.map((chunk) => ((chunk as { value?: string[] })?.value ?? []).join("")).join("?");
      if (text.includes("SELECT pubkey FROM relay.events WHERE id =")) {
        refused += 1;
        return Promise.reject(new Error('relation "relay.events" does not exist'));
      }
      return execute(query);
    }) as unknown as typeof db.execute);

    await processEvent(signed(generateSecretKey(), { kind: 5, tags: [["e", note.id]] }), own);
    expect(await listedIn(note.id)).toEqual(LISTED);

    await processEvent(signed(author, { kind: 5, tags: [["e", note.id]] }), own);
    expect(await listedIn(note.id)).toEqual(CLEARED);
    // One lookup per kind 5, and each failed: the spy really stood in for it.
    expect(refused).toBe(2);
  });
});

describe("kind 5 with an a tag → pins, trending, personalized feeds", () => {
  it("clears an article deleted by its address, up to the deletion's time", async () => {
    const author = generateSecretKey();
    const address = `30023:${getPublicKey(author)}:essay`;
    const article = (sk: Uint8Array, d: string, created_at: number) =>
      signed(sk, { kind: 30023, created_at, tags: [["d", d], ["title", d]], content: "body" });
    const deleted = article(author, "essay", T);
    const newer = article(author, "essay", T + 100);
    const otherSlug = article(author, "another", T);
    const otherAuthor = article(generateSecretKey(), "essay", T);
    for (const e of [deleted, newer, otherSlug, otherAuthor]) await processEvent(e, own);
    await listEverywhere(deleted.id, newer.id, otherSlug.id, otherAuthor.id);

    // An address is only its own author's to delete.
    await processEvent(signed(generateSecretKey(), { kind: 5, created_at: T + 50, tags: [["a", address]] }), own);
    expect(await listedIn(deleted.id)).toEqual(LISTED);

    await processEvent(signed(author, { kind: 5, created_at: T + 50, tags: [["a", address]] }), own);
    expect(await listedIn(deleted.id)).toEqual(CLEARED);
    for (const e of [newer, otherSlug, otherAuthor]) expect(await listedIn(e.id)).toEqual(LISTED);
  });

  it("looks up many addresses of one kind with one search", async () => {
    const author = generateSecretKey();
    const pubkey = getPublicKey(author);
    const essays = Array.from({ length: 5 }, (_, i) =>
      signed(author, { kind: 30023, created_at: T, tags: [["d", `essay-${i}`]], content: "body" }),
    );
    for (const e of essays) await processEvent(e, own);
    await listEverywhere(...essays.map((e) => e.id));
    const index = vi.spyOn(meili.client, "index");

    await processEvent(
      signed(author, { kind: 5, created_at: T + 50, tags: essays.map((_, i) => ["a", `30023:${pubkey}:essay-${i}`]) }),
      own,
    );
    for (const e of essays) expect(await listedIn(e.id)).toEqual(CLEARED);
    expect(index).toHaveBeenCalledTimes(1);
  });

  it("clears a track deleted by its address", async () => {
    const author = generateSecretKey();
    const track = (d: string) =>
      signed(author, { kind: 31683, created_at: T, tags: [["d", d], ["title", d], ["genre", "house"]] });
    const deleted = track("first");
    const kept = track("second");
    await processEvent(deleted, own);
    await processEvent(kept, own);
    await listEverywhere(deleted.id, kept.id);

    await processEvent(
      signed(author, { kind: 5, created_at: T + 50, tags: [["a", `31683:${getPublicKey(author)}:first`]] }),
      own,
    );
    expect(await listedIn(deleted.id)).toEqual(CLEARED);
    expect(await listedIn(kept.id)).toEqual(LISTED);
  });
});
