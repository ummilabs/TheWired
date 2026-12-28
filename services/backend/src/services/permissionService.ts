import { db } from "../db/connection.js";
import { memberRoles, spaceMembers } from "../db/schema/members.js";
import { spaceRoles } from "../db/schema/permissions.js";
import { spaces } from "../db/schema/spaces.js";
import { eq, and } from "drizzle-orm";
import { can, loadOneSpaceAccess } from "./channelAccess.js";
import { roleService } from "./roleService.js";
import { refreshMemberCount, type Executor } from "./membershipService.js";
import { activeBanOf, activeMutesOf, covering } from "./spaceStanding.js";

/** What a muted member keeps: seeing the space and listening in voice. The
 *  rest goes, moderation powers included, or a muted moderator would lift
 *  their own mute. */
const KEPT_WHILE_MUTED: ReadonlySet<string> = new Set(["VIEW_CHANNEL", "READ_MESSAGE_HISTORY", "CONNECT"]);

export const permissionService = {
  async check(
    spaceId: string,
    pubkey: string,
    permission: string,
    channelId?: string,
  ): Promise<{ allowed: boolean; reason?: string }> {
    // Check bans first — auto-deny ALL permissions if banned
    if (await activeBanOf(spaceId, pubkey)) {
      return { allowed: false, reason: "Banned" };
    }

    if (!KEPT_WHILE_MUTED.has(permission)) {
      const mute = covering(await activeMutesOf(spaceId, pubkey), channelId);
      if (mute) return { allowed: false, reason: mute.channelId ? "Muted in channel" : "Muted" };
    }

    // Permissions require current membership. Being removed takes the roles
    // too, but nothing stops a member_roles row from being planted — so roles
    // alone must grant nothing. The creator is auto-recovered below (legacy
    // spaces / failed registerSpace).
    const [membership] = await db
      .select({ pubkey: spaceMembers.pubkey })
      .from(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.pubkey, pubkey)))
      .limit(1);
    if (!membership) {
      const [space] = await db.select({ creatorPubkey: spaces.creatorPubkey }).from(spaces).where(eq(spaces.id, spaceId)).limit(1);
      if (space?.creatorPubkey !== pubkey) return { allowed: false, reason: "Not a member" };
      const readded = await db
        .insert(spaceMembers)
        .values({ spaceId, pubkey })
        .onConflictDoNothing()
        .returning({ pubkey: spaceMembers.pubkey });
      if (readded.length > 0) await refreshMemberCount(db, spaceId);
    }

    // Roles, grants and overrides for this permission (and channel), in a
    // constant number of queries. The order is in channelAccess.ts.
    const access = await loadOneSpaceAccess(spaceId, pubkey, {
      permission,
      channelId,
      // The creator is recovered to the Admin role below instead.
      creatorIsAdmin: false,
    });

    if (!access.holdsRoles) {
      // Auto-recover: if this user is the space creator but has no roles,
      // seed roles and assign admin (handles registerSpace failures / old spaces)
      try {
        const [space] = await db.select().from(spaces).where(eq(spaces.id, spaceId)).limit(1);
        if (space?.creatorPubkey === pubkey) {
          const readded = await db
            .insert(spaceMembers)
            .values({ spaceId, pubkey })
            .onConflictDoNothing()
            .returning({ pubkey: spaceMembers.pubkey });
          if (readded.length > 0) await refreshMemberCount(db, spaceId);
          const existingRoles = await db.select().from(spaceRoles).where(eq(spaceRoles.spaceId, spaceId));
          if (existingRoles.length === 0) {
            await roleService.seedDefaultRoles(spaceId, pubkey);
          } else {
            const adminRole = existingRoles.find((r) => r.isAdmin);
            if (adminRole) {
              await db.insert(memberRoles).values({ spaceId, pubkey, roleId: adminRole.id }).onConflictDoNothing();
            }
          }
          // Retry after auto-recovery (only once — roles should exist now)
          const retryRoles = await db
            .select({ roleId: memberRoles.roleId })
            .from(memberRoles)
            .where(and(eq(memberRoles.spaceId, spaceId), eq(memberRoles.pubkey, pubkey)));
          if (retryRoles.length > 0) {
            return this.check(spaceId, pubkey, permission, channelId);
          }
        }
      } catch {
        // Auto-recovery failed (e.g., space doesn't exist in DB) — fall through
      }
      // Any other member without a role: judged as the default one below.
    }

    if (access.admin) return { allowed: true, reason: "Admin role" };
    if (can(access, permission, channelId)) return { allowed: true };
    if (channelId && can(access, permission)) {
      return { allowed: false, reason: "Denied by channel override" };
    }
    return { allowed: false, reason: "No permission" };
  },

  /** Check role hierarchy — returns true if actor outranks target.
   *  Lower position = higher rank. Only the space creator can moderate other admins. */
  async checkHierarchy(
    spaceId: string,
    actorPubkey: string,
    targetPubkey: string,
    exec: Executor = db,
  ): Promise<{ allowed: boolean; reason?: string }> {
    if (actorPubkey === targetPubkey) {
      return { allowed: false, reason: "Cannot moderate yourself" };
    }

    // Get actor's roles with positions
    const actorRoleRows = await exec
      .select({ roleId: memberRoles.roleId })
      .from(memberRoles)
      .where(and(eq(memberRoles.spaceId, spaceId), eq(memberRoles.pubkey, actorPubkey)));

    let actorBestPosition = Infinity;
    let actorIsAdmin = false;
    for (const { roleId } of actorRoleRows) {
      const [role] = await exec
        .select()
        .from(spaceRoles)
        .where(and(eq(spaceRoles.id, roleId), eq(spaceRoles.spaceId, spaceId)))
        .limit(1);
      if (role) {
        if (role.position < actorBestPosition) actorBestPosition = role.position;
        if (role.isAdmin) actorIsAdmin = true;
      }
    }

    // Get target's roles with positions
    const targetRoleRows = await exec
      .select({ roleId: memberRoles.roleId })
      .from(memberRoles)
      .where(and(eq(memberRoles.spaceId, spaceId), eq(memberRoles.pubkey, targetPubkey)));

    let targetBestPosition = Infinity;
    let targetIsAdmin = false;
    for (const { roleId } of targetRoleRows) {
      const [role] = await exec
        .select()
        .from(spaceRoles)
        .where(and(eq(spaceRoles.id, roleId), eq(spaceRoles.spaceId, spaceId)))
        .limit(1);
      if (role) {
        if (role.position < targetBestPosition) targetBestPosition = role.position;
        if (role.isAdmin) targetIsAdmin = true;
      }
    }

    // The creator is the owner: they outrank every role (so they can moderate
    // other admins), and nobody moderates them. Resolved here rather than at
    // each call site so ban / mute / kick and both clients agree.
    const [space] = await exec
      .select({ creatorPubkey: spaces.creatorPubkey })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .limit(1);
    if (space?.creatorPubkey) {
      if (space.creatorPubkey === targetPubkey) {
        return { allowed: false, reason: "Cannot moderate the space creator" };
      }
      if (space.creatorPubkey === actorPubkey) return { allowed: true };
    }

    // Admin vs admin: equal rank, so neither may act on the other.
    if (targetIsAdmin && !actorIsAdmin) {
      return { allowed: false, reason: "Cannot moderate an admin" };
    }

    // Actor must have a strictly lower position number (= higher rank) than target
    if (actorBestPosition >= targetBestPosition) {
      return { allowed: false, reason: "Cannot moderate a user with equal or higher role" };
    }

    return { allowed: true };
  },
};
