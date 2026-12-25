import { Extension, type Editor } from "@tiptap/react";
import type { MarkdownSerializerState } from "@tiptap/pm/markdown";
import { Fragment, type Mark, type Node } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";

/**
 * How the rich text editor writes an article as Markdown.
 *
 * tiptap-markdown does most of it. What it gets wrong is replaced here, because
 * a sign in the wrong place takes more with it than itself: a letter typed in
 * front of an image in italics turned the image into a link.
 */

/** The writer's state, with the members its published types leave out. */
type Writer = MarkdownSerializerState & {
  out: string;
  atBlockStart: boolean;
  inAutolink?: boolean;
  inTightList: boolean;
  flushClose(lineEnds: number): void;
};

/** Marks that are written as signs around their text. */
const SIGNS: Partial<Record<string, string>> = { bold: "**", italic: "*", strike: "~~" };

/** A run of spaces, a sign (an emoji with all its parts is one), or a word. */
const PIECES = /\s+|\p{RI}{2}|[\p{P}\p{S}](?:\p{M}|\p{EMod}|\u200d\S)*|[^\s\p{P}\p{S}]+/gu;
/** A letter at the end or the start of a text. Some parsers, ours too, take an emoji for one. */
const LAST_LETTER = /(?:[^\s\p{P}\p{S}]|[^\0-\uffff])$/u;
const FIRST_LETTER = /^(?:[^\s\p{P}\p{S}]|[^\0-\uffff])/u;

const isNoSign = (mark: Mark) => !SIGNS[mark.type.name];
const markOf = (node: Node | undefined, name: string) => node?.marks.find((mark) => mark.type.name === name);
const isBreak = (node: Node) => node.type.name.endsWith("Break");
/** The text of a node, but not of code: its signs and spaces mean nothing. */
const plain = (node?: Node) => (node?.isText && !markOf(node, "code") ? (node.text ?? "") : "");
/** A line end or nothing but spaces. */
const isBlank = (node: Node) => isBreak(node) || /^\s+$/.test(plain(node));

/** An address in plain text and what follows it up to the next space. */
const ADDRESS = /(https?:\/\/|(?<![^\s\p{P}\p{S}])www\.)[\p{L}\p{N}][^\s<>\\]*/giu;

/**
 * Makes links of addresses in plain text, as the page would. Written as text they
 * would be escaped, and "a\_b" is another address than "a_b".
 */
