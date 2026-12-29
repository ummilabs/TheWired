import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { validate, nonEmptyString } from "../lib/validation.js";
import { db } from "../db/connection.js";
import { invites } from "../db/schema/invites.js";
import { spaces } from "../db/schema/spaces.js";
import { spaceMembers, memberRoles } from "../db/schema/members.js";
import { spaceRoles } from "../db/schema/permissions.js";
import { eq, and, sql, or, isNull, gt, lt } from "drizzle-orm";
import { nanoid } from "../lib/id.js";
import { permissionService } from "../services/permissionService.js";
import { onboardingService } from "../services/onboardingService.js";
import { notifySpaceChanged } from "../services/spaceSignalService.js";
import { moderationService } from "../services/moderationService.js";
import { addMember, refreshMemberCount } from "../services/membershipService.js";
import { activeBanOf, notBanned } from "../services/spaceStanding.js";
import { config } from "../config.js";
import { getActorRank, canManageRole } from "../lib/authz.js";

const createInviteBody = z.object({
  spaceId: nonEmptyString,
  maxUses: z.number().int().min(1).max(1_000_000).optional(),
  // Up to a year; a huge value would overflow the stored timestamp.
  expiresInHours: z.number().min(0).max(24 * 366).optional(),
  label: z.string().max(200).optional(),
  autoAssignRole: z.string().optional(),
});

const codeParams = z.object({ code: nonEmptyString });
const spaceIdParams = z.object({ spaceId: nonEmptyString });
const idParams = z.object({ id: nonEmptyString });

class RedeemRefused extends Error {
  constructor(readonly reason: "unavailable" | "already_member" | "banned") {
    super(reason);
  }
}

type InviteRow = typeof invites.$inferSelect;

/**
 * May `pubkey` give this role out through an invite right now? Anyone with
 * CREATE_INVITES may hand out the default role (redeem falls back to it
 * anyway); every other role follows the hierarchy rule, so a member can't mint
 * an Admin invite and only the creator mints admins. Asked when an invite is
 * made and again each time it is used: someone who has been removed, demoted or
 * muted since gives out nothing.
 */
async function mayInviteAs(spaceId: string, pubkey: string, role: typeof spaceRoles.$inferSelect): Promise<boolean> {
  if (role.isDefault) return true;
  if (!(await permissionService.check(spaceId, pubkey, "CREATE_INVITES")).allowed) return false;
  return canManageRole(await getActorRank(spaceId, pubkey), role);
}

/**
 * Leaves out what `pubkey` must not read: someone else's invite that gives a
 * role they could not give themselves. The code is all it takes to use an
 * invite, so reading one is as good as handing that role to a second account.
 */
async function readableInvites(spaceId: string, pubkey: string, rows: InviteRow[]): Promise<InviteRow[]> {
  if (!rows.some((i) => i.autoAssignRole && i.createdBy !== pubkey)) return rows;
  const [rank, roles] = await Promise.all([
    getActorRank(spaceId, pubkey),
    db.select().from(spaceRoles).where(eq(spaceRoles.spaceId, spaceId)),
  ]);
  const beyond = new Set(roles.filter((r) => !r.isDefault && !canManageRole(rank, r)).map((r) => r.id));
  return rows.filter((i) => i.createdBy === pubkey || !i.autoAssignRole || !beyond.has(i.autoAssignRole));
}

/**
 * Condition on `app.invites`: whoever made it isn't banned from its space. A
 * ban takes the person out, and their invite would let them straight back in
 * as a second account. So while the ban stands the invite is revoked in all
 * but name: it admits nobody, shows no preview (here and on the share page,
 * services/share/model.ts) and is on nobody's list.
 */
const makerNotBanned = notBanned(invites.spaceId, invites.createdBy);

/** The answer for an invite that isn't there, whatever the reason: a code that
 *  was never given out, one that was revoked, one whose maker is banned. */
const NOT_FOUND = { status: 404, body: { error: "Invite not found", code: "NOT_FOUND" } } as const;

const makerBanned = async (invite: InviteRow) => (await activeBanOf(invite.spaceId, invite.createdBy)) !== null;

type Refusal = { status: number; body: { error: string; code: string } };

