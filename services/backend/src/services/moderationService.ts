/**
 * What a space's moderators can do to someone (docs/MODERATION.md):
 *
 *   mute   they stay and read, but post nothing and are silent in voice, in
 *          the whole space or in one channel, until it ends;
 *   kick   they are out, and may come back;
 *   ban    they are out and can't come back, until it ends or is lifted.
 *
 * The rows here are what everything else reads: the relay refuses posts and
 * reads from them (services/relay/src/db/membership_source.rs), REST through
 * permissionService and spaceStanding.ts, voice through voiceModeration.ts.
 * Callers check the actor's permission and rank first (routes/moderation.ts).
 */
import { and, asc, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { nanoid } from "../lib/id.js";
import { db } from "../db/connection.js";
import { bans, timedMutes } from "../db/schema/moderation.js";
import { memberRoles, spaceMembers } from "../db/schema/members.js";
import { spaceRoles } from "../db/schema/permissions.js";
import { refreshMemberCount, takeTurn, type Executor } from "./membershipService.js";
import { logSpaceAudit } from "./auditLog.js";
import { activeBan, activeBanOf, nowSeconds, type BanRow, type MuteRow } from "./spaceStanding.js";
import { spaceReportService } from "./spaceReportService.js";
import { voiceModeration } from "./voiceModeration.js";

export interface BanParams {
  pubkey: string;
  reason?: string;
  bannedBy: string;
  /** Unix seconds; absent = until lifted. */
  expiresAt?: number;
}

export interface MuteParams {
  pubkey: string;
  reason?: string;
  mutedBy: string;
  durationSeconds: number;
  /** Absent = the whole space. */
  channelId?: string;
}

/**
 * Take someone out of the space, in both places a membership can live: the
 * backend's table and the relay's own group of the same id. Whether they were
 * in either.
 */
async function removeMembership(tx: Executor, spaceId: string, pubkey: string): Promise<boolean> {
  const removed = await tx
    .delete(spaceMembers)
    .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.pubkey, pubkey)))
    .returning({ pubkey: spaceMembers.pubkey });
  if (removed.length > 0) await refreshMemberCount(tx, spaceId);
  await tx.execute(sql`DELETE FROM relay.group_roles WHERE group_id = ${spaceId} AND pubkey = ${pubkey}`);
  const native = (await tx.execute(
    sql`DELETE FROM relay.group_members WHERE group_id = ${spaceId} AND pubkey = ${pubkey} RETURNING pubkey`,
  )) as unknown as unknown[];
  return removed.length > 0 || native.length > 0;
}

/** The names of the roles they held, removed. The default role isn't one worth
 *  naming: every member has it. */
async function stripRoles(tx: Executor, spaceId: string, pubkey: string): Promise<string[]> {
  const held = await tx
    .select({ name: spaceRoles.name, isDefault: spaceRoles.isDefault })
    .from(memberRoles)
    .innerJoin(spaceRoles, and(eq(spaceRoles.id, memberRoles.roleId), eq(spaceRoles.spaceId, memberRoles.spaceId)))
    .where(and(eq(memberRoles.spaceId, spaceId), eq(memberRoles.pubkey, pubkey)))
    .orderBy(asc(spaceRoles.position));
  await tx.delete(memberRoles).where(and(eq(memberRoles.spaceId, spaceId), eq(memberRoles.pubkey, pubkey)));
  return held.filter((r) => !r.isDefault).map((r) => r.name);
}

