/**
 * How a post's points are worked out and which posts make a list. Pure: what
 * people did is read by workers/trendingComputer.ts, the numbers are in
 * params.ts.
 */
import { TRENDING } from "./params.js";

/** What people did with one post in the window. Each number but `sats` counts
 *  people: distinct, established, and never the author. */
export interface Engagement {
  zappers: number;
  sats: number;
  commenters: number;
  reposters: number;
  reactors: number;
  listeners: number;
}

export interface RankedPost {
  eventId: string;
  author: string;
  kind: number;
  /** A whole number: the store keeps integers, and only the order matters. */
  score: number;
}

/** Scores below this are for posts nobody engaged with yet, so that those
 *  always come after the ones somebody did. */
const ENGAGED_FROM = 1000;
/** Is a post in a list because of what people did, or because it is new? */
export const isEngagedScore = (score: number) => score >= ENGAGED_FROM;

/** 1 for something new, less with age. A date in the future is no head start. */
export function ageDecay(
  createdAt: number,
  now: number,
  { scaleHours, power }: { scaleHours: number; power: number } = TRENDING.age,
): number {
  const hours = Math.max(0, now - createdAt) / 3600;
  return 1 / (1 + hours / scaleHours) ** power;
}

/** A hundred times the amount is a few points more, not a hundred times as many. */
export const satsPoints = (sats: number) => Math.log2(1 + sats / TRENDING.sats.unit);

export function engagementPoints(e: Engagement): number {
  const { points } = TRENDING;
  return (
    points.zap * Math.sqrt(e.zappers) +
    points.comment * Math.sqrt(e.commenters) +
    points.repost * Math.sqrt(e.reposters) +
    points.reaction * Math.sqrt(e.reactors) +
    points.play * Math.sqrt(e.listeners) +
    satsPoints(e.sats)
  );
}

const byScore = (a: { score: number }, b: { score: number }) => b.score - a.score;

export interface EngagedPost {
  eventId: string;
  author: string;
  kind: number;
  createdAt: number;
  engagement: Engagement;
}

export interface NewPost {
  eventId: string;
  author: string;
  kind: number;
  createdAt: number;
  /** Has the relay known the author for a while? */
  established: boolean;
}

/**
 * The list: posts people engaged with, best first, then the newest ones while
 * there is room, so a quiet day shows something. Posts of authors we have just
 * met are used for that only when the list would be empty without them; they
 * get in like any other once somebody engages with them.
 */
export function selectTrending(
  engaged: EngagedPost[],
  newest: NewPost[],
  now: number,
  size: number = TRENDING.listSize,
): RankedPost[] {
  const { maxPosts, decay, floor } = TRENDING.author;
  const perAuthor = new Map<string, number>();
  /** The author's how-manieth post in this list, or null when they have enough. */
  const place = (author: string): number | null => {
    const nth = perAuthor.get(author) ?? 0;
    if (nth >= maxPosts) return null;
    perAuthor.set(author, nth + 1);
    return nth;
  };
  const ranked = (post: EngagedPost | NewPost, score: number): RankedPost => ({
    eventId: post.eventId,
    author: post.author,
    kind: post.kind,
    score,
  });

  const top = engaged
    .map((post) => ({ post, score: engagementPoints(post.engagement) * ageDecay(post.createdAt, now) }))
    .sort(byScore)
    .flatMap(({ post, score }) => {
      const points = Math.round(score * 1000);
      if (points <= 0) return []; // too long ago for what little happened
      const nth = place(post.author);
      if (nth === null) return [];
      return [ranked(post, ENGAGED_FROM + Math.round(points * ((1 - floor) * decay ** nth + floor)))];
    })
    .sort(byScore)
    .slice(0, size);

  const taken = new Set(top.map((post) => post.eventId));
  const known = newest.filter((post) => post.established);
  const pool = top.length + known.length > 0 ? known : newest;
  const fill = [...pool]
    .sort((a, b) => b.createdAt - a.createdAt)
    .flatMap((post) => {
      if (taken.has(post.eventId) || place(post.author) === null) return [];
      return [ranked(post, Math.max(1, Math.round(ageDecay(post.createdAt, now) * (ENGAGED_FROM - 1))))];
    });
  return [...top, ...fill].slice(0, size);
}
