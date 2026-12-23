/**
 * Block-level markdown for chat and DM messages: headings, quotes, lists,
 * rules and `[label](url)` links.
 *
 * Works on the message's segments, not on a string: mentions, links and emoji
 * are already segments by then, and a heading or a list row can hold any of
 * them. Inline marks (bold, code, spoilers) are still `parseInlineMarkdown`'s,
 * applied to each text segment when it is drawn.
 *
 * Loaded on demand with its renderer (`MessageBlocks`). The only part that
 * runs for every message is the `BLOCK_MARKS` test in `RichContent`.
 */
import { isAttachment, splitMessageSegments } from "./messageLayout";
import type { ContentSegment } from "./parseContent";

/** The marker of a row that was written with `-` or `*`. */
export const BULLET = "•";

export interface ListRow {
  /** `BULLET`, or the number as written ("3."). */
  marker: string;
  /** Nesting, from the row's indent: 0 to 3. */
  depth: number;
  items: ContentSegment[];
}

export type MessageBlock =
  /** Lines with no block mark, line breaks kept as text. */
  | { type: "text"; items: ContentSegment[] }
  | { type: "heading"; level: 1 | 2 | 3; items: ContentSegment[] }
  | { type: "quote"; items: ContentSegment[] }
  | { type: "list"; rows: ListRow[] }
  | { type: "rule" };

type CardTest = (url: string) => boolean;

const text = (value: string): ContentSegment => ({ type: "text", text: value });

/** Join neighbouring text segments and drop empty ones. */
function mergeText(items: ContentSegment[]): ContentSegment[] {
  const out: ContentSegment[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (item.type !== "text") out.push(item);
    else if (last?.type === "text") out[out.length - 1] = text(last.text + item.text);
    else if (item.text) out.push(item);
  }
  return out;
}

/**
 * The NIP-27 parser reads a `#` that no word follows as a hashtag with an
 * empty name, so "## Title" arrives as two of those and " Title". Turn them
 * back into the characters they were.
 */
function restoreHashes(segments: ContentSegment[]): ContentSegment[] {
  return mergeText(segments.map((seg) => (seg.type === "hashtag" && !seg.value ? text("#") : seg)));
}

/** `…[label](` at the end of a text: the text before it, the label, and
 *  whether it was image syntax (`![alt](`). */
function openLabel(value: string): { before: string; label: string; image: boolean } | null {
  if (!value.endsWith("](")) return null;
  const open = value.lastIndexOf("[", value.length - 3);
  if (open < 0) return null;
  const label = value.slice(open + 1, -2);
  if (!label.trim() || /[\]\n]/.test(label)) return null;
  const image = value[open - 1] === "!";
  return { before: value.slice(0, image ? open - 1 : open), label, image };
}

/**
 * The parser ends a URL at white space, so in "[a](https://x.y/z)?" or
 * "[a](https://x.y/z)for" it keeps the ")" and what follows. Cut the URL at
 * the first ")" that closes nothing inside it.
 */
function closeUrl(url: string): [url: string, tail: string] {
  let depth = 0;
  for (let i = 0; i < url.length; i++) {
    if (url[i] === "(") depth++;
    else if (url[i] === ")" && depth-- === 0) return [url.slice(0, i), url.slice(i)];
  }
  return [url, ""];
}

function httpHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.hostname : null;
  } catch {
    return null;
  }
}

/** A label that reads as an address of its own is never used to cover another. */
const ADDRESS_LIKE = /:\/\/|^\s*www\./i;

/**
 * Replace `[label](` + link + `)` with one `link` segment. Around a segment
 * that is drawn below the text (a picture, a card) the brackets go and the
 * label stays as words; an image's alt text goes too, the picture stands for it.
 *
 * Anything that does not fit is left exactly as it was written.
 */
export function maskLinks(segments: ContentSegment[], isCardUrl?: CardTest): ContentSegment[] {
  const items = [...segments];
  const out: ContentSegment[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const prev = out[out.length - 1];
    const next = items[i + 1];
    const lifted = isAttachment(item, isCardUrl);
    const linkable = item.type === "url" || item.type === "app-link";
    const opened = (lifted || linkable) && prev?.type === "text" ? openLabel(prev.text) : null;
    // Only a plain link's URL is re-cut: every other segment was classified
    // from the URL the parser gave it.
    const [url, tail] = item.type === "url" && !lifted ? closeUrl(item.url) : ["", ""];
    const after = tail + (next?.type === "text" ? next.text : "");
    if (!opened || !after.startsWith(")")) {
      out.push(item);
      continue;
    }

    let masked: ContentSegment;
    let before = opened.before;
    if (lifted) {
      masked = item;
      if (!opened.image) before += opened.label;
    } else {
      const target = item.type === "app-link" ? item.url : url;
      const host = httpHost(target);
      if (!host || ADDRESS_LIKE.test(opened.label)) {
        out.push(item);
        continue;
      }
      masked = {
        type: "link",
        url: target,
        label: opened.label,
        host,
        ...(item.type === "app-link" ? { path: item.path } : {}),
      };
    }
    out[out.length - 1] = text(before);
    out.push(masked);
    if (next?.type === "text") items[i + 1] = text(after.slice(1));
    else out.push(text(after.slice(1)));
  }
  return mergeText(out);
}