export const moderationService = {
  /**
   * Ban someone, member or not. A second ban replaces the first, so it can be
   * made longer or shorter. Their roles go too: once the ban is over they come
   * back as anyone would, not as the moderator they were.
   */
  async banMember(spaceId: string, params: BanParams): Promise<BanRow> {
    const ban = await db.transaction(async (tx) => {
      await takeTurn(tx, spaceId, params.pubkey);
      const [previous] = await tx
        .select({ expiresAt: bans.expiresAt })
        .from(bans)
        .where(and(eq(bans.spaceId, spaceId), eq(bans.pubkey, params.pubkey), activeBan()))
        .limit(1);
      const values = {
        reason: params.reason ?? null,
        bannedBy: params.bannedBy,
        expiresAt: params.expiresAt ?? null,
      };
      const [row] = await tx
        .insert(bans)
        .values({ id: nanoid(12), spaceId, pubkey: params.pubkey, ...values })
        .onConflictDoUpdate({ target: [bans.spaceId, bans.pubkey], set: { ...values, createdAt: sql`now()` } })
        .returning();
      await removeMembership(tx, spaceId, params.pubkey);
      const rolesRemoved = await stripRoles(tx, spaceId, params.pubkey);
      await logSpaceAudit(
        {
          spaceId,
          actor: params.bannedBy,
          action: "ban",
          target: params.pubkey,
          details: {
            reason: params.reason,
            expiresAt: params.expiresAt,
            changed: previous ? true : undefined,
            rolesRemoved: rolesRemoved.length > 0 ? rolesRemoved : undefined,
          },
        },
        tx,
      );
      await spaceReportService.settleAbout(tx, spaceId, params.pubkey, "banned", params.bannedBy);
      return row;
    });
    voiceModeration.removeFromSpace(spaceId, params.pubkey);
    return ban;
  },

  /** Lift a ban; false when there was none. They are not put back: they join
   *  again like anyone. Who may lift it is the route's question. */
  async unbanMember(spaceId: string, pubkey: string, actorPubkey: string): Promise<boolean> {
    const [lifted] = await db
      .delete(bans)
      .where(and(eq(bans.spaceId, spaceId), eq(bans.pubkey, pubkey)))
      .returning({ expiresAt: bans.expiresAt });
    // One that had already run out is gone either way; lifting it is no action.
    if (!lifted || (lifted.expiresAt !== null && lifted.expiresAt <= nowSeconds())) return false;
    await logSpaceAudit({ spaceId, actor: actorPubkey, action: "unban", target: pubkey });
    return true;
  },

  /** Active bans, newest first. */
  async listBans(spaceId: string): Promise<BanRow[]> {
    return db
      .select()
      .from(bans)
      .where(and(eq(bans.spaceId, spaceId), activeBan()))
      .orderBy(desc(bans.createdAt));
  },

  /** Mute a member. One mute per person and place: a second one replaces the
   *  first, so it can be made longer or shorter. */
  async muteMember(spaceId: string, params: MuteParams): Promise<MuteRow> {
    const expiresAt = nowSeconds() + params.durationSeconds;
    const mute = await db.transaction(async (tx) => {
      const replaced = await tx
        .delete(timedMutes)
        .where(
          and(
            eq(timedMutes.spaceId, spaceId),
            eq(timedMutes.pubkey, params.pubkey),
            params.channelId ? eq(timedMutes.channelId, params.channelId) : isNull(timedMutes.channelId),
          ),
        )
        .returning({ expiresAt: timedMutes.expiresAt });
      const [row] = await tx
        .insert(timedMutes)
        .values({
          id: nanoid(12),
          spaceId,
          pubkey: params.pubkey,
          channelId: params.channelId ?? null,
          reason: params.reason ?? null,
          mutedBy: params.mutedBy,
          expiresAt,
        })
        .returning();
      await logSpaceAudit(
        {
          spaceId,
          actor: params.mutedBy,
          action: "mute",
          target: params.pubkey,
          details: {
            durationSeconds: params.durationSeconds,
            expiresAt,
            channelId: params.channelId,
            reason: params.reason,
            changed: replaced.some((m) => m.expiresAt > nowSeconds()) ? true : undefined,
          },
        },
        tx,
      );
      return row;
    });
    voiceModeration.applySpeaking(spaceId, params.pubkey);
    return mute;
  },

  /** One mute, ended or not. Scoped to the space: a mute id alone must not
   *  reach another space's mute (the id is guessable / leakable). */
  async getMute(spaceId: string, muteId: string): Promise<MuteRow | null> {
    const [mute] = await db
      .select()
      .from(timedMutes)
      .where(and(eq(timedMutes.spaceId, spaceId), eq(timedMutes.id, muteId)))
      .limit(1);
    return mute ?? null;
  },

  /** Lift one mute, scoped to the space like {@link getMute}. Whether there
   *  was one. Who may is the route's question. */
  async unmuteMember(spaceId: string, muteId: string, actorPubkey: string): Promise<boolean> {
    const [lifted] = await db
      .delete(timedMutes)
      .where(and(eq(timedMutes.spaceId, spaceId), eq(timedMutes.id, muteId)))
      .returning();
    if (!lifted) return false;
    // One that had already run out is gone either way; lifting it is no action.
    if (lifted.expiresAt > nowSeconds()) {
      await logSpaceAudit({
        spaceId,
        actor: actorPubkey,
        action: "unmute",
        target: lifted.pubkey,
        details: lifted.channelId ? { channelId: lifted.channelId } : undefined,
      });
    }
    voiceModeration.applySpeaking(spaceId, lifted.pubkey);
    return true;
  },

  /** Active mutes, the ones ending last first. */
  async listMutes(spaceId: string): Promise<MuteRow[]> {
    return db
      .select()
      .from(timedMutes)
      .where(and(eq(timedMutes.spaceId, spaceId), gt(timedMutes.expiresAt, nowSeconds())))
      .orderBy(desc(timedMutes.expiresAt));
  },

  /**
   * Kick a member (remove without banning). Whether they were in.
   *
   * Their roles go with it, as when someone leaves or is banned. In an open
   * space a kicked person walks back in on their own, and must not come back as
   * the moderator they were. The log names the roles, for a kick that was a
   * mistake.
   */
  async kickMember(spaceId: string, pubkey: string, actorPubkey: string, reason?: string): Promise<boolean> {
    const removed = await db.transaction(async (tx) => {
      // In a ban's order (membership, then roles): the other way round, a ban
      // and a kick of one person at the same moment would wait for each other.
      const wasIn = await removeMembership(tx, spaceId, pubkey);
      const rolesRemoved = await stripRoles(tx, spaceId, pubkey);
      if (!wasIn) return false;
      const details = { reason, rolesRemoved: rolesRemoved.length > 0 ? rolesRemoved : undefined };
      await logSpaceAudit({ spaceId, actor: actorPubkey, action: "kick", target: pubkey, details }, tx);
      await spaceReportService.settleAbout(tx, spaceId, pubkey, "kicked", actorPubkey);
      return true;
    });
    voiceModeration.removeFromSpace(spaceId, pubkey);
    return removed;
  },

  /** Check if a pubkey is banned from a space */
  async isBanned(spaceId: string, pubkey: string): Promise<boolean> {
    return (await activeBanOf(spaceId, pubkey)) !== null;
  },
};
