import { describe, expect, it } from "vitest";
import { FEED, TRUST } from "../../src/lib/nostrFeed/params.js";
import { buildList, hiddenReason, score, type Candidate, type Context } from "../../src/lib/nostrFeed/rank.js";
import { circleOf, FollowGraph, isPlausible, packKeys, secondRing, unpackKeys } from "../../src/lib/nostrFeed/trust.js";

const NOW = 1_800_000_000;
const HOUR = 3600;
const id = (n: number | string) => String(n).padStart(64, "0");

let count = 0;
function post(over: Partial<Candidate> & { likes?: number; comments?: number } = {}): Candidate {
  count += 1;
  const { likes = 3, comments = 0, ...rest } = over;
  return {
    id: id(count), pubkey: `author ${count}`, createdAt: NOW - HOUR, textKey: null, storyKey: null, labels: null,
    voices: { comment: comments, repost: 0, reaction: likes },
    people: likes + comments, support: likes + comments, approvals: likes, reports: 0, commenters: comments, known: true, ...rest,
  };
}
const nothing: Context = { firstOfText: new Map(), flooders: new Set() };

describe("hiddenReason", () => {
  it("shows what somebody who counts did something with", () => {
    expect(hiddenReason(post(), nothing)).toBeNull();
    expect(hiddenReason(post({ likes: 0 }), nothing)).toBe("nobody yet");
  });
  it("asks for two people before it shows somebody nobody knows", () => {
    expect(hiddenReason(post({ known: false, likes: 1 }), nothing)).toBe("unknown author");
    expect(hiddenReason(post({ known: false, likes: 2 }), nothing)).toBeNull();
    // Two that hardly anybody vouches for are not two people.
    expect(hiddenReason(post({ known: false, likes: 2, support: 0.4 }), nothing)).toBe("unknown author");
  });
  it("keeps the first of many notes with the same words", () => {
    const first = post({ textKey: "k" });
    const copy = post({ textKey: "k" });
    const context = { ...nothing, firstOfText: new Map([["k", first.id]]) };
    expect(hiddenReason(first, context)).toBeNull();
    expect(hiddenReason(copy, context)).toBe("repeated text");
  });
  it("hides what several people report, unless many more like it", () => {
    expect(hiddenReason(post({ reports: 2, likes: 1 }), nothing)).toBeNull();
    expect(hiddenReason(post({ reports: 3, likes: 9 }), nothing)).toBe("reported");
    // Three people cannot take down what a crowd likes.
    expect(hiddenReason(post({ reports: 3, likes: 10 }), nothing)).toBeNull();
  });
  it("leaves out a feed of its own, and labelled spam", () => {
    const c = post();
    expect(hiddenReason(c, { ...nothing, flooders: new Set([c.pubkey]) })).toBe("posts all day");
    expect(hiddenReason(post({ labels: { spam: true } }), nothing)).toBe("labelled spam");
  });
});

describe("score", () => {
  it("ages in one list and not in the others", () => {
    const fresh = post({ createdAt: NOW - HOUR });
    const old = { ...fresh, createdAt: NOW - 30 * HOUR };
    expect(score(fresh, NOW, true)).toBeGreaterThan(score(old, NOW, true) * 2);
    expect(score(fresh, NOW, false)).toBe(score(old, NOW, false));
  });
  it("lowers an argument, not a conversation", () => {
    const liked = score(post({ likes: 20, comments: 30 }), NOW, false);
    const fight = score(post({ likes: 1, comments: 30 }), NOW, false);
    const talk = score(post({ likes: 0, comments: 7 }), NOW, false);
    expect(liked).toBeGreaterThan(fight * 3);
    expect(talk).toBeGreaterThan(fight);
  });
  it("never lets a label lift a note", () => {
    const plain = post();
    for (const labels of [{ bait: true }, { hostile: true }, { topic: "music" }, { sensitive: true }, {}]) {
      expect(score({ ...plain, labels }, NOW, false)).toBeLessThanOrEqual(score(plain, NOW, false));
    }
  });
  it("is a number whatever goes in", () => {
    expect(score(post({ voices: { comment: Infinity, repost: NaN, reaction: 1 } }), NOW, true)).toBe(0);
    expect(score(post({ createdAt: NOW + 600 }), NOW, true)).toBeGreaterThan(0);
  });
});

