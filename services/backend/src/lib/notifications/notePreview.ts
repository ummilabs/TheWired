/**
 * What a public note says, in the few words a push has room for.
 *
 * A push body used to be the note's text with every URL turned into
 * "[link]" and every `nostr:` entity into "@mention": a note that was only a
 * picture read "[link]", and "cc nostr:npub1…" read "cc @mention". Here a
 * media URL is named for what it is (a photo, a video, a gif, an audio
 * clip), any other URL is shown as its site, a mentioned person by their
 * name, and a quoted note is counted instead of printed.
 *
 * PURE: names come from the caller (the emitter looks them up in the profile
 * cache). Only ever fed PUBLIC relay content — the callers gate that.
 */

import { nip19 } from "nostr-tools";

export type MediaNoun = "photo" | "video" | "gif" | "audio";

export interface NoteSummary {
  /** The words: media URLs and quoted notes removed, other URLs as their
   *  site, mentions as `@name`; whitespace collapsed; NOT capped. */
  text: string;
  /** `text` minus the sites — empty when the note was only links / media. */
  words: string;
  /** Attached media, in order. */
  media: MediaNoun[];
  /** Sites of the non-media links, in order (`www.` dropped). */
  links: string[];
  /** Notes / addresses quoted through a `nostr:` entity. */
  quotes: number;
}

export interface SummarizeOptions {
  /** The note's own tags: `imeta` names the type of a URL that has no file
   *  extension (a Blossom hash URL), and `#[n]` points into them. */
  tags?: string[][];
  /** Display name of a mentioned pubkey; undefined = not known. */
  nameOf?: (pubkey: string) => string | undefined;
}

/** Shown for a person the profile cache has no name for — never a hex or
 *  npub stub. */
export const UNKNOWN_NAME = "someone";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "avif", "heic", "heif", "bmp", "svg"]);
const VIDEO_EXT = new Set(["mp4", "mov", "webm", "m4v", "mkv", "avi", "m3u8"]);
const AUDIO_EXT = new Set(["mp3", "m4a", "wav", "ogg", "flac", "aac", "opus"]);

/** Generous on purpose: a truncated or mistyped entity still matches whole
 *  (and then fails to decode → "@someone"), instead of leaving its tail in
 *  the text. */
const BECH32 = "[a-z0-9]+";
/** What may stand before an entity. Without `nostr:` it has to start a word
 *  and be long enough to be one: "Note10" and "footnote12" are words. */
const ENTITY_START = (hrps: string) => `(?:nostr:|(?:@|(?<!\\w))(?=(?:${hrps})1[a-z0-9]{20}))`;
const ANY_HRP = "npub|nprofile|note|nevent|naddr";
/** One pass over everything a note can carry besides words: a URL, a
 *  `nostr:` entity (the prefix is optional in the wild, and some clients
 *  write `@npub1…`), or a legacy `#[n]` tag reference. */
const TOKEN_RE = new RegExp(
  `(https?:\\/\\/[^\\s<>"']+)|(${ENTITY_START(ANY_HRP)}(${ANY_HRP})1${BECH32})|(#\\[(\\d{1,3})\\])`,
  "gi",
);
const ENTITY_RE = new RegExp(`${ENTITY_START("npub|nprofile")}(?:npub|nprofile)1${BECH32}`, "gi");
/** Punctuation that ends a sentence, not a URL. */
const TRAILING_PUNCT = new Set(".,!?;:)]}'\"");

/** Where a URL's trailing punctuation starts. A scan from the end: the
 *  regex form restarts at every character of a long run of dots, which is
 *  quadratic in text a stranger wrote. */
function urlEnd(url: string): number {
  let end = url.length;
  while (end > 0 && TRAILING_PUNCT.has(url[end - 1])) end -= 1;
  return end;
}

/** A push shows about a hundred characters: only this much of a note is
 *  read for them, however long the note is. */
export const MAX_READ_CHARS = 8000;

function mimeNoun(mime: string): MediaNoun | null {
  const m = mime.toLowerCase();
  if (m === "image/gif") return "gif";
  if (m.startsWith("image/")) return "photo";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  return null;
}

/** NIP-92: `["imeta", "url <url>", "m <mime>", …]` → url → mime. */
function imetaMimes(tags: string[][] | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const tag of tags ?? []) {
    if (tag[0] !== "imeta") continue;
    let url: string | undefined;
    let mime: string | undefined;
    for (const field of tag.slice(1)) {
      if (typeof field !== "string") continue;
      if (field.startsWith("url ")) url = field.slice(4).trim();
      else if (field.startsWith("m ")) mime = field.slice(2).trim();
    }
    if (url && mime) out.set(url, mime);
  }
  return out;
}

function mediaNounOf(url: string, mimes: Map<string, string>): MediaNoun | null {
  const declared = mimes.get(url);
  if (declared) {
    const noun = mimeNoun(declared);
    if (noun) return noun;
  }
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const ext = /\.([a-z0-9]{2,5})$/i.exec(path)?.[1]?.toLowerCase();
  if (!ext) return null;
  if (ext === "gif") return "gif";
  if (IMAGE_EXT.has(ext)) return "photo";
  if (VIDEO_EXT.has(ext)) return "video";
  if (AUDIO_EXT.has(ext)) return "audio";
  return null;
}

function siteOf(url: string): string | null {
  try {
    const host = new URL(url).hostname.replace(/^www\./i, "");
    return host || null;
  } catch {
    return null;
  }
}