/** A fenced code block: one piece, whatever its lines start with. */
const FENCE = /```[\s\S]*?```/g;

/** Cut the flow into lines. Line breaks inside a code block are not cuts. */
function splitLines(items: ContentSegment[]): ContentSegment[][] {
  const lines: ContentSegment[][] = [[]];
  const add = (item: ContentSegment) => lines[lines.length - 1].push(item);
  const addLines = (chunk: string) => {
    chunk.split("\n").forEach((part, i) => {
      if (i > 0) lines.push([]);
      if (part) add(text(part));
    });
  };
  for (const item of items) {
    if (item.type !== "text") {
      add(item);
      continue;
    }
    let from = 0;
    for (const fence of item.text.matchAll(FENCE)) {
      addLines(item.text.slice(from, fence.index));
      add(text(fence[0]));
      from = fence.index + fence[0].length;
    }
    addLines(item.text.slice(from));
  }
  return lines;
}

function joinLines(lines: ContentSegment[][]): ContentSegment[] {
  return mergeText(lines.flatMap((line, i) => (i > 0 ? [text("\n"), ...line] : line)));
}

function isBlank(line: ContentSegment[]): boolean {
  return line.every((item) => item.type === "text" && !item.text.trim());
}

/** The line without its first `cut` characters (always inside its first text). */
function dropPrefix(line: ContentSegment[], cut: number): ContentSegment[] {
  const [first, ...rest] = line;
  const left = first.type === "text" ? first.text.slice(cut) : "";
  return left ? [text(left), ...rest] : rest;
}

const HEADING = /^(#{1,3}) +/;
const BULLET_ROW = /^( *)[-*] +/;
const NUMBER = /^( *)(\d{1,9}\.) +/;
const RULE = /^([-*_])\1{2,} *$/;

type Marked =
  | { type: "heading"; level: 1 | 2 | 3; items: ContentSegment[] }
  | { type: "quote"; items: ContentSegment[] }
  | { type: "row"; row: ListRow }
  | { type: "rule" };

/** What block a line is, or null for a plain line. */
function markOf(line: ContentSegment[]): Marked | null {
  const first = line[0];
  if (first?.type !== "text") return null;
  const start = first.text;
  const alone = line.length === 1;
  if (alone && RULE.test(start)) return { type: "rule" };
  if (start.startsWith("> ")) return { type: "quote", items: dropPrefix(line, 2) };
  if (alone && start === ">") return { type: "quote", items: [] };

  const heading = HEADING.exec(start);
  const bullet = heading ? null : BULLET_ROW.exec(start);
  const number = heading || bullet ? null : NUMBER.exec(start);
  const mark = heading ?? bullet ?? number;
  if (!mark) return null;
  const items = dropPrefix(line, mark[0].length);
  // "#", "-" or "1." with nothing after it is just that character.
  if (items.length === 0) return null;
  if (heading) return { type: "heading", level: heading[1].length as 1 | 2 | 3, items };
  const depth = Math.min(3, mark[1].length >> 1);
  return { type: "row", row: { marker: number ? number[2] : BULLET, depth, items } };
}

/**
 * A message's text as blocks, from all of its segments (`parseContent`'s
 * output): links are masked first, then what is drawn below the text is set
 * aside exactly as `splitMessageSegments` does for the caller.
 *
 * Blank lines next to a heading, quote, list or rule are dropped (those carry
 * their own spacing); blank lines between plain lines stay, as they do in a
 * message without block marks.
 */
export function parseMessageBlocks(segments: ContentSegment[], isCardUrl?: CardTest): MessageBlock[] {
  const { flow } = splitMessageSegments(maskLinks(restoreHashes(segments), isCardUrl), isCardUrl);
  const blocks: MessageBlock[] = [];
  let plain: ContentSegment[][] = [];
  let quote: ContentSegment[][] | null = null;
  let rows: ListRow[] | null = null;

  const closeGroups = () => {
    if (quote) blocks.push({ type: "quote", items: joinLines(quote) });
    if (rows) blocks.push({ type: "list", rows });
    quote = null;
    rows = null;
  };
  const closePlain = (blockFollows: boolean) => {
    // A text block is only ever pushed here, so anything before it is a block.
    if (blocks.length > 0) while (plain.length > 0 && isBlank(plain[0])) plain.shift();
    if (blockFollows) while (plain.length > 0 && isBlank(plain[plain.length - 1])) plain.pop();
    // Nothing but blank lines (a message that is only a picture) is no block.
    if (!plain.every(isBlank)) blocks.push({ type: "text", items: joinLines(plain) });
    plain = [];
  };

  for (const line of splitLines(flow)) {
    const mark = markOf(line);
    if (!mark) {
      closeGroups();
      plain.push(line);
      continue;
    }
    closePlain(true);
    if (mark.type === "quote") {
      if (rows) closeGroups();
      (quote ??= []).push(mark.items);
    } else if (mark.type === "row") {
      if (quote) closeGroups();
      (rows ??= []).push(mark.row);
    } else {
      closeGroups();
      blocks.push(mark);
    }
  }
  closeGroups();
  closePlain(false);
  return blocks;
}