/**
 * Why an invite can't be used right now, or null if it can. A banned maker
 * counts where a revocation does, before the expiry and the uses, so that the
 * two get the same answer whatever else is true of the invite. With
 * `exhaustedIfAvailable`, a row that looks available still reports
 * INVITE_EXHAUSTED: the atomic claim lost a race for its last use.
 */
function inviteUnavailable(
  invite: InviteRow | undefined,
  opts: { makerBanned?: boolean; exhaustedIfAvailable?: boolean } = {},
): Refusal | null {
  if (!invite || invite.revoked || opts.makerBanned) return NOT_FOUND;
  if (invite.expiresAt && invite.expiresAt < Date.now()) {
    return { status: 410, body: { error: "Invite has expired", code: "INVITE_EXPIRED" } };
  }
  if ((invite.maxUses && invite.useCount >= invite.maxUses) || opts.exhaustedIfAvailable) {
    return { status: 410, body: { error: "Invite has been fully used", code: "INVITE_EXHAUSTED" } };
  }
  return null;
}

/** `inviteUnavailable`, with the standing of whoever made the invite looked up.
 *  Both the preview and the redeem ask this, so they refuse alike. The ban is
 *  looked up for a revoked invite too: the two cost the same to answer. */
async function unavailableNow(
  invite: InviteRow | undefined,
  opts: { exhaustedIfAvailable?: boolean } = {},
): Promise<Refusal | null> {
  const banned = !!invite && (await makerBanned(invite));
  return inviteUnavailable(invite, { ...opts, makerBanned: banned });
}

