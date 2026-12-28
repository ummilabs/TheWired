/**
 * Channel permissions: the one place the backend decides what a person may do
 * in a channel, and which channels and subfolders they may see.
 *
 * Order, for anyone who is not an admin (docs/CHANNEL_LAYOUT.md § Permissions):
 *  1. Base: what the person's roles grant at the space level. VIEW_CHANNEL is
 *     the exception: every member starts able to view every channel, and only
 *     channel overrides hide one. (The space-level VIEW_CHANNEL grant was never
 *     enforced, so roles set up before this would otherwise blank whole spaces.)
 *  2. @everyone: the default role's override on the channel. It applies to
 *     every member, whether or not they still hold the default role.
 *  3. The person's other roles' overrides on the channel: an allow on any of
 *     them beats a deny on any other.
 * Later steps win. Admins (and the space's creator, where the caller asks for
 * it) skip all of it. A member who holds no role has the default role's rights
 * in step 1 too.
 *
 * The relay decides the same way (services/relay/src/nostr/channel_gate.rs for
 * reading, post_rules.rs for posting); keep the two in step.
 */
import { db } from "../db/connection.js";
import { memberRoles, spaceMembers } from "../db/schema/members.js";
import { spaceRoles, rolePermissions, channelOverrides, categoryOverrides } from "../db/schema/permissions.js";
import { spaces } from "../db/schema/spaces.js";
import { spaceChannels } from "../db/schema/channels.js";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { notBanned } from "./spaceStanding.js";

export const VIEW_CHANNEL = "VIEW_CHANNEL";
const MANAGE_CHANNELS = "MANAGE_CHANNELS";

/** What a member may do in a space that has no default role, when they hold
 *  none themselves: whatever the relay decides about, because it finds no right
 *  missing there. Everything the backend decides about stays closed. */
const RIGHTS_WITHOUT_ROLES = [
  VIEW_CHANNEL, "READ_MESSAGE_HISTORY", "SEND_MESSAGES", "ADD_REACTIONS", "ATTACH_FILES", "EMBED_LINKS",
] as const;

/** What one layer of overrides says about one (channel, permission). */
export interface LayerVote {
  allow: boolean;
  deny: boolean;
}

/** Steps 2 and 3 over a base answer. Pure. */
export function resolveChannelPermission(
  base: boolean,
  everyone: LayerVote | undefined,
  roles: LayerVote | undefined,
): boolean {
  if (roles?.allow) return true;
  if (roles?.deny) return false;
  // Several default roles (legacy spaces) vote like the role layer.
  if (everyone?.allow) return true;
  if (everyone?.deny) return false;
  return base;
}

type Votes = Map<string, Map<string, LayerVote>>;

/** Everything needed to answer channel questions for one person in one space. */
export interface SpaceAccess {
  spaceId: string;
  /** Admin role (or creator, when asked): every permission everywhere. */
  admin: boolean;
  /** The person is a member of this space. */
  member: boolean;
  /** The person, a member, holds at least one of this space's roles. */
  holdsRoles: boolean;
  /** Space-level grants of the person's roles; @everyone's when they hold none
   *  (and {@link RIGHTS_WITHOUT_ROLES} for a member where there is no such role). */
  grants: Set<string>;
  /** Space-level grants of the default role(s). */
  everyoneGrants: Set<string>;
  /** channelId → permission → vote, for the @everyone layer and the person's other roles. */
  everyone: Votes;
  roles: Votes;
  /** The same for subfolder templates, keyed by category id (VIEW_CHANNEL only, when loaded). */
  categoryEveryone: Votes;
  categoryRoles: Votes;
}

function vote(map: Votes, key: string, permission: string, effect: string): void {
  let perms = map.get(key);
  if (!perms) map.set(key, (perms = new Map()));
  let v = perms.get(permission);
  if (!v) perms.set(permission, (v = { allow: false, deny: false }));
  if (effect === "allow") v.allow = true;
  else if (effect === "deny") v.deny = true;
}

function base(access: SpaceAccess, permission: string): boolean {
  return permission === VIEW_CHANNEL || access.grants.has(permission);
}

/** May this person use `permission`, in `channelId` when given? */
export function can(access: SpaceAccess, permission: string, channelId?: string): boolean {
  if (access.admin) return true;
  const b = base(access, permission);
  if (!channelId) return b;
  return resolveChannelPermission(
    b,
    access.everyone.get(channelId)?.get(permission),
    access.roles.get(channelId)?.get(permission),
  );
}

/** Sees every channel name: admins and channel managers (the layout editor
 *  sends the whole layout, so it has to see all of it). Reading a channel's
 *  messages still needs VIEW_CHANNEL on the relay. */
