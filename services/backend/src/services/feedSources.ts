/**
 * Whose posts a space shows beside its members', or, in a space where members
 * don't post, in their place. A source need not be a member, so nothing that asks
 * about membership covers them.
 *
 * Someone banned from the space is left out of every list for as long as the ban
 * lasts. Their row stays: who fills the feed is the admins' decision, and a ban
 * that is lifted or over must not leave a gap for somebody to remember.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "../db/connection.js";
import { spaceFeedSources } from "../db/schema/members.js";
import { notBanned } from "./spaceStanding.js";

/** The feed sources of these spaces, by space. One without any is absent. */
export async function feedSourcesOf(spaceIds: string[]): Promise<Map<string, string[]>> {
  const bySpace = new Map<string, string[]>();
  if (spaceIds.length === 0) return bySpace;
  const rows = await db
    .select()
    .from(spaceFeedSources)
    .where(
      and(inArray(spaceFeedSources.spaceId, spaceIds), notBanned(spaceFeedSources.spaceId, spaceFeedSources.pubkey)),
    )
    .orderBy(asc(spaceFeedSources.addedAt), asc(spaceFeedSources.pubkey));
  for (const { spaceId, pubkey } of rows) {
    const list = bySpace.get(spaceId);
    if (list) list.push(pubkey);
    else bySpace.set(spaceId, [pubkey]);
  }
  return bySpace;
}

/** The feed sources of one space. */
export async function feedSourcesIn(spaceId: string): Promise<string[]> {
  return (await feedSourcesOf([spaceId])).get(spaceId) ?? [];
}

/** Is this person one of the space's feed sources, left out right now or not? */
export async function isFeedSource(spaceId: string, pubkey: string): Promise<boolean> {
  const rows = await db
    .select({ pubkey: spaceFeedSources.pubkey })
    .from(spaceFeedSources)
    .where(and(eq(spaceFeedSources.spaceId, spaceId), eq(spaceFeedSources.pubkey, pubkey)))
    .limit(1);
  return rows.length > 0;
}
