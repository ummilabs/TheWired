// NIP-25 reactions (kind 7) with NIP-30 custom emoji: what a reaction's
// content means, how a note's reactions are tallied, and how they read in a
// sentence. Pure; shared so every client counts and words reactions alike.
//
//   "" / "+"              a like
//   "-"                   a downvote: kept, but never shown, counted or notified
//   ":code:"              a NIP-30 custom emoji; its image rides in the
//                         reaction's ["emoji", code, url] tag
//   text with an emoji    its first emoji ("🔥🔥🔥" → "🔥")
//   any other text        a like (older clients sent "like", "lol", …)
//
// One person may react with several emoji. Counts are people, not events:
// stacked duplicates of one emoji by one person count once.

import type { NostrEvent } from "@ishtarservices/shared-types";

export const REACTION_LIKE = "+";
export const REACTION_DOWNVOTE = "-";

/** NIP-30 shortcode characters: letters, digits, "_" and "-". */
const SHORTCODE_RE = /^:([A-Za-z0-9_-]+):$/;

/** One emoji as people see it: a flag pair, a keycap, or a pictograph with
 *  its variation selector, skin tone, ZWJ joins and tag sequence. The one
 *  Unicode property it needs is Extended_Pictographic; the rest is ranges. */
const FIRST_EMOJI_RE =
  /[\u{1F1E6}-\u{1F1FF}]{2}|[#*0-9]\u{FE0F}?\u{20E3}|\p{Extended_Pictographic}(?:\u{FE0F}|[\u{1F3FB}-\u{1F3FF}])*(?:\u{200D}\p{Extended_Pictographic}(?:\u{FE0F}|[\u{1F3FB}-\u{1F3FF}])*)*[\u{E0020}-\u{E007F}]*/u;

/** A joined sequence longer than this is not an emoji anyone picked (the
 *  longest real ones are under 20): read as a like. */
const MAX_EMOJI = 32;

export function isCustomEmojiCode(content: string): boolean {
  return SHORTCODE_RE.test(content);
}

/** ":blob_wave:" → "blob_wave" (anything else comes back unchanged). */
export function shortcodeName(content: string): string {
  return SHORTCODE_RE.exec(content)?.[1] ?? content;
}

/** A kind-7's content as it should be read (see the header). Never throws;
 *  a long string costs one regex scan. */
export function normalizeReactionContent(raw: string | null | undefined): string {
  const content = (raw ?? "").trim();
  if (content === "" || content === REACTION_LIKE) return REACTION_LIKE;
  if (content === REACTION_DOWNVOTE) return REACTION_DOWNVOTE;
  if (isCustomEmojiCode(content)) return content;
  const emoji = FIRST_EMOJI_RE.exec(content)?.[0];
  return emoji && emoji.length <= MAX_EMOJI ? emoji : REACTION_LIKE;
}

/** Identity of one reaction kind on a note: the content, plus the image for
 *  a custom emoji, so two packs' ":fire:" stay apart. */
export function reactionKey(content: string, emojiUrl?: string): string {
  return emojiUrl && isCustomEmojiCode(content) ? `${content} ${emojiUrl}` : content;
}

/** Kind-7 target: the LAST "e" tag (NIP-25). */
export function reactionTargetId(event: Pick<NostrEvent, "tags">): string | undefined {
  let target: string | undefined;
  for (const tag of event.tags) if (tag[0] === "e" && tag[1]) target = tag[1];
  return target;
}

/** What a repost (NIP-18, kinds 6 and 16) is about: its LAST "e" tag too.
 *  It should have one. Old Damus versions first copied those of the reposted
 *  note, so in their repost of a reply the first one is the thread's root. */
export const repostTargetId = reactionTargetId;

/** NIP-30: the image URL a ":code:" reaction names in its matching
 *  ["emoji", code, url] tag. Undefined for anything else. The URL is raw:
 *  run it through the client's own image policy before loading it. */
export function reactionEmojiUrl(event: Pick<NostrEvent, "content" | "tags">): string | undefined {
  const content = event.content.trim();
  if (!isCustomEmojiCode(content)) return undefined;
  const url = event.tags.find((t) => t[0] === "emoji" && `:${t[1]}:` === content)?.[2];
  return url || undefined;
}

/** A kind-7's tags: e + p name the target and its author (one p only; the
 *  push pipeline notifies every p), `a` addresses an addressable target so
 *  the reaction survives its edits, `k` is the target's kind, and a ":code:"
 *  content carries its ["emoji", code, url] tag. Pass only an `emojiUrl`
 *  your image policy accepts; without one, no emoji tag is written. */
export function buildReactionTags(
  target: Pick<NostrEvent, "id" | "pubkey" | "kind" | "tags">,
  content: string,
  emojiUrl?: string,
): string[][] {
  const tags: string[][] = [
    ["e", target.id],
    ["p", target.pubkey],
  ];
  if (target.kind >= 30000 && target.kind < 40000) {
    const d = target.tags.find((t) => t[0] === "d")?.[1];
    if (d !== undefined) tags.push(["a", `${target.kind}:${target.pubkey}:${d}`]);
  }
  tags.push(["k", String(target.kind)]);
  const code = SHORTCODE_RE.exec(content)?.[1];
  if (code && emojiUrl) tags.push(["emoji", code, emojiUrl]);
  return tags;
}

/** One reaction as a tally reads it: who, the normalized content, and the
 *  custom emoji's image when there is one. */
export interface ReactionInput {
  reactor: string;
  content: string;
  emojiUrl?: string;
}

/** One reaction kind on a note: how many people used it, and whether `me`
 *  is one of them. */
export interface ReactionTally {
  key: string;
  content: string;
  emojiUrl?: string;
  count: number;
  mine: boolean;
}

/** Reaction kinds on one note, counted by people. Downvotes drop out, and
 *  someone who sent one emoji twice counts once. First-seen order, or the
 *  most people first with `sort: "count"` (ties keep first-seen order). */
export function tallyReactions(
  reactions: Iterable<ReactionInput>,
  me?: string | null,
  opts?: { sort?: "count" },
): ReactionTally[] {
  const out: ReactionTally[] = [];
  const byKey = new Map<string, { tally: ReactionTally; people: Set<string> }>();
  for (const r of reactions) {
    const content = normalizeReactionContent(r.content);
    if (content === REACTION_DOWNVOTE) continue;
    const emojiUrl = isCustomEmojiCode(content) ? r.emojiUrl : undefined;
    const key = reactionKey(content, emojiUrl);
    let slot = byKey.get(key);
    if (!slot) {
      slot = { tally: { key, content, count: 0, mine: false, ...(emojiUrl ? { emojiUrl } : null) }, people: new Set() };
      byKey.set(key, slot);
      out.push(slot.tally);
    }
    if (slot.people.has(r.reactor)) continue;
    slot.people.add(r.reactor);
    slot.tally.count += 1;
    if (me && r.reactor === me) slot.tally.mine = true;
  }
  if (opts?.sort === "count") {
    const order = new Map(out.map((t, i) => [t, i]));
    out.sort((a, b) => b.count - a.count || (order.get(a) ?? 0) - (order.get(b) ?? 0));
  }
  return out;
}

/** How many people reacted at all (any kind but a downvote), each once. */
export function reactionPeopleCount(reactions: Iterable<Pick<ReactionInput, "reactor" | "content">>): number {
  const people = new Set<string>();
  for (const r of reactions) {
    if (normalizeReactionContent(r.content) !== REACTION_DOWNVOTE) people.add(r.reactor);
  }
  return people.size;
}

/** "liked your note" / "reacted 🔥 to your note" / "reacted :lurk: to your
 *  note". `noun` is what was reacted to ("your note", "your message"). */
export function reactionPhrase(content: string | undefined, noun: string): string {
  const normalized = normalizeReactionContent(content);
  if (normalized === REACTION_LIKE || normalized === REACTION_DOWNVOTE) return `liked ${noun}`;
  return `reacted ${normalized} to ${noun}`;
}

/** The verb for several reactions to one thing ("luna and 3 others …"):
 *  all likes → "liked your note"; otherwise up to three distinct kinds, a
 *  like drawn as ♥ ("reacted 🔥 ♥ 😭 to your note"). Downvotes drop out. */
export function reactionsPhrase(contents: readonly string[], noun: string): string {
  const kinds: string[] = [];
  for (const raw of contents) {
    const content = normalizeReactionContent(raw);
    if (content === REACTION_DOWNVOTE || kinds.includes(content)) continue;
    kinds.push(content);
  }
  if (kinds.length === 0 || kinds.every((k) => k === REACTION_LIKE)) return `liked ${noun}`;
  const shown = kinds.slice(0, 3).map((k) => (k === REACTION_LIKE ? "♥" : k));
  return `reacted ${shown.join(" ")} to ${noun}`;
}
