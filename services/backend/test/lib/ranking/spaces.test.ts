/** The score that orders listed spaces, without a database. */
import { describe, it, expect } from "vitest";
import { spaceScore, type SpaceStats } from "../../../src/lib/ranking/spaces.js";
import { SPACE_SCORE, TRENDING } from "../../../src/lib/ranking/params.js";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const quiet: SpaceStats = {
  memberCount: 0,
  activeMembers24h: 0,
  messagesLast24h: 0,
  zapCount24h: 0,
  zapSats24h: 0,
  createdAt: NOW - 3650 * DAY,
};
const score = (stats: Partial<SpaceStats>) => spaceScore({ ...quiet, ...stats }, NOW);

describe("the score of a space", () => {
  it("grows with members, people who are active, what they write, zappers and sats", () => {
    const base = { memberCount: 5, activeMembers24h: 3, messagesLast24h: 5, zapCount24h: 2, zapSats24h: 100 };
    for (const key of Object.keys(base) as (keyof typeof base)[]) {
      expect(score({ ...base, [key]: base[key] * 3 }), key).toBeGreaterThan(score(base));
    }
  });

  it("is a whole number, also for an empty space", () => {
    expect(score({})).toBe(0);
    expect(Number.isInteger(score({ memberCount: 3, zapCount24h: 1, zapSats24h: 777 }))).toBe(true);
  });

  it("does not take one person writing all day for a busy space", () => {
    const talker = score({ activeMembers24h: 1, messagesLast24h: 5000 });
    expect(talker).toBe(score({ activeMembers24h: 1, messagesLast24h: SPACE_SCORE.messagesPerActiveMember }));
    expect(score({ activeMembers24h: 6, messagesLast24h: 30 })).toBeGreaterThan(talker);
  });

  it("puts many small zaps before a large one", () => {
    expect(score({ zapCount24h: 5, zapSats24h: 105 })).toBeGreaterThan(score({ zapCount24h: 1, zapSats24h: 100_000 }));
  });

  it("takes no more sats per person into account than the limit", () => {
    const limit = TRENDING.sats.perPerson;
    expect(score({ zapCount24h: 1, zapSats24h: 100 * limit })).toBe(score({ zapCount24h: 1, zapSats24h: limit }));
    expect(score({ zapCount24h: 9, zapSats24h: 100 * limit })).toBe(score({ zapCount24h: 9, zapSats24h: 9 * limit }));
    expect(score({ zapCount24h: 1, zapSats24h: limit })).toBeGreaterThan(score({ zapCount24h: 1, zapSats24h: limit / 10 }));
  });

  it("gives a crowd less than people who take part", () => {
    expect(score({ memberCount: 60, activeMembers24h: 20, messagesLast24h: 200 })).toBeGreaterThan(score({ memberCount: 400 }));
  });

  it("fades with age instead of dropping on a certain day", () => {
    const newness = (days: number) => score({ createdAt: NOW - days * DAY });
    expect(newness(0)).toBe(SPACE_SCORE.newness.points);
    expect(newness(-3)).toBe(SPACE_SCORE.newness.points);
    // Where the steps used to be.
    for (const day of [7, 30]) expect(newness(day - 0.5) - newness(day + 0.5)).toBeLessThanOrEqual(2);
    const curve = [0, 2, 7, 14, 30, 90].map(newness);
    expect([...curve].sort((a, b) => b - a)).toEqual(curve);
    expect(curve[5]).toBeLessThan(3);
  });
});
