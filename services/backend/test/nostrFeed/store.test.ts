import { beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { FEED } from "../../src/lib/nostrFeed/params.js";
import { buildLists } from "../../src/services/nostrFeed/build.js";
import { loadPeople, peopleAge, refreshPeople, type Ask } from "../../src/services/nostrFeed/people.js";
import { isBadData, isFull, prune, readCursor, recordLookups, saveCursor, wantedPosts } from "../../src/services/nostrFeed/store.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { resetRelayModeration } from "../helpers/relayEvents.js";
import { actRow, countOf, postRow, rowsOf, save, trust, trustAs } from "./db.js";
import { note, NOW, signed, somebody } from "./people.js";

const ann = somebody("ann");
const bob = somebody("bob");
const fans = Array.from({ length: 6 }, (_, i) => somebody(`fan ${i}`).pubkey);

describe("saveBatch", () => {
  const post = note(ann, "the first one");

  it("can run twice and changes nothing the second time", async () => {
    const batch = {
      posts: [postRow(post), postRow(post)],
      acts: [actRow(post.id, bob.pubkey), actRow(post.id, bob.pubkey), actRow(post.id, bob.pubkey, "zap")],
    };
    await save(batch);
    await save(batch);
    expect(await countOf("posts")).toBe(1);
    expect(await countOf("acts")).toBe(2);
  });

  it("deletes for the author and for nobody else, and keeps it deleted", async () => {
    await save({ posts: [postRow(post)] });
    await save({ deleted: [{ event_id: post.id, pubkey: bob.pubkey }] });
    expect(await countOf("posts")).toBe(1);
    await save({ deleted: [{ event_id: post.id, pubkey: ann.pubkey }] });
    expect(await countOf("posts")).toBe(0);
    await save({ posts: [postRow(post)] });
    expect(await countOf("posts")).toBe(0);
  });

  it("handles a note and its deletion in one batch", async () => {
    await save({ posts: [postRow(post)], deleted: [{ event_id: post.id, pubkey: ann.pubkey }] });
    expect(await countOf("posts")).toBe(0);
  });

  it("takes a like back", async () => {
    const act = actRow(post.id, bob.pubkey);
    await save({ acts: [act] });
    await save({ deleted: [{ event_id: act.event_id, pubkey: bob.pubkey }] });
    await save({ acts: [act] });
    expect(await countOf("acts")).toBe(0);
  });

  it("forgets somebody who asked to vanish, up to that moment", async () => {
    const later = note(ann, "back again", [], NOW - 10);
    await save({ posts: [postRow(post)], acts: [actRow(post.id, ann.pubkey, "reaction", { created_at: NOW - 100 })] });
    await save({ vanished: [{ pubkey: ann.pubkey, until: NOW - 50 }] });
    await save({ posts: [postRow(post), postRow(later)] });
    expect(await rowsOf("SELECT id FROM app.nostr_feed_posts")).toEqual([{ id: later.id }]);
    expect(await countOf("acts")).toBe(0);
  });

  it("carries out every deletion, and remembers only so many", async () => {
    const other = note(bob, "not yours");
    await save({ posts: [postRow(post), postRow(other)] });
    await save({ deleted: [
      { event_id: post.id, pubkey: ann.pubkey, forget: true }, { event_id: other.id, pubkey: ann.pubkey, forget: true },
    ] });
    expect(await rowsOf("SELECT id FROM app.nostr_feed_posts")).toEqual([{ id: other.id }]);
    expect(await countOf("deleted")).toBe(0);
  });

  it("forgets whom somebody followed who asked to vanish", async () => {
    await db.execute(sql`INSERT INTO app.nostr_feed_follows (pubkey, created_at, follows) VALUES (${ann.pubkey}, ${NOW - 100}, '')`);
    await save({ vanished: [{ pubkey: ann.pubkey, until: NOW - 50 }] });
    expect(await countOf("follows")).toBe(0);
  });

  it("writes nothing at all when one row is impossible, and says whose fault it is", async () => {
    const broken = save({ posts: [postRow(post), postRow(note(bob, "x"), { content: "nul \0" })] });
    const err = await broken.then(() => null, (e: unknown) => e);
    expect(isBadData(err)).toBe(true);
    expect(await countOf("posts")).toBe(0);
    expect(isBadData(new Error("connect ECONNREFUSED"))).toBe(false);
    expect(isBadData(Object.assign(new Error("x"), { cause: { code: "57P01" } }))).toBe(false);
  });

  it("stores quotes, signs and SQL as text", async () => {
    const content = `'; DROP TABLE app.nostr_feed_posts; -- "\\u0000" \\ \${x} 🦇`;
    await save({ posts: [postRow(note(ann, content, [["t", `"]}'`]]))] });
    expect((await rowsOf<{ content: string; tags: string[][] }>("SELECT content, tags FROM app.nostr_feed_posts"))[0])
      .toEqual({ content, tags: [["t", `"]}'`]] });
  });
});

describe("cursors, lookups and cleaning", () => {
  it("moves a cursor only forward", async () => {
    expect(await readCursor("wss://a")).toBeNull();
    await saveCursor("wss://a", 200);
    await saveCursor("wss://a", 100);
    expect(await readCursor("wss://a")).toBe(200);
  });

  it("asks for notes several people did something with, and not for ever", async () => {
    const [x, y, z] = ["x", "y", "z"].map((c) => note(ann, c).id);
    await save({ acts: [actRow(x, fans[0]), actRow(x, fans[1]), actRow(y, fans[0]), actRow(z, fans[0], "report"), actRow(z, fans[1], "report")] });
    expect(await wantedPosts(2, 10)).toEqual([x]);
    await recordLookups([x], new Set());
    expect(await wantedPosts(2, 10)).toEqual([]);
    await db.execute(sql`UPDATE app.nostr_feed_lookups SET tried_at = NOW() - INTERVAL '1 hour'`);
    expect(await wantedPosts(2, 10)).toEqual([x]);
    await recordLookups([x], new Set());
    await recordLookups([x], new Set());
    await db.execute(sql`UPDATE app.nostr_feed_lookups SET tried_at = NOW() - INTERVAL '1 hour'`);
    expect(await wantedPosts(2, 10)).toEqual([]);
  });

  it("never asks again for what it turned down", async () => {
    const x = note(ann, "x").id;
    await save({ acts: [actRow(x, fans[0]), actRow(x, fans[1])] });
    await recordLookups([x], new Set([x]));
    await db.execute(sql`UPDATE app.nostr_feed_lookups SET tried_at = NOW() - INTERVAL '1 hour'`);
    expect(await wantedPosts(2, 10)).toEqual([]);
  });

  it("cleans out what is old or expired and leaves the rest", async () => {
    const old = note(ann, "old", [], NOW - FEED.keepSec - 10);
    const gone = note(ann, "gone");
    const fine = note(ann, "fine");
    await save({
      posts: [postRow(old), postRow(gone, { expires_at: NOW - 1 }), postRow(fine, { expires_at: NOW + 500 })],
      acts: [actRow(old.id, fans[0], "reaction", { created_at: NOW - FEED.keepSec - 5 }), actRow(fine.id, fans[0])],
    });
    expect(await prune(NOW)).toBe(3);
    expect(await rowsOf("SELECT id FROM app.nostr_feed_posts")).toEqual([{ id: fine.id }]);
    expect(await countOf("acts")).toBe(1);
  });

  it("forgets whom somebody followed when nobody has asked for a month, and who counted only when it is off", async () => {
    await db.execute(sql`INSERT INTO app.nostr_feed_follows (pubkey, created_at, follows, checked_at)
      VALUES ('old', 1, '', NOW() - INTERVAL '31 days'), ('new', 1, '', NOW())`);
    await db.execute(sql`INSERT INTO app.nostr_feed_people (pubkey, weight, followers, ranked_at) VALUES ('old', 1, 9, NOW() - INTERVAL '31 days')`);
    await prune(NOW);
    expect(await rowsOf("SELECT pubkey FROM app.nostr_feed_follows")).toEqual([{ pubkey: "new" }]);
    expect(await countOf("people")).toBe(1);
    await prune(NOW, { off: true });
    expect(await countOf("people")).toBe(0);
  });

  it("is full when its rows are, and not because its files were big once", async () => {
    await save({ posts: Array.from({ length: 300 }, (_, i) => postRow(note(ann, `${i} ${"long ".repeat(300)}`))), acts: [actRow("a".repeat(64), fans[0])] });
    const max = 200_000;
    expect(await isFull(false, 1e12)).toBe(false);
    expect(await isFull(false, max)).toBe(true);
    await db.execute(sql`DELETE FROM app.nostr_feed_posts`);
    // The files are as big as before.
    expect((await rowsOf<{ n: number }>("SELECT pg_total_relation_size('app.nostr_feed_posts')::float8 AS n"))[0].n).toBeGreaterThan(max);
    expect(await isFull(true, max)).toBe(false);
  });

  it("goes on only when there is some room again, not at the very edge", async () => {
    await save({ acts: Array.from({ length: 190 }, (_, i) => actRow(i.toString(16).padStart(64, "0"), fans[0])) });
    // 95,000 bytes as they are counted.
    expect(await isFull(false, 100_000)).toBe(false);
    expect(await isFull(true, 100_000)).toBe(true);
  });
});

describe("buildLists", () => {
  beforeEach(async () => {
    await resetRelayModeration();
    suspensionService.invalidate();
    await trust(ann.pubkey, ...fans);
  });
  const list = async (name: string) =>
    (await rowsOf<{ post_ids: string[] }>(`SELECT post_ids FROM app.nostr_feed_lists WHERE name = '${name}' ORDER BY built_at DESC LIMIT 1`))[0]?.post_ids;

  it("orders by the people who count, and by nobody else", async () => {
    const good = note(ann, "liked by three people");
    const farmed = note(ann, "liked by a thousand keys");
    const bots = Array.from({ length: 1000 }, (_, i) => i.toString(16).padStart(4, "0").padStart(64, "b"));
    await save({
      posts: [postRow(good), postRow(farmed)],
      acts: [...fans.slice(0, 3).map((f) => actRow(good.id, f)), ...bots.map((b) => actRow(farmed.id, b)), actRow(farmed.id, fans[0])],
    });
    await buildLists(NOW);
    expect(await list("algorithm")).toEqual([good.id, farmed.id]);
  });

  it("does not count what authors do with their own notes", async () => {
    const own = note(ann, "i like this");
    await save({ posts: [postRow(own)], acts: [actRow(own.id, ann.pubkey), actRow(own.id, ann.pubkey, "zap")] });
    await buildLists(NOW);
    expect(await list("algorithm")).toBeUndefined();
  });

  it("leaves out suspended, removed and expired notes", async () => {
    const posts = ["fine", "removed", "expired"].map((c) => note(ann, c));
    const banned = note(bob, "banned");
    await trust(bob.pubkey);
    await save({
      posts: [postRow(posts[0]), postRow(posts[1]), postRow(posts[2], { expires_at: NOW - 1 }), postRow(banned)],
      acts: [...posts, banned].flatMap((p) => fans.slice(0, 3).map((f) => actRow(p.id, f))),
    });
    await db.execute(sql`INSERT INTO relay.tombstones (event_id, pubkey, kind, removed_by) VALUES (${posts[1].id}, ${ann.pubkey}, 1, 'x')`);
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${bob.pubkey}, 'x')`);
    suspensionService.invalidate();
    await buildLists(NOW);
    expect(await list("algorithm")).toEqual([posts[0].id]);
  });

  it("keeps the copy it saw first, whatever date the others claim", async () => {
    const words = "this is a good long sentence that somebody wrote and others took";
    const original = note(ann, words, [], NOW - 3000);
    const copies = fans.slice(0, 3).map((f, i) => note(somebody(`fan ${i}`), words, [], NOW - 9000 - i));
    await save({ posts: [postRow(original)] });
    await db.execute(sql`UPDATE app.nostr_feed_posts SET stored_at = NOW() - INTERVAL '1 hour'`);
    await save({ posts: copies.map((c) => postRow(c)), acts: [original, ...copies].flatMap((p) => fans.slice(3).map((f) => actRow(p.id, f))) });
    const result = await buildLists(NOW);
    expect(await list("algorithm")).toEqual([original.id]);
    expect(result.hidden["repeated text"]).toBe(3);
  });

  it("keeps the original after a break, when the newest is read first", async () => {
    const words = "this is a good long sentence that somebody wrote and others took";
    const original = note(ann, words, [], NOW - 9000);
    const copies = [0, 1, 2].map((i) => note(somebody(`fan ${i}`), words, [], NOW - 3000 + i));
    await save({ posts: copies.map((c) => postRow(c, { late: NOW - 10_000 })) });
    await save({ posts: [postRow(original, { late: NOW - 10_000 })], acts: [original, ...copies].flatMap((p) => fans.slice(3).map((f) => actRow(p.id, f))) });
    await buildLists(NOW);
    expect(await list("algorithm")).toEqual([original.id]);
  });

  it("does not let a copy read after a break claim a place before what came in live", async () => {
    const words = "this is a good long sentence that somebody wrote and others took";
    const original = note(ann, words, [], NOW - 9000);
    await save({ posts: [postRow(original)] });
    await db.execute(sql`UPDATE app.nostr_feed_posts SET stored_at = to_timestamp(created_at)`);
    // The break began long after it, and the copies say they are older.
    const copies = [0, 1, 2].map((i) => note(somebody(`fan ${i}`), words, [], NOW - 50_000 + i));
    await save({
      posts: copies.map((c) => postRow(c, { late: NOW - 3000 })),
      acts: [original, ...copies].flatMap((p) => fans.slice(3).map((f) => actRow(p.id, f))),
    });
    await buildLists(NOW);
    expect(await list("algorithm")).toEqual([original.id]);
  });

  it("is not led by a few keys that do everything at once", async () => {
    // Five that five bought accounts vouch for, against what real people do.
    const keys = Array.from({ length: 5 }, (_, i) => somebody(`bought ${i}`).pubkey);
    await trustAs(1 / 9, ...keys);
    const pushed = note(bob, "buy my thing");
    const real = note(ann, "five people liked this");
    await save({
      posts: [postRow(pushed), postRow(real)],
      acts: [
        ...keys.flatMap((k) => (["reaction", "repost", "comment", "zap"] as const).map((act) => actRow(pushed.id, k, act))),
        ...fans.slice(0, 5).map((f) => actRow(real.id, f)),
      ],
    });
    await buildLists(NOW);
    expect(await list("algorithm")).toEqual([real.id, pushed.id]);
  });

  it("gives hundreds of keys that hardly anybody knows no place above a few people", async () => {
    const keys = Array.from({ length: 300 }, (_, i) => somebody(`key ${i}`).pubkey);
    await trustAs(1 / 9, ...keys);
    const pushed = note(bob, "buy my thing");
    const real = note(ann, "four people liked this");
    await save({
      posts: [postRow(pushed), postRow(real)],
      acts: [...keys.map((k) => actRow(pushed.id, k)), ...fans.slice(0, 4).map((f) => actRow(real.id, f))],
    });
    await buildLists(NOW);
    expect(await list("algorithm")).toEqual([real.id, pushed.id]);
  });

  it("lets such keys add little to what well known people did, whatever they do", async () => {
    const acts = ["comment", "repost", "reaction"] as const;
    const keys = Array.from({ length: 300 }, (_, i) => somebody(`key ${i}`).pubkey);
    const people = Array.from({ length: 15 }, (_, i) => i.toString(16).padStart(64, "9"));
    await trustAs(1 / 9, ...keys);
    const authors = ["one", "two", "three", "four"].map((name) => somebody(name));
    await trust(...people, ...authors.map((a) => a.pubkey));
    const [unknown, liked, real, answered] = ["nobody does anything", "six like it", "six do something", "fifteen do something"].map((text, i) => note(authors[i], text));
    await save({
      posts: [unknown, liked, real, answered].map((n) => postRow(n)),
      acts: [
        // A hundred keys for each thing that can be done: nobody counts twice.
        ...[unknown, liked].flatMap((n) => keys.map((k, i) => actRow(n.id, k, acts[i % 3]))),
        ...people.slice(0, 6).map((p) => actRow(liked.id, p)),
        ...fans.map((f, i) => actRow(real.id, f, acts[i % 2])),
        ...people.map((p, i) => actRow(answered.id, p, acts[i % 3])),
      ],
    });
    await buildLists(NOW);
    expect(await list("algorithm")).toEqual([answered.id, liked.id, real.id, unknown.id]);
  });

  it("does not let such keys push a note down, nor shield one from reports", async () => {
    const keys = Array.from({ length: 300 }, (_, i) => somebody(`key ${i}`).pubkey);
    await trustAs(1 / 9, ...keys);
    const [hit, left] = [note(ann, "hit"), note(bob, "left alone")];
    for (const act of ["reaction", "comment"] as const) {
      await save({
        posts: [postRow(hit), postRow(left)],
        acts: [
          ...keys.map((k) => actRow(hit.id, k, act)),
          // One voice more than the other has, so that it is first without them.
          ...fans.slice(0, 5).map((f) => actRow(hit.id, f, "repost")), ...fans.slice(0, 4).map((f) => actRow(left.id, f, "repost")),
        ],
      });
      await buildLists(NOW);
      expect(await list("algorithm")).toEqual([hit.id, left.id]);
    }
    const shielded = note(ann, "spam");
    await save({
      posts: [postRow(shielded)],
      acts: [...keys.map((k) => actRow(shielded.id, k)), ...fans.slice(0, 3).map((f) => actRow(shielded.id, f, "report"))],
    });
    expect((await buildLists(NOW)).hidden).toEqual({ reported: 1 });
  });

  describe("with five hundred keys that reply", () => {
    const keys = Array.from({ length: 500 }, (_, i) => i.toString(16).padStart(64, "e"));
    const many = (name: string, n: number) => Array.from({ length: n }, (_, i) => `${name}${i.toString(16)}`.padStart(64, "0"));
    const [full, half] = [many("aa", 60), many("bb", 40)];
    beforeEach(async () => {
      await trustAs(1 / 9, ...keys);
      await trust(bob.pubkey, ...full);
      await trustAs(0.5, ...half);
    });
    /** The list before and after the keys have replied to the first note. */
    const attacked = async (hit: string) => {
      const before = { result: await buildLists(NOW), list: await list("algorithm") };
      await save({ acts: keys.map((k) => actRow(hit, k, "comment")) });
      return { before, after: { result: await buildLists(NOW), list: await list("algorithm") } };
    };

    it("leaves a note its replies by people who count in part", async () => {
      const [hit, other] = [note(ann, "hit"), note(bob, "other")];
      await save({
        posts: [postRow(hit), postRow(other)],
        acts: [
          ...full.slice(0, 5).map((p) => actRow(hit.id, p)), ...half.slice(0, 16).map((p) => actRow(hit.id, p, "comment")),
          ...full.slice(5, 17).map((p) => actRow(other.id, p, "repost")),
        ],
      });
      // With likes, which are another number than the replies.
      const before = (await buildLists(NOW), await list("algorithm"));
      await save({ acts: keys.map((k) => actRow(hit.id, k)) });
      await buildLists(NOW);
      expect([before, await list("algorithm")]).toEqual([[hit.id, other.id], [hit.id, other.id]]);
    });

    it("does not make an argument of a note that people like", async () => {
      const [hit, other] = [note(ann, "hit"), note(bob, "other")];
      const acts = (id: string, likes: number) =>
        [...full.slice(0, 40).map((p) => actRow(id, p, "comment")), ...full.slice(40, 40 + likes).map((p) => actRow(id, p))];
      await save({ posts: [postRow(hit), postRow(other)], acts: [...acts(hit.id, 20), ...acts(other.id, 15)] });
      const { before, after } = await attacked(hit.id);
      expect([before.list, after.list]).toEqual([[hit.id, other.id], [hit.id, other.id]]);
    });

    it("does not get one hidden that more people like than report", async () => {
      const hit = note(ann, "hit");
      await save({
        posts: [postRow(hit)],
        acts: [
          ...full.slice(0, 6).map((p) => actRow(hit.id, p)), ...half.slice(0, 10).map((p) => actRow(hit.id, p)),
          ...full.slice(10, 13).map((p) => actRow(hit.id, p, "report")),
        ],
      });
      const { before, after } = await attacked(hit.id);
      expect([before.result.hidden, after.result.hidden]).toEqual([{}, {}]);
    });
  });

  it("does not let any number of half known accounts hide what well known people like", async () => {
    const crowd = Array.from({ length: 200 }, (_, i) => i.toString(16).padStart(64, "c"));
    const readers = Array.from({ length: 12 }, (_, i) => i.toString(16).padStart(64, "9"));
    await trustAs(0.6, ...crowd);
    await trust(...readers);
    const [liked, unknown] = [note(ann, "liked by twelve"), note(ann, "liked by one")];
    await save({
      posts: [postRow(liked), postRow(unknown)],
      acts: [
        ...readers.map((p) => actRow(liked.id, p)), actRow(unknown.id, readers[0]),
        ...crowd.flatMap((p) => [actRow(liked.id, p, "report"), actRow(unknown.id, p, "report")]),
      ],
    });
    expect((await buildLists(NOW)).hidden).toEqual({ reported: 1 });
    expect(await list("algorithm")).toEqual([liked.id]);
  });

  it("hides a note for three well known people, and not for keys or for somebody who reports everything", async () => {
    const posts = ["by people", "by keys", "by grumblers"].map((c) => note(ann, c));
    const keys = Array.from({ length: 30 }, (_, i) => somebody(`key ${i}`).pubkey);
    const grumblers = Array.from({ length: 3 }, (_, i) => somebody(`grumbler ${i}`).pubkey);
    await trustAs(1 / 9, ...keys);
    await trust(...grumblers);
    const others = Array.from({ length: 200 }, (_, i) => note(bob, `other ${i}`).id);
    await save({
      posts: posts.map((p) => postRow(p)),
      acts: [
        ...posts.map((p) => actRow(p.id, fans[5])),
        ...fans.slice(0, 3).map((f) => actRow(posts[0].id, f, "report")),
        ...keys.map((k) => actRow(posts[1].id, k, "report")),
        ...grumblers.flatMap((g) => [posts[2].id, ...others].map((id) => actRow(id, g, "report"))),
      ],
    });
    const result = await buildLists(NOW);
    expect(result.hidden).toEqual({ reported: 1 });
    expect((await list("algorithm"))?.sort()).toEqual([posts[1].id, posts[2].id].sort());
  });

  it("keeps the last list when there is nothing for a new one", async () => {
    const post = note(ann, "hello");
    await save({ posts: [postRow(post)], acts: [actRow(post.id, fans[0])] });
    await buildLists(NOW);
    await db.execute(sql`DELETE FROM app.nostr_feed_posts`);
    await db.execute(sql`UPDATE app.nostr_feed_lists SET built_at = NOW() - INTERVAL '9 hours'`);
    const result = await buildLists(NOW);
    expect(result.candidates).toBe(0);
    expect(await list("algorithm")).toEqual([post.id]);
  });

  it("drops old lists and keeps the newest of each", async () => {
    const post = note(ann, "hello");
    await save({ posts: [postRow(post)], acts: [actRow(post.id, fans[0])] });
    await buildLists(NOW);
    await db.execute(sql`UPDATE app.nostr_feed_lists SET built_at = NOW() - INTERVAL '9 hours'`);
    await buildLists(NOW);
    expect(await countOf("lists")).toBe(4);
    expect(await countOf("builds", "ok")).toBe(2);
  });
});

describe("refreshPeople", () => {
  const seeds = Array.from({ length: 3 }, (_, i) => somebody(`seed ${i}`));
  const near = Array.from({ length: 320 }, (_, i) => i.toString(16).padStart(4, "0").padStart(64, "a"));
  const list = (by: typeof ann, follows: string[], at = NOW - 1000) => signed(by, 3, "", follows.map((f) => ["p", f]), at);
  const asking = (events: unknown[]): Ask => async (filters, onEvent) => {
    const authors = filters[0].authors as string[];
    for (const e of events) if (authors.includes((e as { pubkey: string }).pubkey)) onEvent(e);
    return { complete: true };
  };
  const ids = seeds.map((s) => s.pubkey);

  it("reads the lists, and takes the newest true one", async () => {
    const newest = list(seeds[0], near);
    const forged = { ...list(seeds[1], [bob.pubkey], NOW - 10), content: "changed" };
    const result = await refreshPeople(ids, [
      asking([list(seeds[0], [bob.pubkey], NOW - 9000), forged, list(seeds[1], near)]), asking([newest]),
    ], NOW);
    expect(result).toMatchObject({ used: true });
    const people = await loadPeople();
    expect(people.size).toBe(323);
    expect(people.has(bob.pubkey)).toBe(false);
  });

  it("stays with the people it has when relays answer next to nothing", async () => {
    await refreshPeople(ids, [asking([list(seeds[0], near)])], NOW);
    const before = (await loadPeople()).size;
    // Somebody took over the seeds' lists, or a relay lost them.
    const result = await refreshPeople(ids, [asking(seeds.map((s) => list(s, [bob.pubkey], NOW - 5)))], NOW);
    expect(result.used).toBe(false);
    expect((await loadPeople()).size).toBe(before);
  });

  it("takes a smaller result when the start accounts are others", async () => {
    await refreshPeople(ids, [asking([list(seeds[0], [...near, ...near.map((k) => k.replace("a", "b"))])])], NOW);
    expect((await loadPeople()).size).toBe(643);
    const fewer = [asking([list(seeds[1], near.slice(0, 305))])];
    expect((await refreshPeople(ids.slice(0, 1), fewer, NOW)).used).toBe(true);
    await db.execute(sql`DELETE FROM app.nostr_feed_follows`);
    expect((await refreshPeople([ids[1]], fewer, NOW)).used).toBe(true);
    expect((await loadPeople()).size).toBe(306);
    expect(await peopleAge([ids[1]])).toBeLessThan(60);
    // So the worker knows that it has to ask again.
    expect(await peopleAge(ids)).toBeNull();
  });

  it("does not bring back the list of somebody who left", async () => {
    await save({ vanished: [{ pubkey: ids[0], until: NOW - 500 }] });
    await refreshPeople(ids, [asking([list(seeds[0], near), list(seeds[1], near)])], NOW);
    expect(await rowsOf("SELECT pubkey FROM app.nostr_feed_follows")).toEqual([{ pubkey: ids[1] }]);
  });

  it("holds nothing of what a relay makes up", async () => {
    // Each is a megabyte of empty tags by a seed, newer than the last.
    const tags = Array.from({ length: 100_000 }, () => ["a"]);
    const junk = { ...list(seeds[1], []), tags };
    let sent = 0;
    const hostile: Ask = async (filters, onEvent) => {
      if (!(filters[0].authors as string[]).includes(ids[1])) return { complete: true };
      for (; sent < 400; sent++) onEvent({ ...junk, tags: tags.map(() => ["a"]), created_at: NOW - 900 + sent });
      return { complete: true };
    };
    globalThis.gc?.();
    const before = process.memoryUsage().heapUsed;
    const result = await refreshPeople(ids, [hostile, asking([list(seeds[0], near)])], NOW);
    expect(sent).toBe(400);
    expect(result.used).toBe(true);
    // Held, they would be more than two gigabytes.
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(600 * 1024 * 1024);
    expect(await countOf("follows")).toBe(1);
  });

  it("is not stopped by a relay that sends anything but lists", async () => {
    const noise = [null, 7, "x", {}, note(seeds[0], "no list"), list(ann, [bob.pubkey]), list(seeds[0], near, NOW + 99_999)];
    const noisy: Ask = async (_f, onEvent) => (noise.forEach(onEvent), { complete: false });
    const result = await refreshPeople(ids, [noisy, asking([list(seeds[2], near)])], NOW);
    expect(result).toMatchObject({ used: true });
  });
});
