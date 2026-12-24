import { db } from "../db/connection.js";
import { trendingSnapshots } from "../db/schema/feeds.js";
import { desc, inArray, sql } from "drizzle-orm";
import { getRedis } from "../lib/redis.js";
import { publicEventsById } from "./eventSearchIndex.js";
import type { PublicEvent } from "./publicEvents.js";
import { suspensionService } from "./suspensionService.js";
import { listed, readTrendingList, trendingTracksOf, type Listed } from "./trendingLists.js";

/** A viewer's cached feed: a sorted set of event ids, kept for an hour. */
const personalizedFeedKey = (pubkey: string) => `personalized:${pubkey}:feed`;

/** Keys looked at per SCAN step when an event has to leave every cached feed. */
const FEED_SCAN_COUNT = 500;

/** Ids the next pass over the cached feeds will remove, and that pass. */
const waitingIds = new Set<string>();
let waitingPass: Promise<void> | null = null;
let lastPass: Promise<void> = Promise.resolve();

/** One pass: nothing indexes the caches by event, so they are found with SCAN
 *  (cursor steps of FEED_SCAN_COUNT keys, never KEYS). */
async function clearCachedFeeds(eventIds: string[]): Promise<void> {
  const redis = getRedis();
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", personalizedFeedKey("*"), "COUNT", FEED_SCAN_COUNT);
    cursor = next;
    if (keys.length === 0) continue;
    const pipeline = redis.pipeline();
    for (const key of keys) pipeline.zrem(key, ...eventIds);
    await pipeline.exec();
  } while (cursor !== "0");
}

/** Drop trending entries authored by a suspended account (one lookup, and
 *  none at all while nobody is suspended). */
async function withoutSuspendedEvents<T extends { eventId: string }>(items: T[]): Promise<T[]> {
  const suspended = await suspensionService.suspendedSet();
  if (suspended.size === 0 || items.length === 0) return items;
  const rows = (await db.execute(
    sql`SELECT id, pubkey FROM relay.events WHERE id IN (${sql.join(items.map((i) => sql`${i.eventId}`), sql`, `)})`,
  )) as unknown as { id: string; pubkey: string }[];
  const hidden = new Set(rows.filter((r) => suspended.has(r.pubkey)).map((r) => r.id));
  return hidden.size === 0 ? items : items.filter((i) => !hidden.has(i.eventId));
}

export interface TrendingItem extends Listed {
  kind: number;
  event: PublicEvent;
}

