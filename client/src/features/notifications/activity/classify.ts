import { shortcodeOf } from "@/features/emoji/customEmoji";
import { parseThreadRef, repostTargetId } from "@ishtarservices/core";
import { tagsCrowd } from "@/lib/content/replies";
import { readPublishedAt } from "@/lib/nostr/publishedAt";
import type { NostrEvent } from "@/types/nostr";

/**
 * What an event that tags me means to me. Pure: the caller supplies what it
 * knows about the note being answered. Zap receipts are not decided here;
 * they need the checks in `lib/lightning/verifiedZap.ts` before anyone is named.
 */
export type ActivityKind = "reply" | "mention" | "reaction" | "repost";

export interface ActivityItem {
  kind: ActivityKind;
  /** The note a click opens: the reply or the mention itself, or my note
   *  that was reacted to or reposted. */
  noteId: string;
  /** The note of mine it is about (reaction, repost, reply), when known. */
  targetId?: string;
  /** A reaction's emoji ("+" for a like). */
  emoji?: string;
}

const lastTagValue = (event: NostrEvent, name: string): string | undefined => {
  for (let i = event.tags.length - 1; i >= 0; i--) {
    if (event.tags[i][0] === name && event.tags[i][1]) return event.tags[i][1];
  }
  return undefined;
};

const firstTagValue = (event: NostrEvent, name: string): string | undefined =>
  event.tags.find((t) => t[0] === name && t[1])?.[1];

/** NIP-25 content as shown: a like, a downvote (never shown), or a short
 *  emoji / shortcode. Anything longer is someone's text, not a reaction. */
export function reactionEmoji(content: string): string | null {
  const c = content.trim();
  if (c === "" || c === "+") return "+";
  if (c === "-") return null;
  return shortcodeOf(c) || [...c].length <= 16 ? c : "+";
}

const HEX64 = /^[0-9a-f]{64}$/;