describe("buildList", () => {
  it("puts the newer first where points are equal, and not the lower id", () => {
    const older = { ...post({ likes: 2 }), id: "0".repeat(64), createdAt: NOW - 100 };
    const newer = { ...post({ likes: 2 }), id: "f".repeat(64), pubkey: "d".repeat(64), createdAt: NOW - 50 };
    expect(buildList("top-6h", [older, newer], NOW)).toEqual([newer.id, older.id]);
  });
  it("keeps to its window and its size, best first", () => {
    const posts = [post({ likes: 1 }), post({ likes: 9 }), post({ likes: 4 }), post({ likes: 50, createdAt: NOW - 7 * HOUR })];
    expect(buildList("top-6h", posts, NOW)).toEqual([posts[1].id, posts[2].id, posts[0].id]);
    expect(buildList("top-24h", posts, NOW)[0]).toBe(posts[3].id);
    expect(buildList("top-24h", posts, NOW, 2)).toHaveLength(2);
  });
  it("gives the same answer whatever the order it is given", () => {
    const posts = Array.from({ length: 40 }, () => post({ likes: 2 }));
    expect(buildList("top-24h", [...posts].reverse(), NOW)).toEqual(buildList("top-24h", posts, NOW));
  });
  it("does not fill up with one author or one story", () => {
    const loud = Array.from({ length: 20 }, () => post({ pubkey: "loud", likes: 50 }));
    const story = Array.from({ length: 20 }, () => post({ storyKey: "s", likes: 40 }));
    const list = buildList("top-24h", [...loud, ...story, post()], NOW);
    expect(list.filter((i) => loud.some((p) => p.id === i)).length).toBeLessThanOrEqual(5);
    expect(list.filter((i) => story.some((p) => p.id === i))).toHaveLength(FEED.perStory);
  });
  it("keeps nine places in ten for people somebody knows", () => {
    const strangers = Array.from({ length: 100 }, () => post({ known: false, likes: 90 }));
    const known = Array.from({ length: 50 }, () => post({ likes: 2 }));
    const list = buildList("top-24h", [...strangers, ...known], NOW);
    const isStranger = new Set(strangers.map((p) => p.id));
    expect(list.filter((i) => isStranger.has(i)).length).toBeLessThanOrEqual(6);
    expect(isStranger.has(list[0])).toBe(true);
    for (let n = 10; n <= list.length; n += 10) {
      expect(list.slice(0, n).filter((i) => isStranger.has(i)).length).toBeLessThanOrEqual(Math.ceil(n / 10) + 1);
    }
  });
});

