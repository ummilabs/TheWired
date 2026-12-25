import { createSelector } from "@reduxjs/toolkit";
import type { RootState } from "@/store";
import type { MuteEntry } from "@/store/slices/identitySlice";

/**
 * What the person's mute list (NIP-51) hides from them. This is the only place
 * that decides it.
 *
 * Feeds, search, notifications and the AI's context leave out what `mutedBy`
 * names a reason for. A conversation shows `<Muted>` in its place, so that the
 * answers to it stay reachable.
 */
export type MutedBy = "account" | "thread" | "hashtag" | "word";

export interface MuteRules {
  /** The person: nothing they wrote is hidden from them. */
  me: string | null;
  /** Never holds `me`, whatever the list says. */
  accounts: ReadonlySet<string>;
  threads: ReadonlySet<string>;
  hashtags: ReadonlySet<string>;
  words: readonly string[];
}

export function muteRules(me: string | null, list: readonly MuteEntry[]): MuteRules {
  const of = (type: MuteEntry["type"]) => list.filter((m) => m.type === type && m.value).map((m) => m.value.toLowerCase());
  return {
    me,
    accounts: new Set(of("pubkey").filter((pubkey) => pubkey !== me)),
    threads: new Set(of("event")),
    hashtags: new Set(of("tag")),
    words: of("word"),
  };
}

export const selectMuteRules = createSelector(
  [(s: RootState) => s.identity.pubkey, (s: RootState) => s.identity.muteList],
  muteRules,
);

/** Something somebody wrote: an event, or a message given in its shape. */
export interface Written {
  id: string;
  kind?: number;
  pubkey: string;
  tags: readonly (readonly string[])[];
  content: string;
}

/** A release in that shape. Posts name it by its address, so that stands for
 *  its id. There is more to judge once it has been looked up. */
export function writtenRelease(
  address: string,
  release?: { eventId: string; title: string; hashtags?: readonly string[] },
): Written {
  const tags = release ? [["e", release.eventId], ...(release.hashtags ?? []).map((tag) => ["t", tag])] : [];
  return { id: address, pubkey: address.split(":")[1] ?? "", tags, content: release?.title ?? "" };
}

/** Follow lists, reposts, reactions, zap receipts: their content is data. */
const WORDLESS: ReadonlySet<number | undefined> = new Set([3, 6, 7, 16, 9735]);
/** Tags whose last value is read by people: titles, a summary, poll options. */
const READ_TAGS: ReadonlySet<string> = new Set(["title", "summary", "subject", "option"]);
/** Keys, ids and file hashes contain short words by accident. */
const MACHINE_TEXT = /(?:nostr:)?\w{32,}/gi;
/** A muted word that holds such text itself is looked for there as well. */
const IS_LONG = /\w{32}/;
/** Not the fragment of a link: "/#name", "page#name". */
const HASHTAG = /(?:^|[^\p{L}\p{M}\p{N}_/])#([\p{L}\p{M}\p{N}_]+)/gu;

/**
 * Why `event` is hidden, or null. `text` is what is shown of it, where that is
 * not its content (an edited message).
 *
 * A word is matched anywhere in the text, whatever its case: "cat" hides
 * "Catalogue" too. The backend matches words the same way before it sends a
 * push (`muteListService.ts`): keep the two alike.
 */
export function mutedBy(event: Written, rules: MuteRules, text = event.content): MutedBy | null {
  const { kind, pubkey, tags } = event;
  if (pubkey === rules.me) return null;
  // A repost names the author of what it repeats.
  const repeated = kind === 6 || kind === 16;
  if (rules.accounts.has(pubkey) || (repeated && tags.some((t) => t[0] === "p" && rules.accounts.has(t[1])))) {
    return "account";
  }
  if (rules.threads.has(event.id) || tags.some((t) => (t[0] === "e" || t[0] === "q") && rules.threads.has(t[1]))) {
    return "thread";
  }
  if (WORDLESS.has(kind)) return null;
  if (rules.hashtags.size > 0) {
    if (tags.some((t) => t[0] === "t" && rules.hashtags.has(t[1]?.toLowerCase()))) return "hashtag";
    for (const [, tag] of text.matchAll(HASHTAG)) if (rules.hashtags.has(tag.toLowerCase())) return "hashtag";
  }
  if (rules.words.length > 0) {
    const read = tags.filter((t) => READ_TAGS.has(t[0])).map((t) => t[t.length - 1]);
    const all = [text, ...read].join("\n").toLowerCase();
    const words = all.replace(MACHINE_TEXT, " ");
    if (rules.words.some((w) => (IS_LONG.test(w) ? all : words).includes(w))) return "word";
  }
  return null;
}

/** The line that stands in for what is hidden. */
export const MUTED_LABEL: Record<MutedBy, string> = {
  account: "Blocked message",
  thread: "Hidden: from a thread you muted",
  hashtag: "Hidden: has a hashtag you muted",
  word: "Hidden: has a word you muted",
};