/** The pubkey a `npub1…` / `nprofile1…` names, or undefined. */
function pubkeyOfEntity(entity: string): string | undefined {
  try {
    const decoded = nip19.decode(entity);
    if (decoded.type === "npub") return decoded.data;
    if (decoded.type === "nprofile") return decoded.data.pubkey;
  } catch {
    // truncated or mistyped — not a person we can name
  }
  return undefined;
}

const stripPrefix = (token: string) => token.replace(/^(?:nostr:|@)/i, "");

/** The people a note's text mentions (`nostr:npub…`, `nostr:nprofile…`,
 *  `#[n]` → a `p` tag), in order, distinct, at most `max` — the names the
 *  emitter has to look up before the body can be written. */
export function mentionedInContent(raw: string, tags: string[][] = [], max = 8): string[] {
  const content = raw.slice(0, MAX_READ_CHARS);
  const out: string[] = [];
  const add = (pk: string | undefined) => {
    if (pk && /^[0-9a-f]{64}$/.test(pk) && !out.includes(pk) && out.length < max) out.push(pk);
  };
  for (const match of content.matchAll(ENTITY_RE)) add(pubkeyOfEntity(stripPrefix(match[0])));
  for (const match of content.matchAll(/#\[(\d{1,3})\]/g)) {
    const tag = tags[Number(match[1])];
    if (tag?.[0] === "p") add(tag[1]);
  }
  return out;
}

/** Pure: read a note's content into words, media, links and quotes. */
export function summarizeNote(content: string, opts: SummarizeOptions = {}): NoteSummary {
  const mimes = imetaMimes(opts.tags);
  const media: MediaNoun[] = [];
  const links: string[] = [];
  let quotes = 0;
  const mention = (pubkey: string | undefined) => `@${(pubkey && opts.nameOf?.(pubkey)) || UNKNOWN_NAME}`;

  /** `site` marks where a link's site stands in `text`, so `words` can drop it. */
  const SITE = "\u0000";
  const marked = content.slice(0, MAX_READ_CHARS).replace(
    TOKEN_RE,
    (whole: string, url?: string, entity?: string, hrp?: string, _ref?: string, index?: string) => {
      if (url) {
        const end = urlEnd(url);
        const tail = url.slice(end);
        const clean = url.slice(0, end);
        const noun = mediaNounOf(clean, mimes);
        if (noun) {
          media.push(noun);
          return " ";
        }
        const site = siteOf(clean);
        if (!site) return " ";
        links.push(site);
        return `${SITE}${site}${SITE}${tail}`;
      }
      if (entity && hrp) {
        const kind = hrp.toLowerCase();
        if (kind === "npub" || kind === "nprofile") return mention(pubkeyOfEntity(stripPrefix(entity)));
        quotes += 1; // note / nevent / naddr: a quoted note, never printed
        return " ";
      }
      if (index !== undefined) {
        const tag = opts.tags?.[Number(index)];
        if (tag?.[0] === "p") return mention(tag[1]);
        if (tag?.[0] === "e" || tag?.[0] === "a") {
          quotes += 1;
          return " ";
        }
      }
      return whole;
    },
  );

  const squash = (s: string) => s.replace(/\s+/g, " ").trim();
  const text = squash(marked.split(SITE).join(""));
  const words = squash(marked.replace(new RegExp(`${SITE}[^${SITE}]*${SITE}`, "g"), " "));
  // Punctuation left standing alone where a link or picture was ("look: ").
  const bare = /^[\s.,!?;:()[\]{}'"-]*$/.test(words) ? "" : words;
  return { text: bare ? text : squash(links.join(" ")), words: bare, media, links, quotes };
}

/** Cap a line; exported for the callers' own strings (titles, comments). */
export function capLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  // Never half an emoji: a cut inside a surrogate pair drops the pair.
  return `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

const SINGULAR: Record<MediaNoun, string> = { photo: "photo", video: "video", gif: "gif", audio: "audio clip" };
const ARTICLE: Record<MediaNoun, string> = { photo: "a", video: "a", gif: "a", audio: "an" };

/** "a photo", "3 photos", "an audio clip"; mixed kinds → "3 attachments". */
export function mediaPhrase(media: MediaNoun[]): string {
  if (media.length === 0) return "";
  const first = media[0];
  if (media.every((m) => m === first)) {
    return media.length === 1 ? `${ARTICLE[first]} ${SINGULAR[first]}` : `${media.length} ${SINGULAR[first]}s`;
  }
  return `${media.length} attachments`;
}

/** The noun in "liked your …": what the note IS when it has no words of
 *  its own — a photo, photos, a video, a gif, a link — else "note". */
export function targetNoun(summary: NoteSummary): string {
  if (summary.words) return "note";
  const { media } = summary;
  if (media.length > 0) {
    const first = media[0];
    if (!media.every((m) => m === first)) return "post";
    return media.length === 1 ? SINGULAR[first] : `${SINGULAR[first]}s`;
  }
  if (summary.links.length > 0) return "link";
  return "note";
}

/**
 * One line for a note: its words when it has any; otherwise what it
 * carries — "a photo", "a link to example.com", "a quoted note" — with
 * `verb` in front when the caller wants a sentence ("posted a photo").
 */
export function noteLine(summary: NoteSummary, max: number, verb?: string): string {
  if (summary.words) return capLine(summary.text, max);
  const lead = verb ? `${verb} ` : "";
  if (summary.media.length > 0) return `${lead}${mediaPhrase(summary.media)}`;
  if (summary.links.length > 0) return capLine(`${lead}a link to ${summary.links[0]}`, max);
  if (summary.quotes > 0) return verb ? "quoted a note" : "a quoted note";
  return "";
}