export function seesAllChannels(access: SpaceAccess): boolean {
  return access.admin || can(access, MANAGE_CHANNELS);
}

/** May this person see an empty subfolder (its own VIEW_CHANNEL template)? */
export function canViewCategory(access: SpaceAccess, categoryId: string): boolean {
  if (access.admin) return true;
  return resolveChannelPermission(
    base(access, VIEW_CHANNEL),
    access.categoryEveryone.get(categoryId)?.get(VIEW_CHANNEL),
    access.categoryRoles.get(categoryId)?.get(VIEW_CHANNEL),
  );
}

/**
 * The channels (and subfolders) this person may see, in the order given.
 * A subfolder stays when one of its channels does, or, when it holds none,
 * when its own template lets the person see it.
 */
export function visibleLayout<
  C extends { id: string; categoryId: string | null },
  K extends { id: string },
>(access: SpaceAccess, channels: C[], categories: K[]): { channels: C[]; categories: K[] } {
  if (seesAllChannels(access)) return { channels, categories };
  const shown = channels.filter((c) => can(access, VIEW_CHANNEL, c.id));
  const withShown = new Set(shown.map((c) => c.categoryId).filter((id): id is string => id !== null));
  const withAny = new Set(channels.map((c) => c.categoryId).filter((id): id is string => id !== null));
  return {
    channels: shown,
    categories: categories.filter((k) =>
      withShown.has(k.id) || (!withAny.has(k.id) && canViewCategory(access, k.id)),
    ),
  };
}

export interface LoadOptions {
  /** Only this channel's overrides. */
  channelId?: string;
  /** Only this permission's grants and overrides. */
  permission?: string;
  /** Also load subfolder VIEW_CHANNEL templates. */
  categories?: boolean;
  /** Count the space's creator as an admin (default true). */
  creatorIsAdmin?: boolean;
}

/**
 * Load access facts for `pubkey` (or an anonymous reader) in each space, in a
 * constant number of queries whatever the number of spaces and roles. Roles
 * count only while the person is a member: a kicked moderator's leftover role
 * rows give them nothing. A reader who holds no role in a space (a non-member
 * previewing a listed space, or a member stripped of every role) is judged as
 * @everyone.
 */