export const invitesRoutes: FastifyPluginAsync = async (server) => {
  // Create invite
  server.post("/", async (request, reply) => {
    const body = validate(createInviteBody, request.body, reply);
    if (!body) return;

    const { spaceId, maxUses, expiresInHours, label, autoAssignRole } = body;
    const pubkey = (request as any).pubkey;
    if (!pubkey) return reply.status(401).send({ error: "Unauthorized", code: "UNAUTHORIZED" });

    const perm = await permissionService.check(spaceId, pubkey, "CREATE_INVITES");
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason ?? "Forbidden", code: "FORBIDDEN" });
    }

    if (autoAssignRole) {
      const [role] = await db
        .select()
        .from(spaceRoles)
        .where(and(eq(spaceRoles.id, autoAssignRole), eq(spaceRoles.spaceId, spaceId)))
        .limit(1);
      if (!role) return reply.status(404).send({ error: "Role not found", code: "NOT_FOUND" });
      if (!(await mayInviteAs(spaceId, pubkey, role))) {
        return reply.status(403).send({ error: "Cannot create an invite for a role equal to or above your own", code: "FORBIDDEN" });
      }
    }

    const code = nanoid(8);
    const expiresAt = expiresInHours ? Date.now() + expiresInHours * 3600 * 1000 : null;

    await db.insert(invites).values({
      code,
      spaceId,
      createdBy: pubkey,
      maxUses: maxUses ?? null,
      expiresAt,
      label: label ?? null,
      autoAssignRole: autoAssignRole ?? null,
    });

    return { data: { code } };
  });

  // Get invite with preview (public, no auth required)
  server.get<{ Params: { code: string } }>("/:code", async (request, reply) => {
    const params = validate(codeParams, request.params, reply);
    if (!params) return;
    const { code } = params;

    const rows = await db
      .select({
        invite: invites,
        spaceName: spaces.name,
        spacePicture: spaces.picture,
        spaceAbout: spaces.about,
        spaceMemberCount: spaces.memberCount,
        spaceMode: spaces.mode,
      })
      .from(invites)
      .leftJoin(spaces, eq(invites.spaceId, spaces.id))
      .where(eq(invites.code, code))
      .limit(1);

    const row = rows[0];
    const unavailable = await unavailableNow(row?.invite);
    if (unavailable) return reply.status(unavailable.status).send(unavailable.body);

    const inv = row.invite;

    // Enforce mode hides who minted the invite and what it grants; clients
    // need only the code, the space and whether it still works.
    const invite =
      config.spaceReadGate === "enforce"
        ? { code: inv.code, spaceId: inv.spaceId, expiresAt: inv.expiresAt, maxUses: inv.maxUses, useCount: inv.useCount }
        : inv;

    return {
      data: {
        ...invite,
        space: {
          name: row.spaceName ?? "Space",
          picture: row.spacePicture ?? null,
          about: row.spaceAbout ?? null,
          memberCount: row.spaceMemberCount ?? 0,
          mode: (row.spaceMode as "read" | "read-write") ?? "read-write",
        },
      },
    };
  });

  // Redeem invite
  server.post<{ Params: { code: string } }>("/:code/redeem", async (request, reply) => {
    const pubkey = (request as any).pubkey;
    if (!pubkey) return reply.status(401).send({ error: "Unauthorized", code: "UNAUTHORIZED" });

    const params = validate(codeParams, request.params, reply);
    if (!params) return;
    const { code } = params;
    const [invite] = await db.select().from(invites).where(eq(invites.code, code)).limit(1);

    // Fast refusals that burn nothing. The claim below re-checks the same
    // conditions atomically, so these only save a transaction.
    const unavailable = await unavailableNow(invite);
    if (unavailable) return reply.status(unavailable.status).send(unavailable.body);

    // Bans hold across every join path.
    if (await moderationService.isBanned(invite.spaceId, pubkey)) {
      return reply.status(403).send({ error: "You are banned from this space", code: "BANNED" });
    }

    const [existing] = await db
      .select({ pubkey: spaceMembers.pubkey })
      .from(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, invite.spaceId), eq(spaceMembers.pubkey, pubkey)))
      .limit(1);
    if (existing) {
      return reply.status(409).send({ error: "Already a member of this space", code: "ALREADY_MEMBER" });
    }

    // Honour autoAssignRole only when it still belongs to this space and the
    // person who made the invite could give it today. Otherwise a moderator who
    // was removed gets the role back through a link they kept. Everyone else
    // gets the space's default role, so new members have basic permissions
    // (SEND_MESSAGES, etc.).
    let roleToAssign: string | null = null;
    if (invite.autoAssignRole) {
      const [role] = await db
        .select()
        .from(spaceRoles)
        .where(and(eq(spaceRoles.id, invite.autoAssignRole), eq(spaceRoles.spaceId, invite.spaceId)))
        .limit(1);
      if (role && (await mayInviteAs(invite.spaceId, invite.createdBy, role))) roleToAssign = role.id;
    }
    if (!roleToAssign) {
      const [defaultRole] = await db
        .select({ id: spaceRoles.id })
        .from(spaceRoles)
        .where(and(eq(spaceRoles.spaceId, invite.spaceId), eq(spaceRoles.isDefault, true)))
        .limit(1);
      roleToAssign = defaultRole?.id ?? null;
    }

    // Claim a use and add the member in one transaction. The conditional
    // UPDATE is the race guard: concurrent redeemers queue on the invite's row
    // lock and re-check the WHERE clause against the committed use_count, so
    // a 1-use invite admits exactly one of them. If the member row already
    // exists (the same user redeeming twice at once), roll back so no use is
    // burned.
    let memberCount: number | null;
    try {
      memberCount = await db.transaction(async (tx) => {
        const now = Date.now();
        const claimed = await tx
          .update(invites)
          .set({ useCount: sql`${invites.useCount} + 1` })
          .where(
            and(
              eq(invites.code, code),
              eq(invites.revoked, false),
              makerNotBanned,
              or(isNull(invites.expiresAt), gt(invites.expiresAt, now)),
              or(isNull(invites.maxUses), eq(invites.maxUses, 0), lt(invites.useCount, invites.maxUses)),
            ),
          )
          .returning({ code: invites.code });
        if (claimed.length === 0) throw new RedeemRefused("unavailable");

        const result = await addMember(tx, invite.spaceId, pubkey);
        if (result !== "joined") throw new RedeemRefused(result);

        if (roleToAssign) {
          await tx
            .insert(memberRoles)
            .values({ spaceId: invite.spaceId, pubkey, roleId: roleToAssign })
            .onConflictDoNothing();
        }
        return refreshMemberCount(tx, invite.spaceId);
      });
    } catch (err) {
      if (!(err instanceof RedeemRefused)) throw err;
      if (err.reason === "already_member") {
        return reply.status(409).send({ error: "Already a member of this space", code: "ALREADY_MEMBER" });
      }
      if (err.reason === "banned") {
        return reply.status(403).send({ error: "You are banned from this space", code: "BANNED" });
      }
      // The claim found nothing: revoked, used up, or its maker banned, since
      // the look above.
      const [latest] = await db.select().from(invites).where(eq(invites.code, code)).limit(1);
      const refusal = (await unavailableNow(latest, { exhaustedIfAvailable: true }))!;
      return reply.status(refusal.status).send(refusal.body);
    }

    notifySpaceChanged(invite.spaceId, "members");

    const [space] = await db.select().from(spaces).where(eq(spaces.id, invite.spaceId)).limit(1);
    const obConfig = await onboardingService.getConfig(invite.spaceId);

    return {
      data: {
        spaceId: invite.spaceId,
        space: space
          ? {
              name: space.name,
              picture: space.picture,
              about: space.about,
              memberCount: memberCount ?? space.memberCount,
              mode: space.mode,
              creatorPubkey: space.creatorPubkey,
              hostRelay: space.hostRelay,
              listed: space.listed,
            }
          : null,
        onboarding: obConfig?.enabled
          ? { hasOnboarding: true, requireCompletion: obConfig.requireCompletion }
          : null,
      },
    };
  });

  // List a space's active invites: whoever may create them sees their own,
  // MANAGE_INVITES shows everyone's. Not the ones a banned person made, which
  // admit nobody while the ban stands.
  server.get<{ Params: { spaceId: string } }>("/space/:spaceId", async (request, reply) => {
    const pubkey = (request as any).pubkey;
    if (!pubkey) return reply.status(401).send({ error: "Unauthorized", code: "UNAUTHORIZED" });

    const params = validate(spaceIdParams, request.params, reply);
    if (!params) return;
    const { spaceId } = params;

    const manage = await permissionService.check(spaceId, pubkey, "MANAGE_INVITES");
    const perm = manage.allowed ? manage : await permissionService.check(spaceId, pubkey, "CREATE_INVITES");
    if (!perm.allowed) {
      return reply.status(403).send({ error: perm.reason ?? "Forbidden", code: "FORBIDDEN" });
    }

    const activeInvites = await db
      .select()
      .from(invites)
      .where(and(
        eq(invites.spaceId, spaceId),
        eq(invites.revoked, false),
        makerNotBanned,
        manage.allowed ? undefined : eq(invites.createdBy, pubkey),
      ));

    return { data: await readableInvites(spaceId, pubkey, activeInvites) };
  });

  // Revoke invite (auth + ownership). Closes #57: previously unauthenticated.
  server.delete<{ Params: { id: string } }>("/:id", async (request, reply) => {
    const params = validate(idParams, request.params, reply);
    if (!params) return;
    const { id } = params;

    const pubkey = (request as any).pubkey as string | undefined;
    if (!pubkey) return reply.status(401).send({ error: "Unauthorized", code: "UNAUTHORIZED" });

    // Unknown code → 404 (no longer a silent success).
    const [invite] = await db.select().from(invites).where(eq(invites.code, id)).limit(1);
    if (!invite) return reply.status(NOT_FOUND.status).send(NOT_FOUND.body);

    // Authorize: the creator of the space, the invite's own creator, or a member
    // holding MANAGE_INVITES on that space.
    const [space] = await db.select().from(spaces).where(eq(spaces.id, invite.spaceId)).limit(1);
    const isSpaceCreator = !!space?.creatorPubkey && space.creatorPubkey === pubkey;
    const isInviteCreator = invite.createdBy === pubkey;
    let authorized = isSpaceCreator || isInviteCreator;
    if (!authorized) {
      authorized = (await permissionService.check(invite.spaceId, pubkey, "MANAGE_INVITES")).allowed;
    }
    // One that was revoked isn't there. Nor, to someone who may not revoke it,
    // is the invite of a banned person, as in the preview: "not allowed" would
    // say that it exists. Both are answered after the same lookups.
    const banned = await makerBanned(invite);
    if (invite.revoked || (!authorized && banned)) return reply.status(NOT_FOUND.status).send(NOT_FOUND.body);
    if (!authorized) {
      return reply.status(403).send({ error: "Not allowed to revoke this invite", code: "FORBIDDEN" });
    }

    await db.update(invites).set({ revoked: true }).where(eq(invites.code, id));
    return { data: { success: true } };
  });
};
