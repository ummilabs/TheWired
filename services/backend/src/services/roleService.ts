import { nanoid } from "../lib/id.js";
import { db } from "../db/connection.js";
import { spaceRoles, rolePermissions, channelOverrides } from "../db/schema/permissions.js";
import { memberRoles, spaceMembers } from "../db/schema/members.js";
import { spaces } from "../db/schema/spaces.js";
import { eq, and, asc, gte, inArray, sql } from "drizzle-orm";
import { loadOneSpaceAccess, resolvedChannelLists } from "./channelAccess.js";
import { isMember, takeTurn, type Executor } from "./membershipService.js";
import { notBanned } from "./spaceStanding.js";
import { MAX_ORDERED_ITEMS } from "../lib/validation.js";

/** The full permission set an admin role grants (admins bypass per-permission checks). */
const ADMIN_PERMISSIONS = [
  "SEND_MESSAGES", "MANAGE_MESSAGES", "PIN_MESSAGES", "EMBED_LINKS",
  "ATTACH_FILES", "ADD_REACTIONS", "MENTION_EVERYONE",
  "CONNECT", "SPEAK", "VIDEO", "SCREEN_SHARE",
  "VIEW_CHANNEL", "READ_MESSAGE_HISTORY", "MANAGE_CHANNELS",
  "MANAGE_MEMBERS", "MANAGE_ROLES", "CREATE_INVITES", "MANAGE_INVITES",
  "BAN_MEMBERS", "MUTE_MEMBERS", "MANAGE_SPACE", "VIEW_ANALYTICS",
] as const;

/** Every permission name the backend knows; anything else is rejected at the API. */
export const KNOWN_PERMISSIONS: readonly string[] = ADMIN_PERMISSIONS;

interface CreateRoleParams {
  name: string;
  color?: string;
  permissions: string[];
  isAdmin?: boolean;
}

interface UpdateRoleParams {
  name?: string;
  color?: string;
  permissions?: string[];
}

const DEFAULT_MEMBER_PERMISSIONS = [
  "SEND_MESSAGES", "CREATE_INVITES", "EMBED_LINKS", "ATTACH_FILES",
  "ADD_REACTIONS", "CONNECT", "SPEAK", "VIDEO", "SCREEN_SHARE",
  "VIEW_CHANNEL", "READ_MESSAGE_HISTORY",
];

/** The space has as many roles as one order takes. Answered as it is by the
 *  app's error handler. */
export class RoleLimitError extends Error {
  readonly statusCode = 400;
  readonly code = "ROLE_LIMIT";
  constructor() {
    super(`A space can have at most ${MAX_ORDERED_ITEMS} roles`);
  }
}

/** One change to a space's role order at a time, until the transaction ends. */
async function lockRoleOrder(tx: Executor, spaceId: string): Promise<void> {
  await tx.select({ id: spaces.id }).from(spaces).where(eq(spaces.id, spaceId)).for("no key update");
}

/**
 * In-memory lock to serialize concurrent seedDefaultRoles calls for the same space.
 * Prevents the TOCTOU race where multiple requests all see 0 roles and all insert.
 */
const seedLocks = new Map<string, Promise<void>>();

