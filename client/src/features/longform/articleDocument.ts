import {
  Editor,
  markInputRule,
  Node as NodeExtension,
  type Extensions,
  type InputRule,
  type JSONContent,
  type Mark as MarkExtension,
  type PasteRule,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Link from "@tiptap/extension-link";
import Image from "@tiptap/extension-image";
import { DOMSerializer, type Mark, type Node, type Schema } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { Markdown } from "tiptap-markdown";
import { LOAD_IMAGE_BUTTON, loadImageLabel } from "@/features/ai/markdown/SafeImage";
import { parseArticle, type MdNode } from "./ArticleMarkdown";
import { ArticleWriter, writeArticle } from "./articleWriter";

/**
 * How an article gets into the rich text editor and back out.
 *
 * Markdown can say more than the editor can hold. What it could not hold used
 * to vanish with the first key press, and publishing then replaced the good
 * version. So an article is read with the parser of the article page, and the
 * editor opens it only if the same article comes back out (`openArticle`). Any
 * other article stays in the Markdown view.
 *
 * To teach the editor something new, add its extension, a case in `toDocument`
 * and a round-trip test.
 */

// ---------------------------------------------------------------------------
// The editor
// ---------------------------------------------------------------------------

/** Tiptap reads alt="1" as a number, and writing that throws on every key press. */
const textAttribute = (name: string) => ({
  default: null,
  parseHTML: (element: HTMLElement) => element.getAttribute(name),
});

/** Typed signs and pasted addresses become marks, but not in code: there "*" is only a star. */
function spareCode<Rule extends InputRule | PasteRule>(rule: Rule): Rule {
  const apply: PasteRule["handler"] = rule.handler;
  const handler: PasteRule["handler"] = (props) => {
    const { doc, schema } = props.state;
    const isCode = (pos: number) => doc.rangeHasMark(pos, pos + 1, schema.marks.code);
    const start = props.range.from + props.match[0].search(/\S/);
    return isCode(start) || isCode(props.range.to - 1) ? undefined : apply(props);
  };
  return Object.assign(rule, { handler });
}

/** Tiptap does this itself only for marks that code excludes. */
const sparingCode = <Options, Storage>(mark: MarkExtension<Options, Storage>) =>
  mark.extend({
    addInputRules() {
      return (this.parent?.() ?? []).map(spareCode);
    },
    addPasteRules() {
      return (this.parent?.() ?? []).map(spareCode);
    },
  });

/** Code may also be bold or a link. */
const withOtherMarks = (code: MarkExtension) =>
  code.extend({
    excludes: "",
    // Tiptap's own rule takes the character in front of the code with it, and
    // finds "`a`" again with every letter that is typed after it.
    addInputRules() {
      return [markInputRule({ find: /(?<!`)`([^`]+)`$/, type: this.type })];
    },
  });

const Kit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((extension) => {
      if (extension.type !== "mark") return extension;
      const mark = extension as MarkExtension;
      return sparingCode(mark.name === "code" ? withOtherMarks(mark) : mark);
    });
  },
});

/**
 * A line end inside a paragraph. It shows as a space, here and on our article
 * page. Some apps show it as a line end, so it is kept.
 */
const SoftBreak = NodeExtension.create({
  name: "softBreak",
  group: "inline",
  inline: true,
  selectable: false,
  parseHTML: () => [{ tag: "span[data-soft-break]" }],
  renderHTML: () => ["span", { "data-soft-break": "" }, " "],
  renderText: () => " ",
});

/** Holds the address of a waiting picture (see below) where an `<img>` would load it. */
const WAITING = "data-waiting-src";

const pictureAddress = {
  default: null,
  parseHTML: (element: HTMLElement) => element.getAttribute("src") ?? element.getAttribute(WAITING),
};

/** Inline, as in Markdown. A block image is written without a line end, so the
 *  next heading or list became part of its line. */
const Picture = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      src: pictureAddress,
      alt: textAttribute("alt"),
      title: textAttribute("title"),
    };
  },
  // Here and not below: a passage with a waiting picture can be pasted into any article.
  parseHTML() {
    return [...(this.parent?.() ?? []), { tag: `img[${WAITING}]` }];
  },
}).configure({ inline: true });

/**
 * A picture in a text from the assistant. It waits for a click, as in the chat,
 * unless its address is in `shown`.
 */
