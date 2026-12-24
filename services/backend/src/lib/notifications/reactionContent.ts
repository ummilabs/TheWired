/**
 * What a kind-7's content means (NIP-25), for the reaction push.
 *
 *   "" / "+"              a like
 *   "-"                   a downvote: never pushed
 *   ":code:"              a NIP-30 custom emoji (an image a push can't show)
 *   anything with emoji   its first emoji ("🔥🔥🔥" → "🔥")
 *   plain text            a like (older clients sent "like", "lol", …)
 *
 * Clients read content the same way (core's nostr/reactions.ts), so the push, the activity
 * row and the note's pills all agree on what was sent. Content is
 * attacker-controlled: only a single emoji ever reaches a push title.
 */

const SHORTCODE_RE = /^:[A-Za-z0-9_-]+:$/;

/** One emoji as people see it: a flag pair, a keycap, or a pictograph with
 *  its variation selector, skin tone, ZWJ joins and tag sequence. */
const FIRST_EMOJI_RE =
  /[\u{1F1E6}-\u{1F1FF}]{2}|[#*0-9]\u{FE0F}?\u{20E3}|\p{Extended_Pictographic}(?:\u{FE0F}|[\u{1F3FB}-\u{1F3FF}])*(?:\u{200D}\p{Extended_Pictographic}(?:\u{FE0F}|[\u{1F3FB}-\u{1F3FF}])*)*[\u{E0020}-\u{E007F}]*/u;

/** Longer content is not read at all (a like): no scan of a megabyte. */
const MAX_SCAN = 256;

/** A joined sequence longer than this is not an emoji anyone picked. (The
 *  longest real ones, a family or a subdivision flag, are under 20.) */
const MAX_EMOJI = 32;

export type ReactionContent =
  | { kind: "like" }
  | { kind: "downvote" }
  | { kind: "custom" }
  | { kind: "emoji"; emoji: string };

export function readReactionContent(raw: string | undefined): ReactionContent {
  const content = (raw ?? "").trim();
  if (content === "" || content === "+") return { kind: "like" };
  if (content === "-") return { kind: "downvote" };
  if (SHORTCODE_RE.test(content)) return { kind: "custom" };
  if (content.length > MAX_SCAN) return { kind: "like" };
  const emoji = FIRST_EMOJI_RE.exec(content)?.[0];
  return emoji && emoji.length <= MAX_EMOJI ? { kind: "emoji", emoji } : { kind: "like" };
}
