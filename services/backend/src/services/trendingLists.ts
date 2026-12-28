/**
 * The trending music lists: sorted sets of event ids in Redis, one for tracks,
 * one for albums, and one of tracks per genre. workers/trendingComputer.ts
 * writes them.
 */
import { isEngagedScore } from "../lib/ranking/trending.js";
import { getRedis } from "../lib/redis.js";

export const TRENDING_TRACKS = "trending:music:tracks";
export const TRENDING_ALBUMS = "trending:music:albums";
export const trendingTracksOf = (genre: string) => `${TRENDING_TRACKS}:genre:${genre.toLowerCase()}`;

export interface Listed {
  eventId: string;
  score: number;
  /** False for one that is only listed because it is new. */
  engaged: boolean;
}

export const listed = (eventId: string, score: number): Listed => ({
  eventId,
  score,
  engaged: isEngagedScore(score),
});

/** A page of a list, best first. */
export async function readTrendingList(list: string, offset: number, limit: number): Promise<Listed[]> {
  const flat = await getRedis().zrevrange(list, offset, offset + limit - 1, "WITHSCORES");
  return flat.flatMap((id, i) => (i % 2 === 0 ? [listed(id, Number(flat[i + 1]))] : []));
}
