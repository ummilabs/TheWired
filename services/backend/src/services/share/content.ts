/**
 * Turns event text into display segments for the share pages: `nostr:` profile
 * refs become @names, event refs become "↗ post" links (or the quote card),
 * hashtags and https links are marked, and image URLs move out of the text
 * into the image list. Nothing here produces HTML; the template escapes every
 * segment.
 */
import { trimTrailing } from "../../lib/trimTrailing.js";
import { parseShareEntity, type ShareRef } from "./entity.js";

export type Seg =
  | { t: "text"; v: string }
  | { t: "mention"; name: string; href: string }
  | { t: "tag"; v: string }
  | { t: "link"; href: string; label: string }
  | { t: "ref"; href: string }
  | { t: "br" };

export interface ImageView {
  url: string;
  width: number | null;
  height: number | null;
  alt: string | null;
}

const TOKEN_RE =
  /(nostr:(?:npub1|nprofile1|note1|nevent1|naddr1)[02-9ac-hj-np-z]+)|(https:\/\/[^\s<>"'`]+)|((?<=^|[\s(])#[\p{L}\p{N}_]{1,64})|(\n)/giu;

/** Image URLs collected from a note's text; the page shows at most four. */
const MAX_TEXT_IMAGES = 8;

const IMAGE_EXT_RE = /\.(?:jpe?g|png|gif|webp|avif)(?:[?#][^\s]*)?$/i;

/** The longest address a page links to or loads. */
const MAX_URL_CHARS = 2000;

/** An https URL safe to put in an attribute, or null. */
export function safeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_URL_CHARS) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" || !u.hostname || u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** http(s), for og:image values copied from older music events. */
export function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_URL_CHARS) return null;
  try {
    const u = new URL(raw.trim());
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function isImageUrl(url: string): boolean {
  try {
    return IMAGE_EXT_RE.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Punctuation that ends the sentence around a link, not the link. */
const AFTER_LINK = ".,;:!?)]}";

/** Images named by `imeta` tags (url, dim WxH, alt). */
export function imetaImages(tags: string[][], field: "url" | "image" = "url"): ImageView[] {
  const out: ImageView[] = [];
  for (const tag of tags) {
    if (tag[0] !== "imeta") continue;
    const fields = new Map<string, string>();
    for (const part of tag.slice(1)) {
      if (typeof part !== "string") continue;
      const sp = part.indexOf(" ");
      if (sp > 0 && !fields.has(part.slice(0, sp))) fields.set(part.slice(0, sp), part.slice(sp + 1));
    }
    const mime = fields.get("m") ?? "";
    const raw = fields.get(field);
    const url = safeHttpsUrl(raw);
    if (!url) continue;
    if (field === "url" && mime && !mime.startsWith("image/")) continue;
    if (field === "url" && !mime && !isImageUrl(url)) continue;
    const dim = /^(\d{1,5})x(\d{1,5})$/.exec(fields.get("dim") ?? "");
    out.push({
      url,
      width: dim ? Number(dim[1]) : null,
      height: dim ? Number(dim[2]) : null,
      alt: fields.get("alt")?.slice(0, 300) ?? null,
    });
  }
  return out;
}

/** A video event's poster: imeta `image`, then the `thumb` / `image` tags. */
export function videoPoster(tags: string[][]): ImageView | null {
  const fromImeta = imetaImages(tags, "image")[0];
  if (fromImeta) return fromImeta;
  for (const name of ["thumb", "image"]) {
    const url = safeHttpsUrl(tags.find((t) => t[0] === name)?.[1]);
    if (url) return { url, width: null, height: null, alt: null };
  }
  return null;
}

/** Seconds from imeta `duration` or a `duration` tag. */
export function durationOf(tags: string[][]): number | null {
  const tag = tags.find((t) => t[0] === "duration")?.[1];
  let n = tag !== undefined ? Number(tag) : NaN;
  if (!Number.isFinite(n)) {
    for (const t of tags) {
      if (t[0] !== "imeta") continue;
      const d = t.find((p) => typeof p === "string" && p.startsWith("duration "));
      if (d) n = Number(d.slice(9));
    }
  }
  return Number.isFinite(n) && n > 0 && n < 1e7 ? n : null;
}

/** Every nostr ref in the text, in order. */
export interface TextRefs {
  profiles: string[];
  events: Array<{ bech32: string; ref: ShareRef }>;
}

export function scanRefs(content: string): TextRefs {
  const profiles: string[] = [];
  const events: TextRefs["events"] = [];
  for (const m of content.matchAll(TOKEN_RE)) {
    if (!m[1]) continue;
    const bech32 = m[1].slice(6);
    const ref = parseShareEntity(bech32);
    if (!ref) continue;
    if (ref.type === "profile") profiles.push(ref.pubkey);
    else events.push({ bech32, ref });
  }
  return { profiles, events };
}

export interface SegmentOptions {
  /** pubkey → display name. */
  names: Map<string, string>;
  /** The event ref that is shown as the quote card: dropped from the text. */
  skipRef?: string | null;
  /** Keep image URLs in the text (false moves them to `images`). */
  keepImages?: boolean;
  /** Visible characters, after which the text ends in "…". */
  maxChars: number;
}

export interface Segmented {
  segs: Seg[];
  /** Plain text: @names, #tags, links as written, no image URLs. */
  plain: string;
  /** https image URLs found in the text, in order. */
  images: string[];
  truncated: boolean;
}

/** Split note text into segments. */
export function segmentText(content: string, opts: SegmentOptions): Segmented {
  const segs: Seg[] = [];
  const images: string[] = [];
  let plain = "";
  let budget = opts.maxChars;
  let truncated = false;

  const pushText = (v: string) => {
    if (budget <= 0 || v.length === 0) {
      if (v.trim()) truncated = true;
      return;
    }
    let text = v;
    if (text.length > budget) {
      text = `${text.slice(0, budget).trimEnd()}…`;
      truncated = true;
    }
    budget -= text.length;
    const last = segs[segs.length - 1];
    if (last && last.t === "text") last.v += text;
    else segs.push({ t: "text", v: text });
    plain += text;
  };
  const pushSeg = (seg: Seg, visible: string) => {
    if (budget <= 0) {
      truncated = true;
      return;
    }
    budget -= visible.length;
    segs.push(seg);
    plain += visible;
  };

  let at = 0;
  const text = content.replace(/\r\n?/g, "\n");
  for (const m of text.matchAll(TOKEN_RE)) {
    // Past the budget only images still matter, and only the first few: stop
    // scanning, so a long note costs no more than a short one.
    if (budget <= 0 && (opts.keepImages || images.length >= MAX_TEXT_IMAGES)) {
      truncated = true;
      at = text.length;
      break;
    }
    const idx = m.index ?? 0;
    pushText(text.slice(at, idx));
    at = idx + m[0].length;
    if (m[1]) {
      const bech32 = m[1].slice(6);
      const ref = parseShareEntity(bech32);
      if (!ref) {
        pushText(m[1]);
      } else if (ref.type === "profile") {
        const name = opts.names.get(ref.pubkey) ?? shortNpubOf(bech32);
        pushSeg({ t: "mention", name, href: `/profile/${ref.pubkey}` }, `@${name}`);
      } else if (bech32 !== opts.skipRef) {
        pushSeg({ t: "ref", href: `/${bech32}` }, "↗ post");
      }
    } else if (m[2]) {
      // Too long to be a link, whatever it ends in: it stays text.
      const url = m[2].length > MAX_URL_CHARS ? m[2] : trimTrailing(m[2], AFTER_LINK);
      const rest = m[2].slice(url.length);
      const safe = safeHttpsUrl(url);
      if (safe && !opts.keepImages && isImageUrl(safe)) {
        images.push(safe);
      } else if (safe) {
        pushSeg({ t: "link", href: safe, label: url.replace(/^https:\/\//, "").slice(0, 60) }, url);
      } else {
        pushText(url);
      }
      pushText(rest);
    } else if (m[3]) {
      pushSeg({ t: "tag", v: m[3] }, m[3]);
    } else if (m[4]) {
      // A line break uses budget too, or 100k newlines would be 100k segments.
      if (budget > 0) {
        segs.push({ t: "br" });
        plain += "\n";
        budget -= 1;
      }
    }
  }
  pushText(text.slice(at));

  // Tidy: no leading/trailing line breaks, at most one blank line in a row.
  while (segs.length && (segs[0].t === "br" || (segs[0].t === "text" && !segs[0].v.trim()))) segs.shift();
  while (
    segs.length &&
    (segs[segs.length - 1].t === "br" || (segs[segs.length - 1].t === "text" && !(segs[segs.length - 1] as { v: string }).v.trim()))
  ) {
    segs.pop();
  }
  const tidy: Seg[] = [];
  let brs = 0;
  for (const s of segs) {
    if (s.t === "br") {
      brs += 1;
      if (brs > 2) continue;
    } else {
      brs = 0;
    }
    tidy.push(s);
  }
  return { segs: tidy, plain: plain.replace(/\n{3,}/g, "\n\n").trim(), images, truncated };
}

/** `npub1abcd…wxyz` from an npub/nprofile string. */
function shortNpubOf(bech32: string): string {
  return `${bech32.slice(0, 9)}…${bech32.slice(-4)}`;
}

/** Collapse whitespace and cap, for og:description. */
export function descriptionOf(plain: string, max = 200): string {
  const flat = plain.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

// ── Articles ────────────────────────────────────────────────────────────────

/** A link or image target: `(url)`, `(<url with spaces>)`, either with an
 *  optional `"title"`. Every part has a length cap, and none runs on over the
 *  character that opens another (`(`, `<`, and `[` in the labels below), so a
 *  text full of unclosed ones is read about once, not once for each of them.
 *  A url may hold parentheses that match: `…/wiki/Foo_(bar)`. */
const MD_TARGET = String.raw`\((?:<[^<>\n]{0,500}>|(?:[^()\s]|\([^()\s]{0,200}\)){0,500})(?:\s{1,10}"[^"\n]{0,200}")?\)`;
const IMAGE_MD = new RegExp(String.raw`!\[[^[\]\n]{0,300}\]` + MD_TARGET, "g");
const LINK_MD = new RegExp(String.raw`\[([^[\]\n]{0,300})\]` + MD_TARGET, "g");

/** Markdown inline syntax to plain text. Every pattern is bounded (no
 *  unbounded `.*?` between delimiters, no `[^x]*` scan per start position),
 *  so the work stays linear in the input: anyone can publish an article, and
 *  this runs on the request path. Callers also cap the input (see
 *  `articleExcerpt`). */
function stripInline(md: string): string {
  return md
    .replace(IMAGE_MD, "")
    .replace(LINK_MD, "$1")
    .replace(/<[^<>\n]{0,200}>/g, "")
    // Bold may hold single `*` (nested emphasis); the two alternatives never
    // match the same character, so this can't backtrack.
    .replace(/\*\*((?:[^*\n]|\*(?!\*)){1,300})\*\*/g, "$1")
    .replace(/(?<![\p{L}\p{N}])__([^_\n]{1,300})__(?![\p{L}\p{N}])/gu, "$1")
    .replace(/\*([^*\s](?:[^*\n]{0,300}[^*\s])?)\*/g, "$1")
    .replace(/(?<![\p{L}\p{N}])_([^_\s](?:[^_\n]{0,300}[^_\s])?)_(?![\p{L}\p{N}])/gu, "$1")
    .replace(/~~([^~\n]{1,300})~~/g, "$1")
    .replace(/`([^`\n]{0,300})`/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!>])/g, "$1");
}

function wordsIn(text: string): number {
  const m = text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu);
  return m ? m.length : 0;
}

export interface ArticleExcerpt {
  /** Up to `count` prose paragraphs, markdown stripped. */
  paragraphs: string[];
  totalWords: number;
  moreWords: number;
}

/** Longest article body read for an excerpt. Relays cap content near
 *  100 KB; anything past this only adds to the word count. */
const EXCERPT_SCAN_CHARS = 256 * 1024;

/** Images, then links' `](url)` parts, dropped before counting words so
 *  neither counts as prose (as `stripInline` would). Bounded, so linear. */
const IMAGE_MD_RE = IMAGE_MD;
const LINK_TARGET_RE = new RegExp(String.raw`\]` + MD_TARGET, "g");

/**
 * The first prose paragraphs of a markdown article and what's left. Only the
 * paragraphs shown go through `stripInline`, each capped before stripping;
 * the rest of the article is only word-counted. Work is linear in the length.
 */
export function articleExcerpt(markdown: string, count = 2, maxChars = 800): ArticleExcerpt {
  const body = markdown
    .slice(0, EXCERPT_SCAN_CHARS)
    .replace(/\r\n?/g, "\n")
    .replace(/```[\s\S]*?(```|$)/g, "\n\n");
  const blocks = body.split(/\n[ \t]*\n/);
  const prose: string[] = [];
  let totalWords = 0;
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const isRule = /^([-*_][ \t]*){3,}$/.test(trimmed);
    if (isRule) continue;
    const lines = trimmed.split("\n").map((l) => l.trim());
    const cleaned = lines
      .map((l) => l.replace(/^>\s?/, "").replace(/^([-*+]|\d+[.)])\s+/, "").replace(/^#{1,6}\s+/, ""))
      .join(" ");
    totalWords += wordsIn(cleaned.replace(IMAGE_MD_RE, " ").replace(LINK_TARGET_RE, " "));
    if (prose.length >= count) continue;
    const isHeading = /^#{1,6}\s/.test(lines[0]);
    const isTable = lines.every((l) => l.startsWith("|"));
    if (isHeading || isTable) continue;
    // Strip only a bounded prefix: the shown paragraph is cut at maxChars.
    const text = stripInline(cleaned.slice(0, maxChars * 3)).replace(/\s+/g, " ").trim();
    if (text) prose.push(text);
  }
  const shownWords = prose.reduce((n, p) => n + wordsIn(p), 0);
  const capped = prose.map((p) => (p.length > maxChars ? `${p.slice(0, maxChars - 1).trimEnd()}…` : p));
  return { paragraphs: capped, totalWords, moreWords: Math.max(0, totalWords - shownWords) };
}
