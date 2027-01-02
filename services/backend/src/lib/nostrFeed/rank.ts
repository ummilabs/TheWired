/**
 * The order of the ranked nostr feed. Pure: what people did is read by
 * services/nostrFeed/build.ts.
 *
 * The points are those of every other ranking here (lib/ranking/trending.ts):
 * people count, not events, and the n-th adds less than the one before. Three
 * things are stricter, because everything here comes from strangers' relays:
 *  - how much somebody counts depends on who follows them (trust.ts), so all
 *    numbers are sums of weights, and those who count in part can only follow
 *    those who count in full (FEED.partly);
 *  - a person is one voice, for the strongest thing they did. Otherwise a few
 *    keys that like, repost, comment and zap would look like a crowd;
 *  - a zap is worth a repost, whatever amount it names. Anybody can write a
 *    receipt for a payment that never was.
 */
import { TRENDING } from "../ranking/params.js";
import { ageDecay } from "../ranking/trending.js";
import { FEED, type ListName } from "./params.js";

export interface Labels {
  spam?: boolean;
  bait?: boolean;
  hostile?: boolean;
  sensitive?: boolean;
  topic?: string;
}

export interface Candidate {
  id: string;
  pubkey: string;
  createdAt: number;
  textKey: string | null;
  storyKey: string | null;
  labels: Labels | null;
  /** Weight of those who did this and nothing stronger: a comment, a repost or
   *  zap, a like. The author is left out of all numbers. */
  voices: { comment: number; repost: number; reaction: number };
  /** How many people did anything but report it, and what they weigh. */
  people: number;
  support: number;
  /** Weight of those who liked, reposted or zapped it, whatever else they did;
   *  of those who commented and count in full, as nobody else can make an
   *  argument of it; and of the reports that count. */
  approvals: number;
  commenters: number;
  reports: number;
  /** Is the author trusted? */
  known: boolean;
}

/** Why a candidate is in no list. */
export type HiddenReason = "nobody yet" | "reported" | "labelled spam" | "unknown author" | "repeated text" | "posts all day";

/** Facts about the whole window that one note alone does not show. */
export interface Context {
  /** Note id that was seen first, for each text that too many notes share. */
  firstOfText: ReadonlyMap<string, string>;
  /** Authors with more notes in a day than `FEED.notesPerDay`. */
  flooders: ReadonlySet<string>;
}

export function hiddenReason(c: Candidate, context: Context): HiddenReason | null {
  if (context.flooders.has(c.pubkey)) return "posts all day";
  if (c.people === 0) return "nobody yet";
  if (!c.known && (c.people < FEED.newcomer.minPeople || c.support < FEED.newcomerWeight)) return "unknown author";
  const first = c.textKey === null ? undefined : context.firstOfText.get(c.textKey);
  if (first !== undefined && first !== c.id) return "repeated text";
  const { minWeight, perApproval } = FEED.reports;
  if (c.reports >= minWeight && c.approvals <= c.reports * perApproval) return "reported";
  if (c.labels?.spam) return "labelled spam";
  return null;
}

/** 1, or less for a note that people argue under more than they like it. */
function calm(c: Candidate): number {
  const { minCommenters, perApproval } = FEED.argument;
  if (c.commenters < minCommenters) return 1;
  return Math.min(1, ((c.approvals + 1) * perApproval) / c.commenters);
}

export function score(c: Candidate, now: number, decay: boolean): number {
  const { comment, repost, reaction } = TRENDING.points;
  const { voices } = c;
  let points =
    (comment * Math.sqrt(voices.comment) + repost * Math.sqrt(voices.repost) + reaction * Math.sqrt(voices.reaction)) * calm(c);
  if (decay) points *= ageDecay(c.createdAt, now);
  if (c.labels?.bait) points *= FEED.labels.bait;
  if (c.labels?.hostile) points *= FEED.labels.hostile;
  return Number.isFinite(points) ? points : 0;
}

/** One list, best first, from candidates that are not hidden. */
export function buildList(name: ListName, candidates: readonly Candidate[], now: number, size: number = FEED.listSize): string[] {
  const { windowSec, decay } = FEED.lists[name];
  const { maxPosts, decay: authorDecay, floor } = TRENDING.author;
  // Where points are equal, the newer one, and then by id, so that two passes
  // agree. Not by id alone: a low one can be made to order.
  const byPoints = (a: { points: number; c: Candidate }, b: { points: number; c: Candidate }) =>
    b.points - a.points || b.c.createdAt - a.c.createdAt || (a.c.id < b.c.id ? -1 : 1);

  const nthOfAuthor = new Map<string, number>();
  const ranked = candidates
    .filter((c) => c.createdAt >= now - windowSec)
    .map((c) => ({ c, points: score(c, now, decay) }))
    .filter(({ points }) => points > 0)
    .sort(byPoints)
    .flatMap(({ c, points }) => {
      const nth = nthOfAuthor.get(c.pubkey) ?? 0;
      nthOfAuthor.set(c.pubkey, nth + 1);
      return nth >= maxPosts ? [] : [{ c, points: points * ((1 - floor) * authorDecay ** nth + floor) }];
    })
    .sort(byPoints);

  const list: string[] = [];
  const stories = new Map<string, number>();
  let newcomers = 0;
  for (const { c } of ranked) {
    if (list.length >= size) break;
    const told = c.storyKey === null ? 0 : (stories.get(c.storyKey) ?? 0);
    if (told >= FEED.perStory) continue;
    if (!c.known) {
      // So many of the places so far, and always room for the first one.
      if (newcomers > 0 && (newcomers + 1) * FEED.newcomer.onePer > list.length + 1) continue;
      newcomers += 1;
    }
    if (c.storyKey !== null) stories.set(c.storyKey, told + 1);
    list.push(c.id);
  }
  return list;
}