function linkAddresses(block: Node): Node {
  const change = new Transform(block);
  // Marks may begin and end inside of an address. Code, links and images are no part of one.
  const text = block.content.content
    .map((child) => (markOf(child, "link") ? "" : plain(child)).padEnd(child.nodeSize))
    .join("");
  for (const { 0: match, 1: start, index } of text.matchAll(ADDRESS)) {
    let address = match;
    // Punctuation behind an address is not part of it, nor is the bracket it stands in.
    const count = (sign: string) => address.split(sign).length;
    while (/[?!.,:;*_~'"\]]$/.test(address) || (address.endsWith(")") && count(")") > count("("))) address = address.slice(0, -1);
    const href = /^w/i.test(start) ? `http://${address}` : address;
    change.addMark(index, index + address.length, block.type.schema.marks.link.create({ href }));
  }
  return change.doc;
}

/** How many marks go on from one node to the next. A mark goes on only if all marks before it do. */
function goingOn(node?: Node | null, next?: Node | null): number {
  let count = 0;
  while (node?.marks[count] && next?.marks[count]?.eq(node.marks[count])) count++;
  return count;
}

/**
 * Prepares the marks of a document for Markdown, where "**" makes text bold only
 * if it touches no space on its inner side and does not stand between a letter
 * and a sign. What is in the way there is taken out of the mark: spaces, line
 * ends and signs, on which it hardly shows.
 */
function settleMarks(node: Node): Node {
  if (node.type.spec.code) return node;
  if (!node.inlineContent) return node.copy(Fragment.from(node.content.content.map(settleMarks)));
  const linked = linkAddresses(node);
  const children = linked.content.content;
  if (children.every((child) => child.marks.every(isNoSign))) return linked;

  let pieces = children
    .flatMap((child) => {
      const words = child.marks.length > 0 && plain(child).match(PIECES);
      return words ? words.map((word) => child.type.schema.text(word, child.marks)) : [child];
    })
    // A mark is closed at a line end that has only spaces behind it, and cannot open before them.
    .map((piece, i, all) => (i > 0 && isBreak(all[i - 1]) && isBlank(piece) ? piece.mark(piece.marks.filter(isNoSign)) : piece));
  // What is taken out moves the end of a mark, and that can change the order of the others.
  for (let done = false; !done; ) {
    pieces = orderMarks(pieces);
    done = true;
    const takeOut = (i: number, neighbour: number, letter: RegExp) => {
      const from = goingOn(pieces[i], pieces[neighbour]);
      const kept = pieces[i].marks.filter((mark, at) => at < from || isNoSign(mark));
      if (kept.length === pieces[i].marks.length || !isInTheWay(pieces[i], pieces[neighbour], letter)) return;
      pieces[i] = pieces[i].mark(kept);
      done = false;
    };
    for (let i = 0; i < pieces.length; i++) takeOut(i, i - 1, LAST_LETTER);
    for (let i = pieces.length - 1; i >= 0; i--) takeOut(i, i + 1, FIRST_LETTER);
  }
  return node.copy(Fragment.from(pieces));
}

/** Whether a mark can neither open before nor close after this piece, next to what is outside of it. */
function isInTheWay(piece: Node, outside: Node | undefined, letter: RegExp): boolean {
  if (isBlank(piece)) return true;
  if (!/^[\p{P}\p{S}]/u.test(plain(piece)) || !letter.test(plain(outside))) return false;
  // Not at the end of a link: its bracket stands between the two.
  const link = markOf(piece, "link");
  return link ? link.isInSet(outside?.marks ?? []) : !markOf(outside, "link");
}

/**
 * Marks are written inside of the ones that opened before them, so of two that
 * open together the longer one comes first: "***a** b*".
 */
function orderMarks(pieces: Node[]): Node[] {
  const reach = (mark: Mark, i: number) => {
    while (pieces[i + 1] && mark.isInSet(pieces[i + 1].marks)) i++;
    return i;
  };
  let open: Mark[] = [];
  return pieces.map((piece, i) => {
    const ended = open.findIndex((mark) => !mark.isInSet(piece.marks));
    if (ended >= 0) open = open.slice(0, ended);
    if (!isBlank(piece)) {
      const opening = piece.marks.filter((mark) => mark.type.name !== "code" && !mark.isInSet(open));
      open = [...open, ...opening.sort((a, b) => reach(b, i) - reach(a, i))];
    }
    return piece.mark([...open, ...piece.marks.filter((mark) => mark.type.name === "code")]);
  });
}

/**
 * Whether a mark of the next text or image (or, with -1, the one before) opens or
 * closes between a letter of this text and a sign that cannot be taken out: of
 * code, an image, a link or another mark.
 */
function meetsSign(parent: Node, index: number, step: 1 | -1): boolean {
  const text = parent.child(index);
  const next = parent.maybeChild(index + step);
  if (!next) return false;
  const from = goingOn(text, next);
  const own = text.marks.slice(from).reverse();
  // From the letter on. Equal signs in a row are one to the parser: "*a***`b`**".
  const signs = [...own, ...next.marks.slice(from)].map((mark) => SIGNS[mark.type.name]?.[0]);
  const other = signs.findIndex((sign) => !sign || sign !== signs[0]);
  if (other >= 0) return other > own.length;
  const isSign = !next.isText || (/^.$/su.test(next.text ?? "") && meetsSign(parent, index + step, step));
  return signs.length > own.length && isSign;
}

const reference = (letter: string) => `&#x${letter.codePointAt(0)?.toString(16)};`;

/** Whether only spaces and line ends are left from this child on. */
function nothingFrom(parent: Node, index: number): boolean {
  return parent.content.content.slice(index).every((child) => isBreak(child) || (child.isText && !/[^ \t]/.test(child.text ?? "")));
}

/** Whether nothing but spaces stands between the start of the line and this child. */
function startsLine(parent: Node, index: number): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const before = parent.child(i);
    if (isBreak(before)) return true;
    if (!before.isText || /[^ \t]/.test(before.text ?? "")) return false;
  }
  return true;
}

