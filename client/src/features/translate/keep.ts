import { parse } from "nostr-tools/nip27";

/**
 * What a translation must not touch: links, mentions and other `nostr:`
 * references, hashtags, custom emoji, code, addresses. In the text they are
 * replaced by marks (`MARK`), and what was there is kept beside it.
 */
export interface KeptText {
  text: string;
  kept: string[];
}

// Two characters of the private use area. Any that are in the text already are
// kept like a link is, so a mark is always one of ours.
const OPEN = "\uE000";
const CLOSE = "\uE001";
export const MARK = /\uE000(\d+)\uE001/g;
export const mark = (index: number) => `${OPEN}${index}${CLOSE}`;

// Anybody can write a post, so none of these may take long over any text: each
// has a bound, or a start that it can only try once.
const ALSO_KEPT = [
  /```[\s\S]*?```/g,
  /`[^`\n]+`/g,
  // As the parser takes a link, for a host without a dot as well. No letter of
  // another script follows it directly in practice, and one that does stays.
  /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s<>"']+/gi,
  /\]\([^()\s]*\)/g,
  // A reference, an invoice, an ecash token, a key or a hash.
  /(?:nostr:|lightning:)?\b(?=\w*\d)\w{32,}\b/gi,
  /(?<![\w.+-])[\w.+-]{1,64}@[\w-]+(?:\.[\w-]+)+/g,
  /(?<![\w@])@\w+(?:[.-]\w+)*/g,
  /(?<![\p{L}\p{M}\p{N}_&])#[\p{L}\p{M}\p{N}_]+/gu,
  /:[a-zA-Z0-9_]+:/g,
  /(?<![\w.@-])(?:[a-z0-9-]+\.)+[a-z]{2,10}(?:\/[^\s<>"']*)?(?![\w@])/gi,
  /[\uE000\uE001]/g,
];

export function keep(content: string): KeptText {
  const ranges: [start: number, end: number][] = [];
  for (const token of parse(content)) {
    if (token.type !== "text" && token.end - token.start > 1) ranges.push([token.start, token.end]);
  }
  for (const pattern of ALSO_KEPT) {
    for (const match of content.matchAll(pattern)) ranges.push([match.index, match.index + match[0].length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);

  const kept: string[] = [];
  let text = "";
  let at = 0;
  for (let i = 0; i < ranges.length; i++) {
    const start = ranges[i][0];
    let end = ranges[i][1];
    while (i + 1 < ranges.length && ranges[i + 1][0] < end) end = Math.max(end, ranges[++i][1]);
    text += content.slice(at, start) + mark(kept.length);
    kept.push(content.slice(start, end));
    at = end;
  }
  return { text: text + content.slice(at), kept };
}

/** The words alone, for telling the language. */
export function wordsOf(content: string): string {
  return keep(content).text.replace(MARK, " ").replace(/[*_~|>]+/g, " ").replace(/\s+/g, " ").trim();
}

/** What the app would draw as something other than text, in a fixed order. */
export function references(content: string): string[] {
  return [...parse(content)]
    .filter((token) => token.type !== "text" && token.end - token.start > 1)
    .map((token) => content.slice(token.start, token.end))
    .sort();
}
