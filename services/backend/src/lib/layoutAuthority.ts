import type { FastifyReply } from "fastify";
import { getActorRank, canManageRole, unknownPermissions, ungrantablePermissions, type ActorRank } from "./authz.js";
import { LayoutError, type CopyAuthority, type OverrideWriteGuard } from "../services/channelLayoutService.js";
import { VIEW_CHANNEL, can, canViewCategory, loadOneSpaceAccess, type SpaceAccess } from "../services/channelAccess.js";

/**
 * Who is changing channel permissions: their rank among the roles and what
 * they may do in each channel (channelAccess.ts). Admins and the creator see
 * every channel; anyone else only changes permissions on channels they may
 * view, and grants only what they hold in that channel.
 */
export interface LayoutActor {
  rank: ActorRank;
  access: SpaceAccess;
}

export async function layoutActor(spaceId: string, pubkey: string): Promise<LayoutActor> {
  const [rank, access] = await Promise.all([
    getActorRank(spaceId, pubkey),
    loadOneSpaceAccess(spaceId, pubkey, { categories: true }),
  ]);
  return { rank, access };
}

function seesEverything(actor: LayoutActor): boolean {
  return actor.rank.isCreator || actor.access.admin;
}

function mayViewChannel(actor: LayoutActor, channelId: string): boolean {
  return seesEverything(actor) || can(actor.access, VIEW_CHANNEL, channelId);
}

/** Allows the actor doesn't hold in every one of `channelIds` (at the space
 *  level when there are none). */
function ungrantableIn(actor: LayoutActor, perms: string[], channelIds: string[]): string[] {
  if (seesEverything(actor)) return [];
  if (channelIds.length === 0) return ungrantablePermissions(actor.rank, perms);
  return perms.filter((p) => channelIds.some((id) => !can(actor.access, p, id)));
}

/**
 * What this actor may do to other roles' channel permissions when a category
 * template is applied (a move into a category, "Sync now", deleting a folder):
 * - never to a channel they may not view;
 * - never add an allow they don't hold in that channel (same rule as override edits);
 * - replacing existing overrides, or dropping a template, also takes
 *   MANAGE_ROLES and the right to manage every role involved.
 */
export function copyAuthority(actor: LayoutActor): CopyAuthority {
  const { rank } = actor;
  const mayManage: CopyAuthority["mayManage"] = (roles) =>
    (rank.isCreator || rank.permissions.includes("MANAGE_ROLES")) && roles.every((r) => canManageRole(rank, r));
  return {
    mayManage,
    mayViewChannel: (channelId) => mayViewChannel(actor, channelId),
    mayApply: ({ channelId, roles, addedAllows, replacing }) =>
      mayViewChannel(actor, channelId) &&
      ungrantableIn(actor, addedAllows, [channelId]).length === 0 &&
      (!replacing || mayManage(roles)),
  };
}

export async function copyAuthorityFor(spaceId: string, pubkey: string): Promise<CopyAuthority> {
  return copyAuthority(await layoutActor(spaceId, pubkey));
}

/**
 * Override reads and writes: only on channels (and subfolders, in full) the
 * actor may view, and writes may only ADD allow-permissions the actor holds
 * there (same rule as role editing). Allows that were already there are left
 * alone, so re-sending someone else's grant doesn't fail.
 */
export function overrideGuard(actor: LayoutActor): OverrideWriteGuard {
  return {
    checkAddedAllows(perms, channelIds) {
      const unknown = unknownPermissions(perms);
      if (unknown.length > 0) {
        throw new LayoutError(400, "BAD_REQUEST", `Unknown permission: ${unknown.join(", ")}`);
      }
      const ungrantable = ungrantableIn(actor, perms, channelIds);
      if (ungrantable.length > 0) {
        throw new LayoutError(403, "FORBIDDEN", `You can't grant permissions you don't have: ${ungrantable.join(", ")}`);
      }
    },
    mayViewChannel: (channelId) => mayViewChannel(actor, channelId),
    mayViewCategory: (categoryId, channelIds) =>
      seesEverything(actor) ||
      (channelIds.length > 0
        ? channelIds.every((id) => can(actor.access, VIEW_CHANNEL, id))
        : canViewCategory(actor.access, categoryId)),
  };
}

/** Send a LayoutError as its HTTP response; returns false for anything else. */
export function sendLayoutError(reply: FastifyReply, err: unknown): boolean {
  if (err instanceof LayoutError) {
    reply.status(err.status).send({ error: err.message, code: err.code });
    return true;
  }
  return false;
}