/** How nodes are written where tiptap-markdown gets it wrong. */
const WRITERS: Partial<Record<string, (out: Writer, node: Node, parent: Node, index: number) => void>> = {
  listItem(out, node, _parent, index) {
    // Nothing after the "-" would mean something else: below a line of text it
    // makes that text a heading, and before a nested list it ends the item.
    if (node.firstChild && nothingFrom(node.firstChild, 0)) {
      const lineAbove = index === 0 ? out.out.split("\n").slice(-2, -1).join("") : "";
      if (node.childCount > 1 || /[^\s>]/.test(lineAbove)) out.write(reference(" "));
    }
    out.renderContent(node);
  },
  text(out, node, parent, index) {
    let text = node.text ?? "";
    if (out.inAutolink) return out.text(text, false);
    const inHeading = parent.type.name === "heading";
    const atLineStart = !inHeading && startsLine(parent, index);
    if (atLineStart) text = text.replace(/^[ \t]+/, "");
    // Two spaces before a line end would make it a hard break.
    if (parent.maybeChild(index + 1)?.type.name === "softBreak") text = text.replace(/[ \t]+$/, "");
    text = text.replace(/&(?=#?\w+;)/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    // "x**`code`**" is not bold. "&#x78;", the same letter, ends in a sign.
    if (meetsSign(parent, index, 1)) text = text.replace(LAST_LETTER, reference);
    if (meetsSign(parent, index, -1)) text = text.replace(FIRST_LETTER, reference);

    // "# " and "1. " mean something at the start of any line, not only the first,
    // unless a mark opens there: its sign comes before them.
    const isFirst = atLineStart && goingOn(node, parent.maybeChild(index - 1)) === node.marks.length;
    text = out.esc(text, isFirst);
    // What `esc` leaves out: the second "_" of "__init__", "1)" and a lone "+", lines
    // like "===" and ":-|-" that would make a heading or a table of the one above
    // them, and the end of a heading like "Track #".
    text = text.replace(/(?:\\?_){2,}/g, (run) => run.replace(/\\?_/g, "\\_"));
    if (isFirst) text = text.replace(/^(\d+)(?=[.)](?:\s|$))|^(?=\+(?:\s|$)|=+\s*$|[|:][-:|\s]*$)/, "$1\\");
    if (inHeading && nothingFrom(parent, index + 1)) text = text.replace(/(^|\s)(?=#+\s*$)/, "$1\\");
    out.text(text, false);
  },
  hardBreak(out, _node, parent, index) {
    // A heading is a single line.
    if (parent.type.name === "heading") return out.write(" ");
    if (nothingFrom(parent, index + 1)) return;
    out.write("\\\n");
  },
  softBreak(out, _node, parent, index) {
    if (parent.type.name === "heading") return out.write(" ");
    // An empty line would end the paragraph.
    if (startsLine(parent, index) || nothingFrom(parent, index + 1)) return;
    out.write("\n");
  },
  codeBlock(out, node) {
    if (out.inTightList) out.flushClose(1);
    // Longer than any backticks inside, or the block would end at the first ones.
    const runs = node.textContent.match(/`+/g) ?? [];
    const fence = "`".repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
    out.write(`${fence}${node.attrs.language ?? ""}\n`);
    out.text(node.textContent, false);
    if (node.textContent) out.write("\n");
    out.write(fence);
    out.closeBlock(node);
  },
};

/** Puts the writers of this file in the place of tiptap-markdown's own. */
export const ArticleWriter = Extension.create({
  name: "articleWriter",
  onBeforeCreate() {
    for (const extension of this.editor.extensionManager.extensions) {
      const sign = SIGNS[extension.name];
      // Not `expelEnclosingWhitespace`: with it, tiptap-markdown moves "**" about in the finished text.
      const serialize = sign ? { open: sign, close: sign } : WRITERS[extension.name];
      if (serialize) extension.storage = { ...extension.storage, markdown: { serialize } };
    }
  },
});

/** The document as Markdown. */
export function writeArticle(editor: Editor, doc: Node = editor.state.doc): string {
  return editor.storage.markdown.serializer.serialize(settleMarks(doc));
}
