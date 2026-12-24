/** Points and the choice of a list, without a database. */
import { describe, it, expect } from "vitest";
import {
  ageDecay,
  engagementPoints,
  selectTrending,
  type EngagedPost,
  type Engagement,
  type NewPost,
} from "../../../src/lib/ranking/trending.js";
import { TRENDING } from "../../../src/lib/ranking/params.js";

const NOW = 1_800_000_000;
const HOUR = 3600;
const nothing: Engagement = { zappers: 0, sats: 0, commenters: 0, reposters: 0, reactors: 0, listeners: 0 };

const engaged = (eventId: string, author: string, did: Partial<Engagement>, ageHours = 1): EngagedPost => ({
  eventId,
  author,
  kind: 1,
  createdAt: NOW - ageHours * HOUR,
  engagement: { ...nothing, ...did },
});
const fresh = (eventId: string, author: string, ageHours = 1, established = true): NewPost => ({
  eventId,
  author,
  kind: 1,
  createdAt: NOW - ageHours * HOUR,
  established,
});
const ids = (posts: { eventId: string }[]) => posts.map((p) => p.eventId);

describe("points", () => {
  it("count each kind of action", () => {
    for (const did of [
      { zappers: 1, sats: 21 },
      { commenters: 1 },
      { reposters: 1 },
      { reactors: 1 },
      { listeners: 1 },
    ]) {
      expect(engagementPoints({ ...nothing, ...did })).toBeGreaterThan(0);
    }
  });

  it("say more for a zap than a comment, a repost, a like and a play, in that order", () => {
    const one = (did: Partial<Engagement>) => engagementPoints({ ...nothing, ...did });
    const order = [one({ zappers: 1 }), one({ commenters: 1 }), one({ reposters: 1 }), one({ reactors: 1 }), one({ listeners: 1 })];
    expect([...order].sort((a, b) => b - a)).toEqual(order);
  });

  it("say more for people doing different things than for as many doing the same", () => {
    const mixed = engagementPoints({ ...nothing, reactors: 4, commenters: 4 });
    expect(mixed).toBeGreaterThan(engagementPoints({ ...nothing, commenters: 8 }) - 1);
    expect(mixed).toBeGreaterThan(engagementPoints({ ...nothing, reactors: 16 }));
  });

  it("do not grow with the amount as they do with the people", () => {
    const whale = engagementPoints({ ...nothing, zappers: 1, sats: TRENDING.sats.perPerson });
    const many = engagementPoints({ ...nothing, zappers: 10, sats: 210 });
    expect(many).toBeGreaterThan(whale);
  });
});

describe("age", () => {
  it("takes points away bit by bit, and a date in the future gives none", () => {
    expect(ageDecay(NOW, NOW)).toBe(1);
    expect(ageDecay(NOW + 30 * 24 * HOUR, NOW)).toBe(1);
    const curve = [1, 6, 24, 72, 720].map((h) => ageDecay(NOW - h * HOUR, NOW));
    expect([...curve].sort((a, b) => b - a)).toEqual(curve);
    expect(curve[2]).toBeCloseTo(1 / 2 ** 1.5);
  });
});

describe("the list", () => {
  it("puts the most engaged first, then the newest", () => {
    const list = selectTrending(
      [engaged("liked", "a", { reactors: 1 }), engaged("talked about", "b", { commenters: 4 })],
      [fresh("older", "c", 5), fresh("newest", "d", 0)],
      NOW,
    );
    expect(ids(list)).toEqual(["talked about", "liked", "newest", "older"]);
    // One store sorts by score alone.
    expect(list.map((p) => p.score)).toEqual([...list.map((p) => p.score)].sort((a, b) => b - a));
    expect(list.every((p) => Number.isInteger(p.score) && p.score > 0)).toBe(true);
  });

  it("ranks an old post somebody engaged with over a new one nobody did", () => {
    const list = selectTrending([engaged("found again", "a", { reactors: 1 }, 24 * 30)], [fresh("new", "b", 0)], NOW);
    expect(ids(list)).toEqual(["found again", "new"]);
  });

  it("is not filled by one author, however popular", () => {
    const star = Array.from({ length: 50 }, (_, i) => engaged(`star ${i}`, "star", { reactors: 1000 - i }));
    const others = Array.from({ length: 10 }, (_, i) => engaged(`other ${i}`, `o${i}`, { reactors: 100 }));
    const list = selectTrending([...star, ...others], [fresh("star, new", "star", 0)], NOW);
    expect(list.filter((p) => p.author === "star")).toHaveLength(TRENDING.author.maxPosts);
    expect(list).toHaveLength(TRENDING.author.maxPosts + 10);
  });

  it("lets others in between an author's posts", () => {
    const list = selectTrending(
      [
        engaged("star 1", "star", { reactors: 100 }),
        engaged("star 2", "star", { reactors: 99 }),
        engaged("star 3", "star", { reactors: 98 }),
        engaged("other", "o", { reactors: 60 }),
      ],
      [],
      NOW,
    );
    // The first keeps all its points, the second 5/8 of them, the third 7/16.
    expect(ids(list)).toEqual(["star 1", "other", "star 2", "star 3"]);
    expect((list[2].score - 1000) / (list[0].score - 1000)).toBeCloseTo(0.622, 2);
  });

  it("has no more of one author among the newest either", () => {
    const flood = Array.from({ length: 80 }, (_, i) => fresh(`flood ${i}`, "busy", 0));
    const list = selectTrending([], [...flood, fresh("quiet", "q", 20)], NOW);
    expect(list.filter((p) => p.author === "busy")).toHaveLength(TRENDING.author.maxPosts);
    expect(ids(list)).toContain("quiet");
  });

  it("shows newcomers when somebody engaged with them, or when there is nothing else", () => {
    const newcomer = fresh("hello", "n", 0, false);
    expect(ids(selectTrending([], [newcomer], NOW))).toEqual(["hello"]);
    expect(ids(selectTrending([], [newcomer, fresh("known", "k", 10)], NOW))).toEqual(["known"]);
    expect(ids(selectTrending([engaged("other", "o", { reactors: 1 })], [newcomer], NOW))).toEqual(["other"]);
    expect(ids(selectTrending([engaged("hello", "n", { reactors: 1 })], [newcomer], NOW))).toEqual(["hello"]);
  });

  it("names a post once, keeps to its size and leaves its input alone", () => {
    const top = Array.from({ length: 30 }, (_, i) => engaged(`e${i}`, `a${i}`, { reactors: i + 1 }));
    const newest = Array.from({ length: 30 }, (_, i) => fresh(`e${i + 20}`, `a${i + 20}`, i));
    const before = JSON.stringify([top, newest]);
    const list = selectTrending(top, newest, NOW, 40);
    expect(list).toHaveLength(40);
    expect(new Set(ids(list)).size).toBe(40);
    expect(JSON.stringify([top, newest])).toBe(before);
  });

  it("is empty when there is nothing", () => {
    expect(selectTrending([], [], NOW)).toEqual([]);
  });

  it("drops a post too old for what little happened to it", () => {
    expect(selectTrending([engaged("ancient", "a", { listeners: 1 }, 24 * 365 * 5)], [], NOW)).toEqual([]);
  });
});
