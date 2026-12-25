/**
 * Every 30 minutes: what trends, one list per kind of post. The points and the
 * choice are in lib/ranking/, what people did comes from services/engagement.ts.
 *
 * The lists go to two places: `app.trending_snapshots` for `/feeds/trending`,
 * and sorted sets in Redis for the music pages, which also have one per genre.
 */
import { sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { trendingSnapshots } from "../db/schema/feeds.js";
import { getRedis } from "../lib/redis.js";
import { nanoid } from "../lib/id.js";
import { isListedPublicMusic, isUnlisted } from "../lib/musicListing.js";
import { SEARCH_TYPE_KINDS } from "../lib/eventSearchDoc.js";
import { TRENDING } from "../lib/ranking/params.js";
import { selectTrending, type RankedPost } from "../lib/ranking/trending.js";
import { startLockedInterval } from "../lib/workerLock.js";
import { recordJobFailure } from "../lib/metrics/index.js";
import { readEngagement, readNewest } from "../services/engagement.js";
import { publicEventsById } from "../services/eventSearchIndex.js";
import type { PublicEvent } from "../services/publicEvents.js";
import { TRENDING_ALBUMS, TRENDING_TRACKS, trendingTracksOf } from "../services/trendingLists.js";

const TRACK = 31683;
const ALBUM = 33123;
const MUSIC_KINDS: readonly number[] = [TRACK, ALBUM];
/** Notes, articles, pictures and videos, and music. */
export const TRENDING_KINDS: readonly number[] = [...Object.values(SEARCH_TYPE_KINDS).flat(), ...MUSIC_KINDS];

/** The one window there is, as `trending_snapshots.period` names it. */
const PERIOD = "24h";
/** What the lists live for if this worker stops running. */
const LIST_TTL_S = 24 * 3600;

const MUSIC_LISTS: Record<number, string> = { [TRACK]: TRENDING_TRACKS, [ALBUM]: TRENDING_ALBUMS };
/** Which genre lists the last pass wrote: the next one has to clear them. */
const GENRE_LISTS = "trending:music:genre_lists";

/**
 * Leave out what is not for everybody. The points are worked out on event ids
 * alone; only here is each chosen post read and put to the public gate. A list
 * is chosen half as long again as it is kept, so there is something to move up.
 */
async function publicOnly(posts: RankedPost[]): Promise<{ post: RankedPost; event: PublicEvent }[]> {
  const events = await publicEventsById(posts.map((post) => post.eventId));
  return posts.flatMap((post) => {
    const event = events.get(post.eventId);
    if (!event) return [];
    const listed = MUSIC_KINDS.includes(post.kind) ? isListedPublicMusic(event.tags) : !isUnlisted(event.tags);
    return listed ? [{ post, event }] : [];
  });
}

/** One pass. Exported for tests and the dev seeder. */
export async function computeTrending(
  redis: ReturnType<typeof getRedis>,
  now = Math.floor(Date.now() / 1000),
): Promise<{ engaged: number; stored: number }> {
  const window = { since: now - TRENDING.windowHours * 3600, now };
  const engaged = await readEngagement(TRENDING_KINDS, window);
  const newest = await readNewest(TRENDING_KINDS, window);

  const lists = new Map<number, { post: RankedPost; event: PublicEvent }[]>();
  for (const kind of TRENDING_KINDS) {
    const ofKind = <T extends { kind: number }>(posts: T[]) => posts.filter((post) => post.kind === kind);
    const chosen = selectTrending(ofKind(engaged), ofKind(newest), now, TRENDING.listSize * 1.5);
    lists.set(kind, (await publicOnly(chosen)).slice(0, TRENDING.listSize));
  }

  const rows = [...lists.values()].flat().map(({ post }) => ({
    id: nanoid(16),
    period: PERIOD,
    kind: post.kind,
    eventId: post.eventId,
    score: post.score,
  }));
  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM app.trending_snapshots`);
    if (rows.length > 0) await tx.insert(trendingSnapshots).values(rows);
  });

  const sets = new Map<string, RankedPost[]>();
  for (const kind of MUSIC_KINDS) sets.set(MUSIC_LISTS[kind], lists.get(kind)!.map(({ post }) => post));
  for (const { post, event } of lists.get(TRACK)!) {
    const genre = event.tags.find((t) => t[0] === "genre")?.[1];
    if (!genre) continue;
    const key = trendingTracksOf(genre);
    sets.set(key, [...(sets.get(key) ?? []), post]);
  }
  const previous = await redis.smembers(GENRE_LISTS);
  // All at once: a reader never finds a list half written.
  const swap = redis.multi();
  swap.del(GENRE_LISTS, ...previous, ...sets.keys());
  for (const [key, posts] of sets) {
    if (posts.length === 0) continue;
    swap.zadd(key, ...posts.flatMap((post) => [post.score, post.eventId]));
    swap.expire(key, LIST_TTL_S);
    if (key.startsWith(trendingTracksOf(""))) swap.sadd(GENRE_LISTS, key);
  }
  swap.expire(GENRE_LISTS, LIST_TTL_S);
  await swap.exec();

  return { engaged: engaged.length, stored: rows.length };
}

export function startTrendingComputer(): { stop: () => void } {
  return startLockedInterval({
    name: "trendingComputer",
    intervalMs: 30 * 60 * 1000,
    task: async () => {
      try {
        await computeTrending(getRedis());
      } catch (err) {
        // The last lists stay up until the next pass, or their day is over.
        console.error("[trending] Failed to compute:", (err as Error).message);
        recordJobFailure("trendingComputer");
      }
    },
  });
}
