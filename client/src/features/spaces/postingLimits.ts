/**
 * What a space's settings let me post: the limits an admin puts on a channel
 * (admins only, slow mode) or takes out of a role (send messages, attach files,
 * add reactions).
 *
 * The space's relay holds them (docs/MODERATION.md § Limits on channels and
 * roles). This is the same reading, so that a composer can say why before
 * anything is sent. Rights we don't know limit nothing here: the relay has the
 * last word, and `postRefusal` puts it in a sentence.
 */
import type { SpaceChannel } from "@/types/space";

type ChannelRights = Readonly<Record<string, { allow: readonly string[]; deny: readonly string[] }>>;

export interface MyRights {
  /** The creator, or a holder of an admin role: never limited. */
  isAdmin: boolean;
  /** What my roles grant in the whole space. */
  space: readonly string[];
  /** Where a channel differs. The server has resolved the order of the roles,
   *  so a right is never in both of a channel's lists. */
  channels: ChannelRights;
}

export type LimitedChannel = Pick<SpaceChannel, "id" | "adminOnly" | "slowModeSeconds">;

/**
 * My rights as the server answered them; null while we don't know them.
 *
 * An older server says neither who is an admin nor anything at all about a
 * member who holds no role, though that member may post. It enforces no limits
 * either, so an empty answer from one counts as no answer.
 */
export function myRights(
  permissions: readonly string[] | undefined,
  channels: ChannelRights | undefined,
  isAdmin: boolean | undefined,
): MyRights | null {
  if (!permissions || (isAdmin === undefined && permissions.length === 0)) return null;
  return {
    isAdmin: isAdmin ?? (permissions.includes("MANAGE_SPACE") || permissions.includes("MANAGE_ROLES")),
    space: permissions,
    channels: channels ?? {},
  };
}

export function hasRight(rights: MyRights, permission: string, channelId?: string): boolean {
  if (rights.isAdmin) return true;
  const here = channelId ? rights.channels[channelId] : undefined;
  if (here?.deny.includes(permission)) return false;
  return !!here?.allow.includes(permission) || rights.space.includes(permission);
}

/** Why nothing I write can be posted here, or null when it can. */
export function postingBlock(rights: MyRights | null, channel?: LimitedChannel): string | null {
  if (!rights || rights.isAdmin) return null;
  if (channel?.adminOnly) return "Only admins can post in this channel.";
  if (!hasRight(rights, "SEND_MESSAGES", channel?.id)) return "Your role can't send messages here.";
  return null;
}

/** Belongs this channel in a list of those I can post in? While my rights are
 *  unknown the ones for admins only are left out. */
export function offersPosting(rights: MyRights | null, channel: LimitedChannel): boolean {
  return rights ? !postingBlock(rights, channel) : !channel.adminOnly;
}

/** Why I can't attach files here, or null when I can. */
export function filesBlock(rights: MyRights | null, channel?: LimitedChannel): string | null {
  return rights && !hasRight(rights, "ATTACH_FILES", channel?.id) ? "Your role can't attach files here." : null;
}

/** Why I can't add reactions here, or null when I can. */
export function reactionsBlock(rights: MyRights | null, channel?: LimitedChannel): string | null {
  return rights && !hasRight(rights, "ADD_REACTIONS", channel?.id) ? "Your role can't add reactions here." : null;
}

/** The seconds slow mode puts between two messages of mine here; 0 when it
 *  doesn't hold for me. Whoever looks after the channel is spared. */
export function slowModeFor(rights: MyRights | null, channel?: LimitedChannel): number {
  if (!rights || !channel || hasRight(rights, "MANAGE_MESSAGES", channel.id)) return 0;
  return channel.slowModeSeconds;
}

// ── What the relay answers ───────────────────────────────────────────────────

/** A clock time, with the day when it isn't today. */
export function momentLabel(at: number, now = Date.now()): string {
  const then = new Date(at);
  const time = then.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (then.toDateString() === new Date(now).toDateString()) return time;
  const sameYear = then.getFullYear() === new Date(now).getFullYear();
  const day = then.toLocaleDateString([], { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
  return `${day}, ${time}`;
}

/** "Slow mode is on. You can post again …": in seconds while that is easy to
 *  read, by the clock after that. */
export function slowModeLine(until: number, now = Date.now()): string {
  const left = Math.max(1, Math.ceil((until - now) / 1000));
  const when = left < 120 ? `in ${left} second${left === 1 ? "" : "s"}` : `at ${momentLabel(until, now)}`;
  return `Slow mode is on. You can post again ${when}.`;
}

/** The unix second a refusal ends with, when what it is about ends by itself. */
function refusalEnd(message: string): number | null {
  const at = /(?:until|at) (\d{9,})\s*$/.exec(message);
  return at ? Number(at[1]) : null;
}

/** When slow mode lets me post again, as the relay told it (unix seconds). */
export function slowModeEnd(message: string): number | null {
  return /\bslow mode\b/.test(message) ? refusalEnd(message) : null;
}

/** The relay's refusal of something posted in a space, for whoever posted it. */
export function postRefusal(message: string, now = Date.now()): string {
  const until = refusalEnd(message);
  if (/\bslow mode\b/.test(message) && until) return slowModeLine(until * 1000, now);
  if (/\bmuted\b/.test(message)) {
    return until ? `You're muted in this space until ${momentLabel(until * 1000, now)}.` : "You're muted in this space.";
  }
  if (/not a member/.test(message)) {
    return message.includes("banned") ? "You're banned from this space." : "You're not a member of this space.";
  }
  // The relay's own words, without the prefix meant for machines.
  const said = message.replace(/^[a-z][a-z-]*:\s*/i, "").trim();
  if (!said) return "The space's relay refused this.";
  return said[0].toUpperCase() + said.slice(1) + (/[.!?]$/.test(said) ? "" : ".");
}