const waitingPicture = (shown: Set<string>) => {
  const waits = (src: string | null) => !!src && !shown.has(src);
  return Picture.extend({
    addAttributes() {
      return {
        ...this.parent?.(),
        src: {
          ...pictureAddress,
          // The view below is not enough: Tiptap draws a text once before it
          // uses the views, and an <img> loads even if it is replaced at once.
          renderHTML: ({ src }: { src: string | null }) => ({ [waits(src) ? WAITING : "src"]: src }),
        },
      };
    },
    addNodeView() {
      return ({ node, editor }) => {
        const src: string = node.attrs.src;
        if (!waits(src)) return DOMSerializer.renderSpec(document, node.type.spec.toDOM!(node));
        const dom = document.createElement("button");
        dom.type = "button";
        dom.className = `${LOAD_IMAGE_BUTTON} break-all text-left`;
        dom.title = src;
        dom.textContent = loadImageLabel(src);
        dom.addEventListener("click", (event) => {
          event.preventDefault();
          shown.add(src);
          editor.createNodeViews(); // Draws the text again, now with this picture.
          editor.view.focus(); // The button had the focus.
        });
        return {
          dom,
          selectNode: () => dom.classList.add("border-primary"),
          deselectNode: () => dom.classList.remove("border-primary"),
          // Left to the button: a press must not select the picture, nor Enter split the paragraph.
          stopEvent: (event) => /^(mouse|key)/.test(event.type),
        };
      };
    },
    addProseMirrorPlugins() {
      return [
        new Plugin({
          props: {
            // A passage copied from a page: its pictures have been seen there.
            transformPastedHTML: (html) => {
              for (const image of new DOMParser().parseFromString(html, "text/html").querySelectorAll("img[src]")) {
                shown.add(image.getAttribute("src")!);
              }
              return html;
            },
          },
        }),
      ];
    },
  });
};

/**
 * Everything that decides what an article can hold and how it is written.
 * With `shownPictures`, all other pictures wait for a click.
 *
 * SECURITY: `html: false` means typed or pasted raw HTML never becomes markup in
 * the article, consistent with the no-`rehype-raw` rule of ArticleMarkdown (see
 * nostr-security).
 */
export const articleExtensions = (shownPictures?: Set<string>): Extensions => [
  Kit.configure({ heading: { levels: [1, 2, 3, 4, 5, 6] } }),
  sparingCode(Link).extend({
    addAttributes() {
      return { ...this.parent?.(), title: textAttribute("title") };
    },
  }).configure({
    openOnClick: false,
    autolink: true,
    HTMLAttributes: { rel: "noopener noreferrer nofollow", target: "_blank" },
    isAllowedUri: (url, { defaultValidate }) => defaultValidate(url) || url.startsWith("nostr:"),
  }),
  shownPictures ? waitingPicture(shownPictures) : Picture,
  SoftBreak,
  Markdown.configure({ html: false, linkify: true, transformPastedText: true, breaks: false }),
  ArticleWriter,
];

// ---------------------------------------------------------------------------
// Opening an article
// ---------------------------------------------------------------------------

/** Something the editor has no place for. */
class NotKept extends Error {}

/** Its name in the sentence above the Markdown view. */
const NAMES: Partial<Record<string, string>> = {
  table: "tables",
  html: "HTML",
  footnoteReference: "footnotes",
  footnoteDefinition: "footnotes",
  taskList: "task lists",
};
const UNNAMED = "all of the formatting";

/**
 * Our page shows these as they were typed, other apps make something of them.
 * They have to come back to the letter: one added backslash breaks a formula.
 */
