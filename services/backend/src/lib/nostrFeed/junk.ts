/**
 * Is a note worth a place, by what it says alone? Pure and cheap. Hiding a real
 * note is worse than letting a bad one through (the ranking is a second net),
 * so each rule names a shape that people do not write.
 *
 * Every pattern here runs over text a stranger chose. They have no nested
 * repeats, so none of them can be made slow by it.
 */
import { createHash } from "node:crypto";
import { quoted } from "./acts.js";
import type { FeedEvent } from "./event.js";
import { LIMITS } from "./params.js";

export const JUNK_REASONS = [
  "empty", "too long", "machine data", "gibberish", "link farm", "spam site", "mention bomb", "hashtag wall",
] as const;
export type JunkReason = (typeof JUNK_REASONS)[number];

const ENTITY = /(?:nostr:)?(?:npub1|nprofile1|note1|nevent1|naddr1|nrelay1)[0-9a-z]+/gi;
const URL_RUN = /https?:\/\/[^\s<>"']+/gi;
/** Farms glue links together: each scheme starts a new one. */
const URL_START = /https?:\/\//gi;
const HASHTAG = /#[\p{L}\p{N}_]+/gu;
const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu;
/** Shown as nothing, used to make the same text look different. */
const INVISIBLE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0E\uFEFF\uFFA0\u{E0000}-\u{E007F}]/gu;
const MEDIA = /\.(?:jpe?g|png|gif|webp|avif|svg|mp4|mov|webm|m4v|mp3|m4a|ogg|wav|flac)(?:[?#]|$)/i;

/** Parts of a host name that belong to known link farms, under any ending. */
const SPAM_HOSTS = new Set(["aepiot", "allgraph", "headlines-world"]);

const SENSITIVE_TAGS = new Set(["nsfw", "porn", "xxx"]);

/** The words alone: no links, names, hashtags, emoji or invisible characters. */
export function words(content: string): string {
  return content
    .replace(INVISIBLE, "")
    .replace(ENTITY, " ")
    .replace(URL_RUN, " ")
    .replace(HASHTAG, " ")
    .replace(EMOJI, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isMachineData(content: string): boolean {
  const text = content.trim();
  const first = text[0];
  if (first === "{" || first === "[") {
    const last = text[text.length - 1];
    if ((last === "}" || last === "]") && (text.includes('":') || text.startsWith('["'))) return true;
  }
  // Base64, hex, a token: long and without one space. A link is not that.
  if (text.length >= 60 && !/\s/.test(text) && /^[\x21-\x7e]+$/.test(text) && !/https?:\/\//i.test(text)) return true;
  // The same with line breaks every so many characters.
  if (text.length >= 200) {
    const pieces = text.split(/\s+/);
    if (pieces.every((p) => p.length >= 40 && /^[A-Za-z0-9+/=_-]+$/.test(p))) return true;
  }
  return false;
}

/** One character over and over, or hardly a letter in a long text. */
function isGibberish(text: string): boolean {
  const solid = text.replace(/\s/g, "");
  if (solid.length <= 20) return false;
  const counts = new Map<string, number>();
  let most = 0;
  for (const ch of solid) {
    const n = (counts.get(ch) ?? 0) + 1;
    counts.set(ch, n);
    if (n > most) most = n;
  }
  return most / solid.length > 0.7;
}

function hosts(content: string): string[] {
  return [...content.matchAll(/https?:\/\/([^/\s:?#"'<>]+)/gi)].map((m) => m[1].toLowerCase());
}

/** Why the note has no place in any list, or null. */
export function junkReason(e: FeedEvent): JunkReason | null {
  if (e.content.length > LIMITS.content || e.tags.length > LIMITS.tags) return "too long";
  let tagChars = 0;
  for (const tag of e.tags) for (const value of tag) {
    tagChars += value.length;
    if (value.length > LIMITS.tagValue || tagChars > LIMITS.tagChars) return "too long";
  }
  const visible = e.content.replace(INVISIBLE, "").trim();
  if (visible === "") return "empty";
  if (isMachineData(visible)) return "machine data";
  if (hosts(visible).some((host) => host.split(".").some((part) => SPAM_HOSTS.has(part)))) return "spam site";

  const text = words(visible);
  const wordCount = text === "" ? 0 : text.split(" ").length;
  const links = visible.match(URL_START)?.length ?? 0;
  const media = visible.match(URL_RUN)?.filter((u) => MEDIA.test(u)).length ?? 0;
  if (links - media >= 3 && wordCount <= 4) return "link farm";
  if (isGibberish(text)) return "gibberish";

  const people = new Set(e.tags.filter((t) => t[0] === "p").map((t) => t[1])).size;
  if (people > LIMITS.mentions) return "mention bomb";
  const tags = Math.max(
    new Set(e.tags.filter((t) => t[0] === "t").map((t) => t[1]?.toLowerCase())).size,
    visible.match(HASHTAG)?.length ?? 0,
  );
  if (tags > LIMITS.hashtags && wordCount < tags * 3) return "hashtag wall";
  return null;
}

const hash = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 22);

/** Letters that look alike are one letter, so a swap does not make a new text. */
const LOOKALIKES: Record<string, string> = {
  а: "a", е: "e", о: "o", р: "p", с: "c", х: "x", у: "y", і: "i", ѕ: "s", ј: "j", к: "k", м: "m", т: "t", в: "b", н: "h",
  α: "a", ο: "o", ε: "e", ι: "i", ν: "v", ρ: "p", τ: "t", υ: "u", κ: "k",
};

/**
 * The same for two notes that say the same: case, accents, numbers, signs,
 * links and look-alike letters are ignored, and so is everything after the
 * first 80 letters. Null for a short one: many people say "good morning".
 */
export function textKey(e: FeedEvent): string | null {
  const letters = words(e.content)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[а-яіѕјα-ω]/gu, (ch) => LOOKALIKES[ch] ?? ch)
    .replace(/[^\p{L}]+/gu, "");
  return letters.length < 25 ? null : hash(letters.slice(0, 80));
}

/** What a note is about, when it is about a link or another note: what it
 *  quotes, else its first link that is not a picture, without tracking. */
export function storyKey(e: FeedEvent): string | null {
  const quote = quoted(e);
  if (quote) return hash(`note ${quote}`);
  for (const [raw] of e.content.matchAll(URL_RUN)) {
    if (MEDIA.test(raw)) continue;
    try {
      const url = new URL(raw);
      const video = url.searchParams.get("v");
      const host = url.hostname.toLowerCase().replace(/^(?:www|m)\./, "");
      return hash(`${host}${url.pathname.replace(/\/$/, "")}${video ? `?v=${video}` : ""}`);
    } catch {
      continue;
    }
  }
  return null;
}

/** The author says so: NIP-36, its label form, or the usual hashtags. */
export function isSensitive(tags: string[][]): boolean {
  return tags.some(
    ([name, value, more]) =>
      name === "content-warning" ||
      (name === "L" && value === "content-warning") ||
      (name === "l" && more === "content-warning") ||
      (name === "t" && value !== undefined && SENSITIVE_TAGS.has(value.toLowerCase())),
  );
}
