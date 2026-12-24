import { Extension, type Editor } from "@tiptap/react";
import type { MarkdownSerializerState } from "@tiptap/pm/markdown";
import { Fragment, type Mark, type Node } from "@tiptap/pm/model";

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

const markOf = (node: Node | undefined, name: string) => node?.marks.find((mark) => mark.type.name === name);
const isBreak = (node: Node) => node.type.name.endsWith("Break");
/** The text of a node, but not of code: its signs and spaces mean nothing. */
const plain = (node?: Node) => (node?.isText && !markOf(node, "code") ? (node.text ?? "") : "");
/** A line end or nothing but spaces. */
const isBlank = (node: Node) => isBreak(node) || /^\s+$/.test(plain(node));

/**
 * Prepares the marks of a document for Markdown, where "**" makes text bold only
 * if it touches no space on its inner side and does not stand between a letter
 * and a sign. What is in the way there is taken out of the mark: spaces, line
 * ends and signs, on which it hardly shows.
 */
function settleMarks(node: Node): Node {
  const children = node.content.content;
  if (!node.inlineContent) return node.copy(Fragment.from(children.map(settleMarks)));
  if (!children.some((child) => child.marks.some((mark) => SIGNS[mark.type.name]))) return node;

  const pieces = children.flatMap((child) =>
    plain(child) ? (plain(child).match(PIECES) ?? []).map((text) => child.type.schema.text(text, child.marks)) : [child],
  );
  const inTheWay = (piece: Node, outside: Node | undefined, letter: RegExp) => {
    if (isBlank(piece)) return true;
    if (!/^[\p{P}\p{S}]/u.test(plain(piece)) || !letter.test(plain(outside))) return false;
    // Not at the end of a link: its bracket stands between the two.
    const link = markOf(piece, "link");
    return link ? link.isInSet(outside?.marks ?? []) : !markOf(outside, "link");
  };
  for (const name of Object.keys(SIGNS)) {
    const takeOut = (i: number) => (pieces[i] = pieces[i].mark(pieces[i].marks.filter((mark) => mark.type.name !== name)));
    for (let from = 0; from < pieces.length; from++) {
      if (!markOf(pieces[from], name)) continue;
      let to = from;
      while (markOf(pieces[to + 1], name)) to++;
      const last = to;
      while (from <= to && inTheWay(pieces[from], pieces[from - 1], LAST_LETTER)) takeOut(from++);
      while (from <= to && inTheWay(pieces[to], pieces[to + 1], FIRST_LETTER)) takeOut(to--);
      from = last;
    }
  }

  // Marks are written inside of the ones that opened before them, so of two that
  // open together the longer one comes first: "***a** b*".
  const reach = (mark: Mark, i: number) => {
    while (pieces[i + 1] && mark.isInSet(pieces[i + 1].marks)) i++;
    return i;
  };
  let open: Mark[] = [];
  const settled = pieces.map((piece, i) => {
    const ended = open.findIndex((mark) => !mark.isInSet(piece.marks));
    if (ended >= 0) open = open.slice(0, ended);
    if (!isBlank(piece)) {
      const opening = piece.marks.filter((mark) => mark.type.name !== "code" && !mark.isInSet(open));
      open = [...open, ...opening.sort((a, b) => reach(b, i) - reach(a, i))];
    }
    return piece.mark([...open, ...piece.marks.filter((mark) => mark.type.name === "code")]);
  });
  return node.copy(Fragment.from(settled));
}

/** Whether a mark opens or closes between a text and a sign that cannot be taken out: of code, an image, a link or a second mark. */
function meetsSign(text: Node, neighbour: Node | null): boolean {
  const between = neighbour?.marks.filter((mark) => !mark.isInSet(text.marks)) ?? [];
  const [first, ...inner] = between.map((mark) => SIGNS[mark.type.name]?.[0]);
  return !!first && (!neighbour?.isText || inner.some((sign) => sign !== first));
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

/**
 * How nodes are written where tiptap-markdown gets it wrong.
 *
 * `write("")` begins a line: it writes the ">" of a quote and what is still owed
 * from the block before. A mark that opens before that puts its "**" in front of
 * the ">".
 */
const WRITERS: Partial<Record<string, (out: Writer, node: Node, parent: Node, index: number) => void>> = {
  paragraph(out, node) {
    if (node.childCount > 0) out.write("");
    out.renderInline(node);
    out.closeBlock(node);
  },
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
    text = text.replace(/&(?=#?\w+;)/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    if (parent.type.name !== "heading" && startsLine(parent, index)) {
      text = text.replace(/^[ \t]+/, "");
      // "# " and "1) " mean something at the start of any line, not only the first.
      out.atBlockStart = node.marks.length === 0;
      if (out.atBlockStart) text = text.replace(/^(\d+)(\)(?=\s|$)|\.$)/, (_, number, sign) => number + reference(sign));
    }
    // "x**`code`**" is not bold. "&#x78;", the same letter, ends in a sign.
    if (meetsSign(node, parent.maybeChild(index + 1))) text = text.replace(LAST_LETTER, reference);
    if (index > 0 && meetsSign(node, parent.child(index - 1))) text = text.replace(FIRST_LETTER, reference);
    out.text(text);
  },
  hardBreak(out, _node, parent, index) {
    // A heading is a single line.
    if (parent.type.name === "heading") return out.write(" ");
    if (nothingFrom(parent, index + 1)) return;
    out.write("\\\n");
    out.write("");
  },
  softBreak(out, _node, parent, index) {
    if (parent.type.name === "heading") return out.write(" ");
    // An empty line would end the paragraph, and two spaces before this one make it a hard break.
    if (startsLine(parent, index) || nothingFrom(parent, index + 1)) return;
    out.out = out.out.replace(/[ \t]+$/, "");
    out.write("\n");
    out.write("");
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
      const serialize = sign ? { open: sign, close: sign, mixable: true } : WRITERS[extension.name];
      if (serialize) extension.storage = { ...extension.storage, markdown: { serialize } };
    }
  },
});

/** The document as Markdown. */
export function writeArticle(editor: Editor, doc: Node = editor.state.doc): string {
  return editor.storage.markdown.serializer.serialize(settleMarks(doc));
}