describe("trust", () => {
  const key = (name: string) => Buffer.from(name.padEnd(32, "\0")).toString("hex");
  const keys = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => key(`${prefix}${i}`));
  const seeds = keys("seed", 6);
  const friends = keys("friend", 40);

  function graph() {
    const g = new FollowGraph();
    for (const s of seeds) g.add(s, friends);
    friends.forEach((f, i) => g.add(f, [...friends.slice(0, i), key("liked by all")]));
    return g;
  }
  const weights = (g: FollowGraph, from = seeds) => new Map(g.people(from).map((p) => [p.pubkey, p.weight]));
  const sum = (w: ReadonlyMap<string, number>, of: string[]) => of.reduce((n, k) => n + (w.get(k) ?? 0), 0);

  it("counts those many follow in full, and those few follow a little", () => {
    const g = graph();
    for (const f of friends.slice(0, 5)) g.add(f, [key("five know them")]);
    for (const f of friends.slice(5, 7)) g.add(f, [key("two know them")]);
    const w = weights(g);
    expect(w.get(seeds[0])).toBe(1);
    expect(w.get(key("liked by all"))).toBe(1);
    expect(w.get(key("five know them"))).toBeCloseTo(1 / 9);
    expect(w.has(key("two know them"))).toBe(false);
  });
  it("is not moved by a crowd that follows itself", () => {
    const g = graph();
    const farm = keys("bot", 3_000);
    // Bots follow each other and the seeds. Nobody near follows them.
    farm.forEach((b, i) => g.add(b, [...farm.slice(Math.max(0, i - 50), i), ...seeds]));
    expect(sum(weights(g), farm)).toBe(0);
  });
  it("gives whoever takes over one start account nothing", () => {
    const g = graph();
    const farm = keys("bot", 400);
    // They follow the farm, and the farm follows itself.
    g.add(seeds[2], [...friends, ...farm]);
    farm.forEach((b) => g.add(b, farm));
    expect(sum(weights(g), farm)).toBe(0);
    expect(secondRing(seeds, new Map([[seeds[2], farm], [seeds[1], friends]]))).toEqual([]);
  });
  it("limits what five bought accounts can vouch for, however many keys they follow", () => {
    for (const size of [100, 500, 2_000, 5_000]) {
      const g = graph();
      const farm = keys("bot", size);
      for (const f of friends.slice(0, 5)) g.add(f, farm);
      const w = weights(g);
      // None of them is half a person, so none of them can report (rank.ts).
      expect(Math.max(0, ...farm.map((b) => w.get(b) ?? 0))).toBeLessThan(FEED.reports.reporterWeight);
      expect(sum(w, farm)).toBeLessThan(56);
      if (size === 5_000) expect(sum(w, farm)).toBe(0);
    }
  });
  it("works for a small circle of one's own", () => {
    const g = new FollowGraph();
    g.add(seeds[0], friends);
    expect(weights(g, [seeds[0]]).get(friends[0])).toBeCloseTo(1 / 25);
    expect(secondRing([seeds[0]], new Map([[seeds[0], friends]]))).toHaveLength(40);
  });
  it("makes nothing of following yourself, twice, or everybody", () => {
    const g = new FollowGraph();
    g.add(seeds[0], [seeds[0], friends[0], friends[0]]);
    expect(g.people([seeds[0]]).find((p) => p.pubkey === friends[0])?.followers).toBe(1);
    g.add(seeds[0], keys("x", TRUST.maxFollows + 1));
    expect(g.listCount).toBe(0);
    expect(g.people([])).toEqual([]);
  });
  it("picks the lists to read by how many seeds follow them", () => {
    const lists = new Map([[seeds[0], [friends[0], friends[1], seeds[1]]], [seeds[1], [friends[1], friends[1]]]]);
    expect(secondRing(seeds.slice(0, 2), lists)).toEqual([friends[1], friends[0]]);
    // In a large circle one of them is not enough.
    expect(secondRing(seeds, lists)).toEqual([friends[1]]);
  });
  it("does not believe a result that fell apart", () => {
    expect(isPlausible(20_000, 0)).toBe(true);
    expect(isPlausible(20, 0)).toBe(false);
    expect(isPlausible(5_000, 20_000)).toBe(false);
    expect(isPlausible(15_000, 20_000)).toBe(true);
    // With other start accounts there is nothing to compare it with.
    expect(isPlausible(5_000, 20_000, false)).toBe(true);
    expect(isPlausible(20, 20_000, false)).toBe(false);
    expect(circleOf(seeds)).toBe(circleOf([...seeds].reverse()));
    expect(circleOf(seeds)).not.toBe(circleOf(seeds.slice(1)));
  });
  it("stores keys and reads them back", () => {
    expect(unpackKeys(packKeys(friends))).toEqual(friends);
    expect(unpackKeys(packKeys([]))).toEqual([]);
    // From the middle of a larger buffer, as a driver hands them out.
    expect(unpackKeys(Buffer.concat([Buffer.alloc(7), packKeys(friends)]).subarray(7))).toEqual(friends);
  });
});