export const roleService = {
  /** List roles for a space, auto-seeding defaults if empty */
  async listRoles(spaceId: string) {
    let roles = await db
      .select()
      .from(spaceRoles)
      .where(eq(spaceRoles.spaceId, spaceId))
      .orderBy(asc(spaceRoles.position));

    if (roles.length === 0) {
      // Auto-seed roles if the space exists but has no roles yet
      // (handles cases where registerSpace() failed or old spaces)
      try {
        const [space] = await db.select().from(spaces).where(eq(spaces.id, spaceId)).limit(1);
        if (space?.creatorPubkey) {
          await this.seedDefaultRoles(spaceId, space.creatorPubkey);
          // Re-query after seeding
          roles = await db
            .select()
            .from(spaceRoles)
            .where(eq(spaceRoles.spaceId, spaceId))
            .orderBy(asc(spaceRoles.position));
        }
      } catch {
        // Space doesn't exist in DB — can't seed
      }
      if (roles.length === 0) return [];
    }

    // Attach permissions to each role — one batched query instead of one per role (#105).
    const roleIds = roles.map((r) => r.id);
    const permRows = roleIds.length
      ? await db.select().from(rolePermissions).where(inArray(rolePermissions.roleId, roleIds))
      : [];
    const permsByRole = new Map<string, string[]>();
    for (const pr of permRows) {
      const arr = permsByRole.get(pr.roleId);
      if (arr) arr.push(pr.permission);
      else permsByRole.set(pr.roleId, [pr.permission]);
    }
    return roles.map((role) => ({ ...role, permissions: permsByRole.get(role.id) ?? [] }));
  },

  /**
   * Create a role, ranked below every other one but above the default role,
   * which always stays last: everyone holds that one, so a role under it would
   * outrank nobody (permissionService.checkHierarchy) and its holders could
   * moderate no ordinary member.
   */
  async createRole(spaceId: string, params: CreateRoleParams) {
    const id = nanoid(12);
    const role = await db.transaction(async (tx) => {
      await lockRoleOrder(tx, spaceId);
      const existing = await tx
        .select({ position: spaceRoles.position, isDefault: spaceRoles.isDefault })
        .from(spaceRoles)
        .where(eq(spaceRoles.spaceId, spaceId));
      if (existing.length >= MAX_ORDERED_ITEMS) throw new RoleLimitError();
      const position =
        existing.find((r) => r.isDefault)?.position ?? Math.max(-1, ...existing.map((r) => r.position)) + 1;
      await tx
        .update(spaceRoles)
        .set({ position: sql`${spaceRoles.position} + 1` })
        .where(and(eq(spaceRoles.spaceId, spaceId), gte(spaceRoles.position, position)));
      const [created] = await tx
        .insert(spaceRoles)
        .values({
          id,
          spaceId,
          name: params.name,
          position,
          color: params.color,
          isDefault: false,
          isAdmin: params.isAdmin ?? false,
        })
        .returning();
      if (params.permissions.length > 0) {
        await tx.insert(rolePermissions).values(params.permissions.map((p) => ({ roleId: id, permission: p })));
      }
      return created;
    });

    return { ...role, permissions: params.permissions };
  },

  /** Update a role. Scoped to (spaceId, roleId): a role id from another space is
   *  rejected BEFORE the destructive rolePermissions delete/reinsert, closing the
   *  cross-space role/permission-rewrite IDOR (#15). */
  async updateRole(spaceId: string, roleId: string, params: UpdateRoleParams) {
    const [owned] = await db
      .select()
      .from(spaceRoles)
      .where(and(eq(spaceRoles.id, roleId), eq(spaceRoles.spaceId, spaceId)))
      .limit(1);
    if (!owned) throw new Error("Role not found");

    const updates: Record<string, unknown> = {};
    if (params.name !== undefined) updates.name = params.name;
    if (params.color !== undefined) updates.color = params.color;

    if (Object.keys(updates).length > 0) {
      await db.update(spaceRoles).set(updates).where(and(eq(spaceRoles.id, roleId), eq(spaceRoles.spaceId, spaceId)));
    }

    // Replace permissions if provided (role↔space binding already verified above)
    if (params.permissions !== undefined) {
      await db.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId));
      if (params.permissions.length > 0) {
        await db.insert(rolePermissions).values(
          params.permissions.map((p) => ({ roleId, permission: p })),
        );
      }
    }

    const [role] = await db.select().from(spaceRoles).where(and(eq(spaceRoles.id, roleId), eq(spaceRoles.spaceId, spaceId))).limit(1);
    const perms = await db
      .select({ permission: rolePermissions.permission })
      .from(rolePermissions)
      .where(eq(rolePermissions.roleId, roleId));

    return { ...role, permissions: perms.map((p) => p.permission) };
  },

  /** Delete a role (scoped to its space; refuses default/admin roles) */
  async deleteRole(spaceId: string, roleId: string) {
    const [role] = await db
      .select()
      .from(spaceRoles)
      .where(and(eq(spaceRoles.id, roleId), eq(spaceRoles.spaceId, spaceId)))
      .limit(1);
    if (!role) throw new Error("Role not found");
    if (role.isDefault) throw new Error("Cannot delete a default role");
    if (role.isAdmin) throw new Error("Cannot delete an admin role");

    await db.delete(spaceRoles).where(and(eq(spaceRoles.id, roleId), eq(spaceRoles.spaceId, spaceId)));
  },

  /** Reorder roles, highest first. One left out keeps its place among those
   *  left out, after the listed ones; the default role is last whatever the
   *  list says (see createRole). */
  async reorderRoles(spaceId: string, orderedIds: string[]) {
    await db.transaction(async (tx) => {
      await lockRoleOrder(tx, spaceId);
      const roles = await tx
        .select({ id: spaceRoles.id, position: spaceRoles.position, isDefault: spaceRoles.isDefault })
        .from(spaceRoles)
        .where(eq(spaceRoles.spaceId, spaceId));
      const place = (id: string) => {
        const i = orderedIds.indexOf(id);
        return i === -1 ? orderedIds.length : i;
      };
      roles.sort(
        (a, b) =>
          Number(a.isDefault) - Number(b.isDefault) || place(a.id) - place(b.id) || a.position - b.position,
      );
      for (const [i, role] of roles.entries()) {
        if (role.position === i) continue;
        await tx.update(spaceRoles).set({ position: i }).where(eq(spaceRoles.id, role.id));
      }
    });
  },

  /** Write a role onto someone; false when they already held it. Whether they
   *  are in the space is not asked here: {@link giveRoles} does. */
  async assignRole(spaceId: string, pubkey: string, roleId: string, exec: Executor = db): Promise<boolean> {
    const added = await exec
      .insert(memberRoles)
      .values({ spaceId, pubkey, roleId })
      .onConflictDoNothing()
      .returning({ roleId: memberRoles.roleId });
    return added.length > 0;
  },

  /**
   * Give roles to someone who is in the space. Answers with the ones that were
   * new to them, or null when they aren't in it and nothing was given.
   *
   * Asked and written in their turn. A role that was given a moment after a
   * kick or a ban would otherwise wait for them, and they would be back in it
   * the moment they came back. `also` runs in the same transaction, for what
   * has to be on record together with the roles.
   */
  async giveRoles(
    spaceId: string,
    pubkey: string,
    roleIds: readonly string[],
    also?: (tx: Executor, given: string[]) => Promise<void>,
  ): Promise<string[] | null> {
    return db.transaction(async (tx) => {
      await takeTurn(tx, spaceId, pubkey);
      if (!(await isMember(spaceId, pubkey, tx))) return null;
      const given: string[] = [];
      for (const roleId of roleIds) {
        if (await this.assignRole(spaceId, pubkey, roleId, tx)) given.push(roleId);
      }
      await also?.(tx, given);
      return given;
    });
  },

  /** Remove a role from a member; false when they didn't hold it. */
  async removeRoleFromMember(spaceId: string, pubkey: string, roleId: string): Promise<boolean> {
    const removed = await db
      .delete(memberRoles)
      .where(
        and(
          eq(memberRoles.spaceId, spaceId),
          eq(memberRoles.pubkey, pubkey),
          eq(memberRoles.roleId, roleId),
        ),
      )
      .returning({ roleId: memberRoles.roleId });
    return removed.length > 0;
  },

  /** Seed default roles for a new space (idempotent + serialized per space).
   *  Uses an in-memory lock to prevent concurrent calls from creating duplicates. */
  async seedDefaultRoles(spaceId: string, creatorPubkey: string) {
    // Authority guard (closes #0): never seed or grant Admin to anyone other than
    // the space's recorded creator. The space row is written with creatorPubkey
    // BEFORE this is ever called, and every legitimate caller passes that same
    // creator. A stranger reaching this via POST /spaces or POST /roles/seed will
    // mismatch and be refused — they never become Admin.
    const [space] = await db
      .select({ creatorPubkey: spaces.creatorPubkey })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .limit(1);
    if (space?.creatorPubkey && space.creatorPubkey !== creatorPubkey) {
      return;
    }

    // Serialize: if another call is already seeding this space, wait for it
    const inflight = seedLocks.get(spaceId);
    if (inflight) {
      await inflight;
      // After waiting, ensure creator has admin role (the first call may have used a different pubkey)
      const existing = await db.select().from(spaceRoles).where(eq(spaceRoles.spaceId, spaceId));
      const adminRole = existing.find((r) => r.isAdmin);
      if (adminRole) {
        await db.insert(spaceMembers).values({ spaceId, pubkey: creatorPubkey }).onConflictDoNothing();
        await db.insert(memberRoles).values({ spaceId, pubkey: creatorPubkey, roleId: adminRole.id }).onConflictDoNothing();
      }
      return;
    }

    const promise = this._doSeedDefaultRoles(spaceId, creatorPubkey);
    seedLocks.set(spaceId, promise);
    try {
      await promise;
    } finally {
      seedLocks.delete(spaceId);
    }
  },

  /** Internal: actual seeding logic (called under lock) */
  async _doSeedDefaultRoles(spaceId: string, creatorPubkey: string) {
    // Guard: skip if roles already exist
    const existing = await db.select().from(spaceRoles).where(eq(spaceRoles.spaceId, spaceId));
    if (existing.length > 0) {
      // Ensure creator has admin role assigned even if roles already exist
      const adminRole = existing.find((r) => r.isAdmin);
      if (adminRole) {
        await db.insert(spaceMembers).values({ spaceId, pubkey: creatorPubkey }).onConflictDoNothing();
        await db.insert(memberRoles).values({ spaceId, pubkey: creatorPubkey, roleId: adminRole.id }).onConflictDoNothing();
      }
      return;
    }

    // Seed atomically (#61): a crash between these writes must not strand the
    // space with an Admin role but no default Member role (unrepairable via API,
    // since the top-level existing-roles guard would then short-circuit forever).
    const adminId = nanoid(12);
    const memberId = nanoid(12);
    await db.transaction(async (tx) => {
      // Admin role
      await tx.insert(spaceRoles).values({
        id: adminId,
        spaceId,
        name: "Admin",
        position: 0,
        isDefault: false,
        isAdmin: true,
      });

      // Member role + its permissions
      await tx.insert(spaceRoles).values({
        id: memberId,
        spaceId,
        name: "Member",
        position: 1,
        isDefault: true,
        isAdmin: false,
      });
      await tx.insert(rolePermissions).values(
        DEFAULT_MEMBER_PERMISSIONS.map((p) => ({ roleId: memberId, permission: p })),
      );

      // Register creator as a member + assign Admin role
      await tx.insert(spaceMembers).values({ spaceId, pubkey: creatorPubkey }).onConflictDoNothing();
      await tx.insert(memberRoles).values({ spaceId, pubkey: creatorPubkey, roleId: adminId }).onConflictDoNothing();
    });
  },

  /** Get channel overrides for a role (scoped to its space). channelOverrides is
   *  keyed only by roleId, so the role↔space binding is the only available guard. */
  async getChannelOverrides(spaceId: string, roleId: string) {
    const [owned] = await db
      .select({ id: spaceRoles.id })
      .from(spaceRoles)
      .where(and(eq(spaceRoles.id, roleId), eq(spaceRoles.spaceId, spaceId)))
      .limit(1);
    if (!owned) throw new Error("Role not found");

    const rows = await db
      .select()
      .from(channelOverrides)
      .where(eq(channelOverrides.roleId, roleId));

    // Group by channelId
    const grouped: Record<string, { allow: string[]; deny: string[] }> = {};
    for (const row of rows) {
      if (!grouped[row.channelId]) {
        grouped[row.channelId] = { allow: [], deny: [] };
      }
      if (row.effect === "allow") {
        grouped[row.channelId].allow.push(row.permission);
      } else {
        grouped[row.channelId].deny.push(row.permission);
      }
    }

    return Object.entries(grouped).map(([channelId, perms]) => ({
      roleId,
      channelId,
      allow: perms.allow,
      deny: perms.deny,
    }));
  },

  // Channel override writes live in channelLayoutService (setRoleChannelOverrides /
  // setChannelOverride): they run under the space lock and keep category sync state.

  /** Get effective permissions for a user in a space */
  async getEffectivePermissions(spaceId: string, pubkey: string): Promise<string[]> {
    // This space's roles only: a member_roles row naming another space's role
    // is no role here (as in channelAccess.ts and on the relay).
    const roles = await db
      .select({ id: spaceRoles.id, isAdmin: spaceRoles.isAdmin })
      .from(memberRoles)
      .innerJoin(spaceRoles, and(eq(spaceRoles.id, memberRoles.roleId), eq(spaceRoles.spaceId, memberRoles.spaceId)))
      .where(and(eq(memberRoles.spaceId, spaceId), eq(memberRoles.pubkey, pubkey)));

    if (roles.length === 0) {
      // Auto-seed roles if the space exists and this user is the creator
      try {
        const [space] = await db.select().from(spaces).where(eq(spaces.id, spaceId)).limit(1);
        if (space?.creatorPubkey === pubkey) {
          await db.insert(spaceMembers).values({ spaceId, pubkey }).onConflictDoNothing();
          const existing = await db.select().from(spaceRoles).where(eq(spaceRoles.spaceId, spaceId));
          if (existing.length === 0) {
            await this.seedDefaultRoles(spaceId, pubkey);
          } else {
            const adminRole = existing.find((r) => r.isAdmin);
            if (adminRole) {
              await db.insert(memberRoles).values({ spaceId, pubkey, roleId: adminRole.id }).onConflictDoNothing();
            }
          }
          return this.getEffectivePermissions(spaceId, pubkey);
        }
      } catch {
        // Auto-recovery failed — fall through
      }
      // A member who holds no role has the default one's rights.
      const access = await loadOneSpaceAccess(spaceId, pubkey, { creatorIsAdmin: false });
      return access.member ? [...access.grants] : [];
    }

    if (roles.some((r) => r.isAdmin)) {
      return [...ADMIN_PERMISSIONS];
    }
    // Batched (#105): 2 queries, however many roles the member holds.
    const permRows = await db
      .select({ permission: rolePermissions.permission })
      .from(rolePermissions)
      .where(inArray(rolePermissions.roleId, roles.map((r) => r.id)));
    return [...new Set(permRows.map((p) => p.permission))];
  },

  /** Get effective permissions for a user in a space, including per-channel
   *  answers. The per-channel lists are already resolved in the order of
   *  channelAccess.ts (each permission is in `allow` or `deny`, never both), so
   *  clients that apply "deny, then allow, then the space list" agree with the
   *  server without knowing the order. `isAdmin`: the creator or someone with an
   *  admin role, whom the relay's limits on posting don't apply to
   *  (docs/MODERATION.md § Limits on channels and roles). */
  async getEffectiveChannelPermissions(
    spaceId: string,
    pubkey: string,
  ): Promise<{
    isAdmin: boolean;
    spacePermissions: string[];
    channelOverrides: Record<string, { allow: string[]; deny: string[] }>;
  }> {
    // First: it may give a creator who lost their roles the Admin one back.
    const spacePermissions = await this.getEffectivePermissions(spaceId, pubkey);

    const [access, [space]] = await Promise.all([
      loadOneSpaceAccess(spaceId, pubkey, { creatorIsAdmin: false }),
      db.select({ creatorPubkey: spaces.creatorPubkey }).from(spaces).where(eq(spaces.id, spaceId)).limit(1),
    ]);
    const isAdmin = access.admin || space?.creatorPubkey === pubkey;
    // Not a member: nothing per channel. Admins: no limits.
    const channelOverrides = access.member && !access.admin ? resolvedChannelLists(access) : {};
    return { isAdmin, spacePermissions, channelOverrides };
  },

  /** Get member roles */
  async getMemberRoles(spaceId: string, pubkey: string) {
    const rows = await db
      .select({ roleId: memberRoles.roleId })
      .from(memberRoles)
      .where(and(eq(memberRoles.spaceId, spaceId), eq(memberRoles.pubkey, pubkey)));

    const roles = [];
    for (const { roleId } of rows) {
      const [role] = await db.select().from(spaceRoles).where(and(eq(spaceRoles.id, roleId), eq(spaceRoles.spaceId, spaceId))).limit(1);
      if (role) roles.push(role);
    }
    return roles;
  },

  /** Get all members with their assigned roles (bulk) */
  async getAllMembersWithRoles(spaceId: string) {
    const members = await db
      .select()
      .from(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, spaceId), notBanned(spaceId, spaceMembers.pubkey)));

    const allAssignments = await db
      .select()
      .from(memberRoles)
      .where(eq(memberRoles.spaceId, spaceId));

    const roles = await db
      .select()
      .from(spaceRoles)
      .where(eq(spaceRoles.spaceId, spaceId))
      .orderBy(asc(spaceRoles.position));

    const roleMap = new Map(roles.map((r) => [r.id, r]));

    // Build pubkey → roles mapping
    const memberRoleMap = new Map<string, typeof roles>();
    for (const assignment of allAssignments) {
      const role = roleMap.get(assignment.roleId);
      if (role) {
        const existing = memberRoleMap.get(assignment.pubkey) ?? [];
        existing.push(role);
        memberRoleMap.set(assignment.pubkey, existing);
      }
    }

    return members.map((m) => ({
      pubkey: m.pubkey,
      roles: memberRoleMap.get(m.pubkey) ?? [],
      joinedAt: m.joinedAt ? new Date(m.joinedAt).getTime() : 0,
    }));
  },
};
