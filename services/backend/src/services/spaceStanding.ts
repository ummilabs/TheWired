/**
 * Where someone stands with a space's moderators right now: banned, muted, or
 * neither. Reads only; moderationService.ts writes. An ended ban or mute counts
 * for nothing everywhere, whether or not its row is still there.
 */
import { and, desc, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db/connection.js";
import { bans, timedMutes } from "../db/schema/moderation.js";
import type { Executor } from "./membershipService.js";

export type BanRow = typeof bans.$inferSelect;
export type MuteRow = typeof timedMutes.$inferSelect;

export const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Condition on `app.bans`: not over yet. */
export const activeBan = (now = nowSeconds()) => or(isNull(bans.expiresAt), gt(bans.expiresAt, now));

/**
 * SQL: `pubkey` has no active ban in the space `spaceId` (columns or values).
 * For queries that read membership from `app.space_members`: whatever row is
 * still there, a ban counts for more.
 */
export function notBanned(spaceId: unknown, pubkey: unknown): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM app.bans ban WHERE ban.space_id = ${spaceId} AND ban.pubkey = ${pubkey}
    AND (ban.expires_at IS NULL OR ban.expires_at > EXTRACT(EPOCH FROM now())))`;
}

/** The active ban on someone, if any. */
export async function activeBanOf(spaceId: string, pubkey: string, exec: Executor = db): Promise<BanRow | null> {
  const [row] = await exec
    .select()
    .from(bans)
    .where(and(eq(bans.spaceId, spaceId), eq(bans.pubkey, pubkey), activeBan()))
    .limit(1);
  return row ?? null;
}

/** Which of these people are banned from the space right now? */
export async function bannedAmong(spaceId: string, pubkeys: string[]): Promise<string[]> {
  if (pubkeys.length === 0) return [];
  const rows = await db
    .select({ pubkey: bans.pubkey })
    .from(bans)
    .where(and(eq(bans.spaceId, spaceId), inArray(bans.pubkey, pubkeys), activeBan()));
  return rows.map((r) => r.pubkey);
}

/** Every active mute on someone: the whole-space one and per-channel ones. */
export async function activeMutesOf(spaceId: string, pubkey: string, exec: Executor = db): Promise<MuteRow[]> {
  return exec
    .select()
    .from(timedMutes)
    .where(and(eq(timedMutes.spaceId, spaceId), eq(timedMutes.pubkey, pubkey), gt(timedMutes.expiresAt, nowSeconds())))
    .orderBy(desc(timedMutes.expiresAt));
}

/** Which of these mutes covers `channelId` (or the space, when absent)? The
 *  whole-space one first. */
export function covering(mutes: MuteRow[], channelId?: string): MuteRow | null {
  return (
    mutes.find((m) => m.channelId === null) ??
    mutes.find((m) => channelId !== undefined && m.channelId === channelId) ??
    null
  );
}