export const feedService = {
  /**
   * What trends now (workers/trendingComputer.ts), best first, each with its
   * event. The lists are up to half an hour old, so every event is read again
   * through the public gate: one that was deleted, replaced or made private
   * since, or whose author is suspended, is left out.
   */
  async getTrending(params: { kinds?: readonly number[]; limit: number; genre?: string }): Promise<TrendingItem[]> {
    const { kinds, limit, genre } = params;
    let items: Listed[];
    if (genre && (!kinds || kinds.includes(31683))) {
      items = await readTrendingList(trendingTracksOf(genre), 0, limit);
    } else {
      const rows = await db
        .select({ eventId: trendingSnapshots.eventId, score: trendingSnapshots.score })
        .from(trendingSnapshots)
        .where(kinds && inArray(trendingSnapshots.kind, [...kinds]))
        .orderBy(desc(trendingSnapshots.score))
        .limit(limit);
      items = rows.map((row) => listed(row.eventId, row.score));
    }
    const events = await publicEventsById(items.map((item) => item.eventId));
    return items.flatMap((item) => {
      const event = events.get(item.eventId);
      return event ? [{ ...item, kind: event.kind, event }] : [];
    });
  },

  async getPersonalized(pubkey: string, params: { page: number; pageSize: number }) {
    const redis = getRedis();
    const cacheKey = personalizedFeedKey(pubkey);

    // Check Redis cache
    const cached = await redis.zrevrange(cacheKey, 0, -1, "WITHSCORES");
    if (cached.length > 0) {
      const start = (params.page - 1) * params.pageSize;
      const items: { eventId: string; score: number }[] = [];
      for (let i = 0; i < cached.length; i += 2) {
        items.push({ eventId: cached[i], score: parseFloat(cached[i + 1]) });
      }
      return withoutSuspendedEvents(items.slice(start, start + params.pageSize));
    }

    // Get user's follow list (kind:3 event) -- tags are JSONB in relay schema
    const follows = new Set<string>();
    try {
      const tagsRows = (await db.execute(
        sql`SELECT tags FROM relay.events WHERE pubkey = ${pubkey} AND kind = 3 ORDER BY created_at DESC LIMIT 1`,
      )) as unknown as { tags: string[][] }[];
      if (tagsRows.length > 0 && Array.isArray(tagsRows[0].tags)) {
        for (const tag of tagsRows[0].tags) {
          if (tag[0] === "p" && tag[1]) follows.add(tag[1]);
        }
      }
    } catch {
      // ignore parse errors
    }

    // Get user's mute list (kind:10000)
    const muted = new Set<string>();
    try {
      const muteRows = (await db.execute(
        sql`SELECT tags FROM relay.events WHERE pubkey = ${pubkey} AND kind = 10000 ORDER BY created_at DESC LIMIT 1`,
      )) as unknown as { tags: string[][] }[];
      if (muteRows.length > 0 && Array.isArray(muteRows[0].tags)) {
        for (const tag of muteRows[0].tags) {
          if (tag[0] === "p" && tag[1]) muted.add(tag[1]);
        }
      }
    } catch {
      // ignore
    }

    const trending = await db.select().from(trendingSnapshots).orderBy(desc(trendingSnapshots.score)).limit(200);

    // Batch fetch all pubkeys in one query instead of N individual queries
    const trendingIds = trending.map((t) => t.eventId);
    const pubkeyRows = trendingIds.length > 0
      ? ((await db.execute(
          sql`SELECT id, pubkey FROM relay.events WHERE id IN (${sql.join(trendingIds.map((id) => sql`${id}`), sql`, `)})`,
        )) as unknown as { id: string; pubkey: string }[])
      : [];
    const pubkeyMap = new Map(pubkeyRows.map((r) => [r.id, r.pubkey]));

    // Score and filter
    const suspended = await suspensionService.suspendedSet();
    const scored: { eventId: string; score: number }[] = [];
    for (const item of trending) {
      const author = pubkeyMap.get(item.eventId);
      if (!author || suspended.has(author)) continue;

      // Filter muted
      if (muted.has(author)) continue;

      // Boost followed authors
      let boost = 1;
      if (follows.has(author)) boost = 6;

      scored.push({ eventId: item.eventId, score: item.score * boost });
    }

    // Sort by score
    scored.sort((a, b) => b.score - a.score);

    // Cache in Redis with 1hr TTL
    if (scored.length > 0) {
      const pipeline = redis.pipeline();
      pipeline.del(cacheKey);
      for (const item of scored) {
        pipeline.zadd(cacheKey, item.score, item.eventId);
      }
      pipeline.expire(cacheKey, 3600);
      await pipeline.exec();
    }

    // Paginate
    const start = (params.page - 1) * params.pageSize;
    return scored.slice(start, start + params.pageSize);
  },

  /**
   * Take events out of the trending snapshots now, without waiting for the
   * next recompute (trendingComputer rewrites a period every 30 minutes).
   */
  async removeFromTrending(eventIds: string[]): Promise<void> {
    if (eventIds.length === 0) return;
    await db.delete(trendingSnapshots).where(inArray(trendingSnapshots.eventId, eventIds));
  },

  /**
   * Take events out of every viewer's cached feed now, without waiting for the
   * caches to run out (an hour). Resolves once a pass that covers `eventIds`
   * is through. At most one pass runs at a time: deletions that arrive during
   * it share the next one, so a burst of them costs two walks of the keyspace,
   * not one each.
   */
  removeFromPersonalizedFeeds(eventIds: string[]): Promise<void> {
    if (eventIds.length === 0) return Promise.resolve();
    for (const id of eventIds) waitingIds.add(id);
    if (!waitingPass) {
      waitingPass = lastPass
        .catch(() => undefined)
        .then(() => {
          const ids = [...waitingIds];
          waitingIds.clear();
          waitingPass = null;
          return clearCachedFeeds(ids);
        });
      lastPass = waitingPass;
    }
    return waitingPass;
  },
};
