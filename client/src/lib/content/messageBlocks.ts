/**
 * Block-level markdown for chat and DM messages: headings, quotes, lists,
 * rules and `[label](url)` links.
 *
 * Links and fenced code are found in the message as typed, before anything
 * else has read it: the NIP-27 parser runs a URL to the next white space and
 * cuts text at every "#word", so neither can be put back together from its
 * segments. Everything around them goes through that parser as usual, and
 * lines are then read from the segments: a heading or a list row can hold
 * mentions, links and emoji. Inline marks (bold, code, spoilers) are still
 * `parseInlineMarkdown`'s, applied to each text segment when it is drawn.
 *
 * Loaded on demand with its renderer (`MessageBlocks`). The only part that
 * runs for every message is the `BLOCK_MARKS` test in `RichContent`.
 */
import { isAttachment, splitMessageSegments } from "./messageLayout";
import { labelText, lastWord, namesAnotherSite, seenText } from "./linkLabel";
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

export interface MessageBlocksLayout {
  /** The message's text. Empty when the body was only attachments. */
  blocks: MessageBlock[];
  /** What is drawn below the text, in order (see `splitMessageSegments`). */
  attachments: ContentSegment[];
}

type CardTest = (url: string) => boolean;

/** `parseContent` for the message's event: reads a piece of its content. */
type Parse = (content: string) => ContentSegment[];

/**
 * How many links are masked, and how many lines are drawn as a block, in one
 * message. Each costs several elements for a few characters, so a message made
 * of nothing else could hold up the whole list. What is past them stays text.
 */
export const MAX_LINKS = 300;
export const MAX_MARKED_LINES = 500;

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

/** A fenced code block, or `[label](url` up to the next white space. The label
 *  and the URL are bounded so that no message is slow to read; a longer link
 *  stays as typed. */
const LINK_OR_FENCE = /```[\s\S]*?```|(!?)\[([^[\]\n]{1,500})\]\((https?:\/\/\S{1,4096})/g;

/** The URL up to the ")" that closes nothing inside it, or null without one. */
function closeUrl(rest: string): string | null {
  let depth = 0;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "(") depth++;
    else if (rest[i] === ")" && depth-- === 0) return rest.slice(0, i);
  }
  return null;
}

/** What a whole URL is (a link, a picture, a card), or null when the parser
 *  does not read exactly that URL. */
function readUrl(url: string, parse: Parse): ContentSegment | null {
  // The parser drops one trailing bracket: give it one, so it keeps the URL's.
  const [target, end, ...more] = parse(`${url})`);
  if (!target || target.type === "text" || more.length > 0) return null;
  return end?.type === "text" && end.text === ")" ? target : null;
}

function httpHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.hostname : null;
  } catch {
    return null;
  }
}

/** A label as segments: words, mentions and custom emoji. Null when it holds
 *  something that is not part of a line (a shared post). */
function readLabel(label: string, parse: Parse): ContentSegment[] | null {
  // An address (the link's own, or it would not have come this far) is words.
  if (label.includes("://")) return [text(label)];
  const items: ContentSegment[] = [];
  for (const item of parse(label)) {
    if (item.type === "hashtag") items.push(text(`#${item.value}`));
    else if (item.type === "text" || item.type === "mention" || item.type === "custom-emoji") items.push(item);
    else return null;
  }
  return mergeText(items);
}

/**
 * The message as segments, with each `[label](url)` as one `link` segment and
 * each fenced code block as one text. Around a URL that is drawn below the
 * text (a picture, a card) the brackets go and the label stays as words; an
 * image's alt text goes too, the picture stands for it.
 *
 * What does not fit, and a label that names another site than the link's, is
 * left as it was written.
 */
function readMessage(content: string, parse: Parse, isCardUrl?: CardTest): ContentSegment[] {
  const out: ContentSegment[] = [];
  /** Where the text that is not in `out` yet starts. */
  let from = 0;
  /** The word in front of the position `seenTo`, as it is seen. */
  let word = "";
  let seenTo = 0;
  let links = 0;
  const flush = (to: number) => {
    if (to > from) for (const item of parse(content.slice(from, to))) out.push(item);
  };

  const tokens = new RegExp(LINK_OR_FENCE);
  for (let match = tokens.exec(content); match; match = tokens.exec(content)) {
    const [whole, bang, rawLabel, rest] = match;
    if (rest === undefined) {
      flush(match.index);
      out.push(text(whole));
      from = seenTo = tokens.lastIndex;
      word = "";
      continue;
    }
    if (links >= MAX_LINKS) continue;

    word = lastWord(word + seenText(content.slice(seenTo, match.index)));
    seenTo = match.index;
    // Not a link: look again right after its "[".
    tokens.lastIndex = match.index + bang.length + 1;

    const url = closeUrl(rest);
    const target = url && readUrl(url, parse);
    const label = labelText(rawLabel);
    const seen = seenText(rawLabel);
    if (!target || !seen.trim()) continue;

    let made: ContentSegment[];
    if (isAttachment(target, isCardUrl)) {
      made = bang ? [target] : [...parse(label), target];
      if (!bang) word = lastWord(word + seen);
    } else if (target.type === "url" || target.type === "app-link") {
      const host = httpHost(target.url);
      const items = host && !namesAnotherSite(seenText(word + seen), host) ? readLabel(label, parse) : null;
      if (!host || !items) continue;
      const path = target.type === "app-link" ? { path: target.path } : {};
      made = [{ type: "link", url: target.url, label: items, host, ...path }];
      // Its host is printed after the label, unless it opens in the app.
      word = target.type === "app-link" ? lastWord(word + seen) : "";
    } else {
      continue;
    }

    flush(match.index);
    out.push(...made);
    links++;
    from = seenTo = tokens.lastIndex = match.index + whole.length - rest.length + url.length + 1;
  }
  flush(content.length);
  return restoreHashes(out);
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
 * A message as blocks of text and what is drawn below them. `parse` is
 * `parseContent` for the message's event, `isCardUrl` the caller's test for a
 * plain link that is drawn as a card.
 *
 * Blank lines next to a heading, quote, list or rule are dropped (those carry
 * their own spacing); blank lines between plain lines stay, as they do in a
 * message without block marks.
 */
export function parseMessageBlocks(content: string, parse: Parse, isCardUrl?: CardTest): MessageBlocksLayout {
  const { flow, attachments } = splitMessageSegments(readMessage(content, parse, isCardUrl), isCardUrl);
  const blocks: MessageBlock[] = [];
  let plain: ContentSegment[][] = [];
  let quote: ContentSegment[][] | null = null;
  let rows: ListRow[] | null = null;
  let marked = 0;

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
    const mark = marked < MAX_MARKED_LINES ? markOf(line) : null;
    if (!mark) {
      closeGroups();
      plain.push(line);
      continue;
    }
    marked++;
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
  return { blocks, attachments };
}