export async function loadSpaceAccess(
  spaceIds: string[],
  pubkey: string | undefined,
  opts: LoadOptions = {},
): Promise<Map<string, SpaceAccess>> {
  const out = new Map<string, SpaceAccess>();
  if (spaceIds.length === 0) return out;
  for (const spaceId of spaceIds) {
    out.set(spaceId, {
      spaceId,
      admin: false,
      member: false,
      holdsRoles: false,
      grants: new Set(),
      everyoneGrants: new Set(),
      everyone: new Map(),
      roles: new Map(),
      categoryEveryone: new Map(),
      categoryRoles: new Map(),
    });
  }

  const [memberships, roleRows, creators] = await Promise.all([
    pubkey
      ? db
          .select({ spaceId: spaceMembers.spaceId })
          .from(spaceMembers)
          .where(
            and(
              eq(spaceMembers.pubkey, pubkey),
              inArray(spaceMembers.spaceId, spaceIds),
              notBanned(spaceMembers.spaceId, spaceMembers.pubkey),
            ),
          )
      : Promise.resolve([] as Array<{ spaceId: string }>),
    pubkey
      ? db
          .select({ spaceId: spaceRoles.spaceId, id: spaceRoles.id, isAdmin: spaceRoles.isAdmin, isDefault: spaceRoles.isDefault })
          .from(memberRoles)
          // Scoped to the row's own space: a member_roles row naming another
          // space's role must never carry that role here.
          .innerJoin(spaceRoles, and(eq(spaceRoles.id, memberRoles.roleId), eq(spaceRoles.spaceId, memberRoles.spaceId)))
          .where(and(eq(memberRoles.pubkey, pubkey), inArray(memberRoles.spaceId, spaceIds)))
      : Promise.resolve([] as Array<{ spaceId: string; id: string; isAdmin: boolean; isDefault: boolean }>),
    pubkey && opts.creatorIsAdmin !== false
      ? db.select({ id: spaces.id, creator: spaces.creatorPubkey }).from(spaces).where(inArray(spaces.id, spaceIds))
      : Promise.resolve([] as Array<{ id: string; creator: string | null }>),
  ]);

  for (const m of memberships) out.get(m.spaceId)!.member = true;
  const held = roleRows.filter((r) => out.get(r.spaceId)!.member);
  for (const c of creators) if (c.creator === pubkey) out.get(c.id)!.admin = true;
  for (const r of held) {
    const access = out.get(r.spaceId)!;
    access.holdsRoles = true;
    if (r.isAdmin) access.admin = true;
  }
  const open = spaceIds.filter((id) => !out.get(id)!.admin);
  if (open.length === 0) return out;

  const defaults = await db
    .select({ spaceId: spaceRoles.spaceId, id: spaceRoles.id })
    .from(spaceRoles)
    .where(and(inArray(spaceRoles.spaceId, open), eq(spaceRoles.isDefault, true)));

  const withDefault = new Set(defaults.map((d) => d.spaceId));
  for (const id of open) {
    const access = out.get(id)!;
    if (access.member && !access.holdsRoles && !withDefault.has(id)) access.grants = new Set(RIGHTS_WITHOUT_ROLES);
  }

  const defaultIds = new Set(defaults.map((d) => d.id));
  const spaceOfRole = new Map<string, string>();
  for (const d of defaults) spaceOfRole.set(d.id, d.spaceId);
  const heldIds = new Set<string>();
  const holdsAny = new Set<string>();
  for (const r of held) {
    if (out.get(r.spaceId)!.admin) continue;
    heldIds.add(r.id);
    holdsAny.add(r.spaceId);
    spaceOfRole.set(r.id, r.spaceId);
  }
  const roleIds = [...new Set([...heldIds, ...defaultIds])];
  if (roleIds.length === 0) return out;

  const [grantRows, overrideRows, categoryRows] = await Promise.all([
    db
      .select({ roleId: rolePermissions.roleId, permission: rolePermissions.permission })
      .from(rolePermissions)
      .where(
        opts.permission
          ? and(inArray(rolePermissions.roleId, roleIds), eq(rolePermissions.permission, opts.permission))
          : inArray(rolePermissions.roleId, roleIds),
      ),
    db
      .select({
        roleId: channelOverrides.roleId,
        channelId: channelOverrides.channelId,
        permission: channelOverrides.permission,
        effect: channelOverrides.effect,
      })
      .from(channelOverrides)
      .where(
        and(
          inArray(channelOverrides.roleId, roleIds),
          opts.channelId ? eq(channelOverrides.channelId, opts.channelId) : undefined,
          opts.permission ? eq(channelOverrides.permission, opts.permission) : undefined,
        ),
      ),
    opts.categories
      ? db
          .select({
            roleId: categoryOverrides.roleId,
            categoryId: categoryOverrides.categoryId,
            effect: categoryOverrides.effect,
          })
          .from(categoryOverrides)
          .where(and(inArray(categoryOverrides.roleId, roleIds), eq(categoryOverrides.permission, VIEW_CHANNEL)))
      : Promise.resolve([] as Array<{ roleId: string; categoryId: string; effect: string }>),
  ]);

  for (const g of grantRows) {
    const access = out.get(spaceOfRole.get(g.roleId)!)!;
    if (defaultIds.has(g.roleId)) access.everyoneGrants.add(g.permission);
    if (heldIds.has(g.roleId)) access.grants.add(g.permission);
  }
  // Someone who holds no role here is judged as @everyone.
  for (const id of open) {
    const access = out.get(id)!;
    if (!holdsAny.has(id) && withDefault.has(id)) access.grants = new Set(access.everyoneGrants);
  }
  for (const o of overrideRows) {
    const access = out.get(spaceOfRole.get(o.roleId)!)!;
    if (defaultIds.has(o.roleId)) vote(access.everyone, o.channelId, o.permission, o.effect);
    else vote(access.roles, o.channelId, o.permission, o.effect);
  }
  for (const o of categoryRows) {
    const access = out.get(spaceOfRole.get(o.roleId)!)!;
    if (defaultIds.has(o.roleId)) vote(access.categoryEveryone, o.categoryId, VIEW_CHANNEL, o.effect);
    else vote(access.categoryRoles, o.categoryId, VIEW_CHANNEL, o.effect);
  }
  return out;
}

/** {@link loadSpaceAccess} for one space. */
export async function loadOneSpaceAccess(
  spaceId: string,
  pubkey: string | undefined,
  opts: LoadOptions = {},
): Promise<SpaceAccess> {
  return (await loadSpaceAccess([spaceId], pubkey, opts)).get(spaceId)!;
}

/**
 * Per-channel answers for the person's clients (`GET /permissions/me/channels`),
 * already resolved: for every channel an override touches, each permission is
 * in `allow` or in `deny`, never both. Clients that apply "deny, then allow,
 * then the space-level list" therefore get the order above without knowing it.
 */
