import { builtinEmoji, shortcodeOf } from "@/features/emoji/customEmoji";
import { npubEncode } from "nostr-tools/nip19";
import type { InAppNotification } from "@/store/slices/notificationSlice";

/**
 * The words of a notification, built when it is shown so a name that loads
 * later replaces the short key it was raised with. The bell, the toast and
 * the system notification all use it. Kinds raised before this existed (DMs,
 * chat mentions…) keep the title and body they were stored with.
 */
export interface NotificationText {
  title: string;
  body: string;
}

/** A display name, or a short npub while the profile is unknown. */
export function nameOrKey(name: string | undefined, pubkey: string | undefined): string {
  if (name) return name;
  if (!pubkey) return "Someone";
  if (!/^[0-9a-f]{64}$/.test(pubkey)) return `${pubkey.slice(0, 8)}…`;
  const npub = npubEncode(pubkey);
  return `${npub.slice(0, 10)}…${npub.slice(-4)}`;
}

/** "Ada", "Ada and 1 other", "Ada and 3 others". */
function andOthers(name: string, count: number): string {
  if (count <= 1) return name;
  return `${name} and ${count - 1} ${count === 2 ? "other" : "others"}`;
}

function reactionWord(detail: string | undefined): string {
  if (!detail || detail === "+") return "liked your note";
  // A notification has no pictures: one of the built-in emoji is put in words.
  const label = builtinEmoji(shortcodeOf(detail) ?? "")?.label;
  return label ? `reacted “${label}”` : `reacted ${detail}`;
}

/** `name` is the newest actor's display name (see `nameOrKey`). */
export function describeNotification(n: InAppNotification, name: string): NotificationText {
  const count = n.count ?? 1;
  // In an entry of several, whose words are shown. There may be none.
  const said = n.body && `${name}: ${n.body}`;
  switch (n.type) {
    case "reply":
      return count > 1
        ? { title: `${count} replies to your note`, body: said }
        : { title: `${name} replied to you`, body: n.body };
    case "reaction":
      return count > 1
        ? { title: `${andOthers(name, count)} reacted to your note`, body: n.body }
        : { title: `${name} ${reactionWord(n.detail)}`, body: n.body };
    case "repost":
      return { title: `${andOthers(name, count)} reposted your note`, body: n.body };
    case "post":
      return count > 1
        ? { title: `${name} posted ${count} notes`, body: n.body }
        : { title: `${name} posted`, body: n.body };
    case "release":
      return count > 1
        ? { title: `${name} released new music`, body: n.body }
        : { title: `${name} released a new ${n.detail === "project" ? "project" : "track"}`, body: n.body };
    case "thread_reply":
      return count > 1
        ? { title: `${count} new replies in a thread you follow`, body: said }
        : { title: `${name} replied in a thread you follow`, body: n.body };
    case "zap":
      // A received zap carries its sats; the zap-sent confirmation does not.
      if (n.detail) return { title: `${name} zapped you ${n.detail} sats`, body: n.body };
      return { title: n.title, body: n.body };
    case "friend_request":
      // Without the button to accept it is the answer to a request of mine.
      return n.actionType === "accept_friend"
        ? { title: `${name} sent you a friend request`, body: n.body }
        : { title: `${name} accepted your friend request`, body: "" };
    case "mention":
      if (n.noteId) return { title: `${name} mentioned you`, body: n.body };
      return { title: n.title, body: n.body };
    case "space_post":
      return count > 1
        ? { title: `${count} new posts${n.detail ? ` in ${n.detail}` : ""}`, body: said }
        : { title: `${name} posted${n.detail ? ` in ${n.detail}` : ""}`, body: n.body };
    case "chat":
      if (n.groupKey && count > 1) {
        return { title: `${count} new messages${n.detail ? ` in ${n.detail}` : ""}`, body: said };
      }
      if (n.groupKey) return { title: `${name}${n.detail ? ` in ${n.detail}` : ""}`, body: n.body };
      return { title: n.title, body: n.body };
    default:
      return { title: n.title, body: n.body };
  }
}

/** The actor whose name leads the text. */
export function leadActor(n: InAppNotification): string | undefined {
  return n.actors?.[0] ?? n.actorPubkey;
}