const TO_THE_LETTER: { name: string; find: (markdown: string) => string[] | null }[] = [
  { name: "front matter", find: (markdown) => markdown.match(/^---\n[\w-]+:[\s\S]*?\n---(?=\n|$)/) },
  {
    name: "formulas",
    find: (markdown) =>
      (markdown.match(/\$\$[^$]+\$\$|\$(?:\\.|[^\\$\n])+\$/g) ?? []).filter((part) => /\\[a-z]|\^|_\{/i.test(part)),
  },
  { name: "wiki links", find: (markdown) => markdown.match(/\[\[[^\]\n]+\]\]/g) },
  { name: "callouts", find: (markdown) => markdown.match(/> ?\[!\w+\]/g) },
  { name: "mentions", find: (markdown) => markdown.match(/#\[\d+\]/g) },
];

/** The editor's document for an article. Throws `NotKept` at the first thing it has no place for. */
function toDocument(markdown: string, schema: Schema): Node {
  const { nodes, marks } = schema;
  const root = parseArticle(markdown);
  const definitions = new Map<string, MdNode>();
  const used = new Set<string>();
  const collect = (node: MdNode): void => {
    const id = node.identifier ?? "";
    if (node.type === "definition" && !definitions.has(id)) definitions.set(id, node);
    if (node.type === "linkReference" || node.type === "imageReference") used.add(id);
    node.children?.forEach(collect);
  };
  collect(root);

  const inline = (children: MdNode[] = [], active: readonly Mark[] = []): Node[] =>
    children.flatMap((node): Node[] => {
      const target = definitions.get(node.identifier ?? "") ?? node;
      const marked = (mark: Mark) => {
        // "[](address)" shows nothing, and the editor would drop it.
        if (!node.children?.length) throw new NotKept(node.type);
        return inline(node.children, mark.addToSet(active));
      };
      switch (node.type) {
        case "text":
          return (node.value ?? "").split("\n").flatMap((line, i) => [
            ...(i > 0 ? [nodes.softBreak.create(null, null, active)] : []),
            ...(line ? [schema.text(line, active)] : []),
          ]);
        case "inlineCode":
          return [schema.text(node.value ?? "", marks.code.create().addToSet(active))];
        case "break":
          return [nodes.hardBreak.create(null, null, active)];
        case "emphasis":
          return marked(marks.italic.create());
        case "strong":
          return marked(marks.bold.create());
        case "delete":
          return marked(marks.strike.create());
        case "link":
        case "linkReference":
          return marked(marks.link.create({ href: target.url, title: target.title ?? null }));
        case "image":
        case "imageReference": {
          const attrs = { src: target.url, alt: node.alt || null, title: target.title ?? null };
          return [nodes.image.create(attrs, null, active)];
        }
        default:
          throw new NotKept(node.type);
      }
    });

  const blocks = (children: MdNode[] = []): Node[] => {
    const made = children.flatMap((node): Node[] => {
      switch (node.type) {
        case "paragraph":
          return [nodes.paragraph.create(null, inline(node.children))];
        case "heading":
          return [nodes.heading.create({ level: node.depth }, inline(node.children))];
        case "blockquote":
          return [nodes.blockquote.create(null, blocks(node.children))];
        case "thematicBreak":
          return [nodes.horizontalRule.create()];
        case "code": {
          const language = [node.lang, node.meta].filter(Boolean).join(" ") || null;
          return [nodes.codeBlock.create({ language }, node.value ? schema.text(node.value) : null)];
        }
        case "list": {
          const items = node.children ?? [];
          if (items.some((item) => item.checked != null)) throw new NotKept("taskList");
          const tight = !node.spread && !items.some((item) => item.spread);
          const content = items.map((item) => nodes.listItem.create(null, blocks(item.children)));
          return node.ordered
            ? [nodes.orderedList.create({ start: node.start ?? 1, tight }, content)]
            : [nodes.bulletList.create({ tight }, content)];
        }
        case "definition":
          // A link holds the address itself. A definition no link uses is often a
          // comment: "[//]: # (note)".
          if (used.has(node.identifier ?? "")) return [];
          throw new NotKept(node.type);
        default:
          throw new NotKept(node.type);
      }
    });
    return made.length > 0 ? made : [nodes.paragraph.create()];
  };

  const doc = nodes.doc.create(null, blocks(root.children));
  doc.check();
  return doc;
}

/**
 * A document reduced to what readers see, to compare two of them. Whether a
 * space is bold, or where the source ends a line, does not show.
 */
function visible(node: JSONContent): { content?: unknown[] } {
  if (node.type === "codeBlock") return node;
  const content: unknown[] = [];
  const last = () => content[content.length - 1];
  const space = () => {
    if (content.length > 0 && last() !== " " && last() !== "\n") content.push(" ");
  };
  for (const child of node.content ?? []) {
    if (child.type === "softBreak") {
      space();
    } else if (child.type === "hardBreak") {
      if (last() === " ") content.pop();
      content.push("\n");
    } else if (child.type === "text" && !child.marks?.some((mark) => mark.type === "code")) {
      for (const word of (child.text ?? "").split(/([ \t]+|\s)/)) {
        if (/^[ \t]/.test(word)) space();
        else if (word) content.push(/\s/.test(word) ? word : [word, child.marks ?? []]);
      }
    } else {
      const part = visible(child);
      // An empty paragraph takes no room on the page.
      if (child.type !== "paragraph" || part.content?.length) content.push(part);
    }
  }
  if (last() === " ") content.pop();
  return { ...node, content };
}

export type OpenedArticle = { doc: JSONContent } | { notKept: string };

/** The document the editor opens for an article, or a name for what it would lose of it. */
export function openArticle(source: string): OpenedArticle {
  const markdown = source.replace(/\r\n?/g, "\n");
  const editor = new Editor({ extensions: articleExtensions() });
  try {
    const doc = toDocument(markdown, editor.schema);
    const written = writeArticle(editor, doc);
    for (const { name, find } of TO_THE_LETTER) {
      if (find(markdown)?.some((part) => !written.includes(part))) return { notKept: name };
    }
    const before = doc.toJSON();
    const after = toDocument(written, editor.schema).toJSON();
    if (JSON.stringify(visible(before)) !== JSON.stringify(visible(after))) return { notKept: UNNAMED };
    return { doc: before };
  } catch (error) {
    // Whatever went wrong, the Markdown view has the article as it is.
    return { notKept: (error instanceof NotKept && NAMES[error.message]) || UNNAMED };
  } finally {
    editor.destroy();
  }
}