export function resolvedChannelLists(access: SpaceAccess): Record<string, { allow: string[]; deny: string[] }> {
  if (access.admin) return {};
  const touched = new Map<string, Set<string>>();
  const touch = (channelId: string, permission: string) => {
    let s = touched.get(channelId);
    if (!s) touched.set(channelId, (s = new Set()));
    s.add(permission);
  };
  for (const votes of [access.everyone, access.roles]) {
    for (const [channelId, perms] of votes) for (const p of perms.keys()) touch(channelId, p);
  }

  const out: Record<string, { allow: string[]; deny: string[] }> = {};
  for (const [channelId, perms] of touched) {
    const entry = { allow: [] as string[], deny: [] as string[] };
    for (const p of [...perms].sort()) (can(access, p, channelId) ? entry.allow : entry.deny).push(p);
    out[channelId] = entry;
  }
  return out;
}

/** The channel an untagged chat message belongs to: the space's home channel
 *  when that is a chat channel, its first chat channel otherwise, which is
 *  where clients show it (the relay resolves it the same way). */
export async function defaultChatChannelId(spaceId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ id: spaceChannels.id })
    .from(spaceChannels)
    .where(and(eq(spaceChannels.spaceId, spaceId), eq(spaceChannels.type, "chat")))
    .orderBy(desc(spaceChannels.isDefault), asc(spaceChannels.position), asc(spaceChannels.id))
    .limit(1);
  return row?.id;
}

/** Kinds that clients file under the default chat channel when they carry no
 *  channel tag: chat and polls (the relay's `UNTAGGED_CHAT_KINDS`). */
export const UNTAGGED_CHAT_KINDS = new Set([9, 1068]);

/** The channel an event belongs to: its first `channel` tag's value. An empty
 *  one counts as none, as clients file it. */
export function channelTagOf(tags: string[][]): string | undefined {
  const value = tags.find((t) => t[0] === "channel")?.[1];
  return value ? value : undefined;
}

/**
 * Is this event of `spaceId` one that {@link mayViewEvent} answers yes to for
 * every member? True when it belongs to no channel, or to a current channel
 * that no override hides from anyone. False only means "ask per person".
 */
export async function openToAllMembers(
  spaceId: string,
  event: { kind: number; tags: string[][] },
): Promise<boolean> {
  const tagged = channelTagOf(event.tags);
  const channelId = tagged ?? (UNTAGGED_CHAT_KINDS.has(event.kind) ? await defaultChatChannelId(spaceId) : undefined);
  if (!channelId) return true;
  const [channel] = await db
    .select({ id: spaceChannels.id })
    .from(spaceChannels)
    .where(and(eq(spaceChannels.id, channelId), eq(spaceChannels.spaceId, spaceId)))
    .limit(1);
  if (!channel) return false;
  const [hidden] = await db
    .select({ roleId: channelOverrides.roleId })
    .from(channelOverrides)
    .where(
      and(
        eq(channelOverrides.channelId, channelId),
        eq(channelOverrides.permission, VIEW_CHANNEL),
        eq(channelOverrides.effect, "deny"),
      ),
    )
    .limit(1);
  return !hidden;
}

/**
 * May `pubkey` be shown this event of `spaceId`? The relay's read gate
 * (services/relay/src/nostr/channel_gate.rs), for pushes and anything else
 * that tells people about a space event:
 *  - a `channel` tag names the channel; with none, chat and polls belong to
 *    the default chat channel and other kinds to no channel (always shown);
 *  - a member who is not an admin is not shown an event scoped to this one
 *    space whose channel is not one of its current channels (a deleted
 *    channel's history stays closed);
 *  - otherwise, VIEW_CHANNEL on that channel decides.
 */
export async function mayViewEvent(
  spaceId: string,
  pubkey: string,
  event: { kind: number; tags: string[][] },
): Promise<boolean> {
  const tagged = channelTagOf(event.tags);
  const channelId = tagged ?? (UNTAGGED_CHAT_KINDS.has(event.kind) ? await defaultChatChannelId(spaceId) : undefined);
  if (!channelId) return true;
  const access = await loadOneSpaceAccess(spaceId, pubkey, { permission: VIEW_CHANNEL, channelId });
  if (access.admin) return true;
  const oneSpace = event.tags.filter((t) => t[0] === "h" && typeof t[1] === "string").length === 1;
  if (tagged && oneSpace && access.member) {
    const [row] = await db
      .select({ id: spaceChannels.id })
      .from(spaceChannels)
      .where(and(eq(spaceChannels.id, tagged), eq(spaceChannels.spaceId, spaceId)))
      .limit(1);
    if (!row) return false;
  }
  return can(access, VIEW_CHANNEL, channelId);
}