/** The author of the note an embedded repost carries, when it carries one. */
function embeddedAuthor(event: NostrEvent): string | undefined {
  if (!event.content.startsWith("{")) return undefined;
  try {
    const inner = JSON.parse(event.content) as { pubkey?: unknown };
    return typeof inner?.pubkey === "string" ? inner.pubkey : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Was the note `targetId` mine? Answered from what this device holds, else
 * from what the event says: the author of the note it points at (a reply's
 * e tag may carry it, NIP-10), else its last p tag (NIP-25 and NIP-18 put
 * the note's author there; NIP-10 appends it to the thread's people).
 */
function targetIsMine(
  event: NostrEvent,
  me: string,
  targetId: string,
  authorOf: (id: string) => string | undefined,
  hinted?: string,
): boolean {
  const author = authorOf(targetId) ?? hinted;
  if (author !== undefined) return author === me;
  return lastTagValue(event, "p") === me;
}

/**
 * Turn an event that tags `me` into activity, or null.
 * `authorOf` answers who wrote a note this device holds (undefined when it
 * does not). Clients copy a note's people onto what answers it, so being
 * tagged is not enough: a reaction to someone else's note that tags me is
 * not a reaction to my note, and a reply in a thread I am only part of is
 * a mention, not a reply to me. A note that tags a crowd mentions nobody:
 * whoever answers one tags all of them again.
 */
export function classifyActivity(
  event: NostrEvent,
  me: string,
  authorOf: (id: string) => string | undefined,
): ActivityItem | null {
  if (event.pubkey === me) return null;
  if (!event.tags.some((t) => t[0] === "p" && t[1] === me)) return null;

  switch (event.kind) {
    case 1: {
      const mention: ActivityItem | null = tagsCrowd(event) ? null : { kind: "mention", noteId: event.id };
      const ref = parseThreadRef(event);
      const parentId = ref.replyId ?? ref.rootId ?? undefined;
      if (!parentId || !HEX64.test(parentId)) return mention;
      const hinted = event.tags.find((t) => t[0] === "e" && t[1] === parentId && HEX64.test(t[4] ?? ""))?.[4];
      if (!targetIsMine(event, me, parentId, authorOf, hinted)) return mention;
      return { kind: "reply", noteId: event.id, targetId: parentId };
    }
    case 7: {
      // A reaction to a space chat message is shown on the message itself.
      if (firstTagValue(event, "h") || firstTagValue(event, "k") === "9") return null;
      const target = lastTagValue(event, "e");
      if (!target || !HEX64.test(target)) return null;
      if (!targetIsMine(event, me, target, authorOf)) return null;
      const emoji = reactionEmoji(event.content);
      if (emoji === null) return null;
      return { kind: "reaction", noteId: target, targetId: target, emoji };
    }
    case 6:
    case 16: {
      const target = repostTargetId(event);
      if (!target || !HEX64.test(target)) return null;
      if (!targetIsMine(event, me, target, authorOf, embeddedAuthor(event))) return null;
      return { kind: "repost", noteId: target, targetId: target };
    }
    default:
      return null;
  }
}

/** Kinds a subscribed author's news comes in: notes and music releases. */
export const RELEASE_KINDS: ReadonlySet<number> = new Set([31683, 33123]);

export type WatchedItem =
  | { kind: "post"; noteId: string }
  | { kind: "release"; address: string; release: "track" | "project"; title?: string; project?: string };

/**
 * What an event of someone I subscribe to means to me, or null. `since` is
 * when I subscribed: nothing older is news.
 * - A top-level public note is a post. A reply is not (I asked to hear when
 *   they say something, not every thread they join), nor a note in a space
 *   (the space's own notifications cover it).
 * - A track or project is a release, known by its address so an edit is
 *   never a second release (the caller also remembers the addresses it has
 *   seen, since a track's `created_at` is its latest edit). Private and
 *   unlisted ones are not announced, nor a version that says it is a revision,
 *   nor audio kept off the author's catalogue (`offCatalogue`).
 *   A track names its project (`project`) when it belongs to one.
 */
/** Audio its author keeps off their catalogue (`["catalog","none"]`): a clip
 *  attached to a note, or posted only into a space. Not a release of theirs;
 *  the note, or the space, is what announces it. */
export function offCatalogue(event: NostrEvent): boolean {
  return event.tags.some((t) => t[0] === "catalog" && t[1] === "none");
}

export function classifyWatched(event: NostrEvent, me: string, since: number | undefined): WatchedItem | null {
  if (since === undefined || event.pubkey === me || event.created_at < since) return null;
  if (event.kind === 1) {
    if (firstTagValue(event, "h")) return null;
    const ref = parseThreadRef(event);
    if (ref.replyId || ref.rootId) return null;
    return { kind: "post", noteId: event.id };
  }
  if (RELEASE_KINDS.has(event.kind)) {
    const address = releaseAddress(event);
    if (!address) return null;
    const visibility = firstTagValue(event, "visibility");
    if (visibility === "private" || visibility === "unlisted") return null;
    if (firstTagValue(event, "revision_summary") !== undefined) return null;
    if (offCatalogue(event)) return null;
    // A version of a release first published before I subscribed is an edit.
    const first = readPublishedAt(event);
    if (first !== undefined && first < since) return null;
    const project =
      event.kind === 31683
        ? event.tags.find((t) => t[0] === "a" && typeof t[1] === "string" && t[1].startsWith("33123:"))?.[1]
        : undefined;
    return {
      kind: "release",
      address,
      release: event.kind === 31683 ? "track" : "project",
      title: firstTagValue(event, "title"),
      ...(project ? { project } : {}),
    };
  }
  return null;
}

/** A track's or project's address (`kind:pubkey:d`), or null. */
export function releaseAddress(event: NostrEvent): string | null {
  if (!RELEASE_KINDS.has(event.kind)) return null;
  const d = event.tags.find((t) => t[0] === "d")?.[1];
  return d ? `${event.kind}:${event.pubkey}:${d}` : null;
}

export interface ThreadReplyItem {
  kind: "thread_reply";
  noteId: string;
  rootId: string;
}

/**
 * A reply in a thread I follow, or null. `followedAt` answers when I began
 * following a root (undefined when I don't): older replies are not news.
 */
export function classifyThreadReply(
  event: NostrEvent,
  me: string,
  followedAt: (rootId: string) => number | undefined,
): ThreadReplyItem | null {
  if (event.kind !== 1 || event.pubkey === me) return null;
  const rootId = parseThreadRef(event).rootId;
  if (!rootId || !HEX64.test(rootId) || rootId === event.id) return null;
  const since = followedAt(rootId);
  if (since === undefined || event.created_at < since) return null;
  return { kind: "thread_reply", noteId: event.id, rootId };
}
