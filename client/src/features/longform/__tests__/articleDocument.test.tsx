import { describe, it, expect } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { Editor, type JSONContent } from "@tiptap/react";
import { ArticleMarkdown } from "../ArticleMarkdown";
import { articleExtensions, openArticle } from "../articleDocument";
import { writeArticle } from "../articleWriter";

/**
 * Opening an article in the rich text editor and typing one letter must leave
 * everything else in it as it was. What the editor cannot hold it must not open.
 */

const NPUB = "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6";

const KEPT: [what: string, markdown: string][] = [
  ["headings of every level", "# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five\n\n###### Six"],
  ["underlined headings", "One\n===\n\nTwo\n---"],
  ["nested lists", "- a\n  - b\n    1. c\n    2. d\n- e"],
  ["lists with other bullets", "* a\n* b\n\ntext\n\n+ c\n+ d"],
  ["a list with room between its items", "- a\n\n- b\n\n  more of b"],
  ["a list that starts at 3", "3. a\n4. b"],
  ["code in a list", "- a\n  ```sh\n  ls\n  ```\n- b"],
  ["hard line breaks", "a\\\nb  \nc"],
  ["line ends inside a paragraph", "a\nb\nc"],
  ["lines that would start something else", "a\n\\# b\n\\- c\n1\\. d\n1\\) e"],
  ["code with a language", '```ts title="a.ts"\nconst a = `b`;\n\n```'],
  ["code with a fence in it", "````md\n```js\nx\n```\n````"],
  ["code by indentation", "a\n\n    b\n      c\n\nd"],
  ["inline code with backticks", "a ``b ` c`` d"],
  ["an image with a title", '![a](https://example.com/a.png "title")'],
  ["an image whose description is a number", "![1](https://example.com/1.png)"],
  ["an image right above a heading and a list", "![a](https://example.com/a.png)\n## Next\n\n![b](https://example.com/b.png)\n- c"],
  ["an image inside a link", "[![a](https://example.com/a.png)](https://example.com)"],
  ["links with a title", '[a](https://example.com "title")'],
  ["reference links", "[a][1], [b] and ![c][1]\n\n[1]: https://example.com/1\n[b]: https://example.com/b 'title'"],
  ["bare addresses", "https://example.com/a_b, www.example.com and <https://example.com>"],
  ["nostr references", `nostr:${NPUB} and [Alice](nostr:${NPUB})`],
  ["escaped characters", "\\*a\\* \\[b\\] \\`c\\` \\_d\\_ \\~e\\~ \\<f> 1 < 2 &lt;g&gt; &amp;copy; h_i"],
  ["marks inside marks", "**a *b* ~~c~~** and ***d** e* and [**f**](https://example.com) and *see [g](https://example.com) h*"],
  ["bold code", "**`a` b** and **c `d`**"],
  ["a quote whose later lines start bold", "> **a:** b\n> *c* d\n>\n> **e:** f"],
  ["lists and code in a quote", "> - a\n> - b\n>\n> ```\n> c\n> ```"],
  ["rules", "a\n\n---\n\nb\n\n***"],
  ["text without spaces", "これは**太字**です。請看[**《書名》**](https://example.com)。"],
  ["emoji", "**Go 🚀** and ❤️ 👩‍💻 🇳🇿"],
  ["no-break spaces", "a&nbsp;b\n\n&nbsp;\n\nc"],
];

const LOST: [what: string, markdown: string, notKept: string][] = [
  ["a table", "| a | b |\n| - | -: |\n| 1 | 2 |", "tables"],
  ["a table in a quote", "> | a |\n> | - |", "tables"],
  ["a task list", "- [ ] a\n- [x] b", "task lists"],
  ["a footnote", "a[^1]\n\n[^1]: b", "footnotes"],
  ["HTML in a line", "a <sub>b</sub>", "HTML"],
  ["an HTML block", "<details>\n\na\n\n</details>", "HTML"],
  ["front matter", "---\ntitle: a\n---\n\nb", "front matter"],
  ["a formula", "a $\\sum_{i=1}^{n} x_i$", "formulas"],
  ["a wiki link", "a [[b]]", "wiki links"],
  ["a callout", "> [!NOTE]\n> a", "callouts"],
  ["an old mention", "by #[0]", "mentions"],
  ["a definition that no link uses", "a\n\n[//]: # (note)", "all of the formatting"],
  ["a link without text", "a [](https://example.com) b", "all of the formatting"],
  ["a list item that starts with a heading", "- # a", "all of the formatting"],
];

/** The article as readers see it: the HTML of the article page. */
function page(markdown: string): string {
  const html = render(<ArticleMarkdown content={markdown} />).container.innerHTML;
  cleanup();
  return html;
}

function open(markdown: string): Editor {
  const opened = openArticle(markdown);
  if ("notKept" in opened) throw new Error(`turned away for ${opened.notKept}: ${markdown}`);
  return new Editor({ extensions: articleExtensions(), content: opened.doc });
}

/** The Markdown for a paragraph with this content, after a first paragraph. */
function written(...content: JSONContent[]): string {
  const editor = new Editor({
    extensions: articleExtensions(),
    content: { type: "doc", content: [{ type: "paragraph", content: [text("a")] }, { type: "paragraph", content }] },
  });
  return writeArticle(editor).slice("a\n\n".length);
}
const text = (value: string, ...marks: string[]): JSONContent => ({
  type: "text",
  text: value,
  marks: marks.map((type) => ({ type })),
});
const image = (...marks: string[]): JSONContent => ({
  type: "image",
  attrs: { src: "https://example.com/a.png", alt: "b" },
  marks: marks.map((type) => ({ type })),
});

describe("an article in the rich text editor", () => {
  it.each(KEPT)("keeps %s when a letter is typed elsewhere", (_what, markdown) => {
    const article = `Start\n\n${markdown}\n\nEnd`;
    const editor = open(article);
    editor.view.dispatch(editor.state.tr.insertText("x", "Start".length + 1));
    expect(page(writeArticle(editor))).toBe(page(article.replace("Start", "Startx")));
  });

  it.each(KEPT)("keeps %s when a letter is typed anywhere in it", (_what, markdown) => {
    const editor = open(markdown);
    const edges = new Set<number>();
    editor.state.doc.descendants((node, pos) => {
      if (node.isInline) edges.add(pos).add(pos + node.nodeSize);
    });
    for (const edge of edges) {
      const edited = editor.state.tr.insertText("x", edge).doc;
      expect(openArticle(writeArticle(editor, edited))).toEqual({ doc: edited.toJSON() });
    }
  });

  // A browser changes the page and the editor reads that back, so what a letter
  // stands next to goes through the page as well.
  it.each(KEPT)("keeps %s when a browser types in it", async (_what, markdown) => {
    const editor = open(markdown);
    const texts = () => {
      const found: Text[] = [];
      const walker = document.createTreeWalker(editor.view.dom, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) found.push(walker.currentNode as Text);
      return found.filter((node) => !node.parentElement?.hasAttribute("data-soft-break"));
    };
    for (let i = 0; i < texts().length; i++) {
      const target = texts()[i];
      const pos = editor.view.posAtDOM(target, 0);
      const letter = editor.schema.text("x", editor.state.doc.nodeAt(pos)?.marks);
      const expected = editor.state.tr.insert(pos + 1, letter).doc.toJSON();
      target.insertData(1, "x");
      await Promise.resolve();
      expect(editor.state.doc.toJSON()).toEqual(expected);
    }
  });

  it.each(LOST)("does not open with %s in it", (_what, markdown, notKept) => {
    expect(openArticle(`Start\n\n${markdown}\n\nEnd`.replace(/^Start\n\n(?=---)/, ""))).toEqual({ notKept });
  });

  it("opens with Windows line ends", () => {
    expect(openArticle("a\r\nb\r\n\r\n- c\r\n- d\r\n")).toEqual(openArticle("a\nb\n\n- c\n- d\n"));
  });

  it("opens an empty article", () => {
    expect(writeArticle(open(""))).toBe("");
  });
});

describe("marks next to a letter", () => {
  it.each<[what: string, content: JSONContent[]]>([
    ["an image in italics after it", [text("x"), image("italic"), text(" c", "italic")]],
    ["an image in bold before it", [image("bold"), text("x")]],
    ["bold code after it", [text("x"), text("b", "bold", "code"), text(" c", "bold")]],
    ["bold code before it", [text("c ", "bold"), text("b", "bold", "code"), text("x")]],
    ["bold and struck text after it", [text("x"), text("b", "bold", "strike"), text(" c", "bold")]],
    ["a link at the end of bold text", [text("b ", "bold"), { ...text("c"), marks: [{ type: "link", attrs: { href: "https://example.com" } }, { type: "bold" }] }, text("x")]],
    ["bold that ends before italics do", [text("bc", "bold", "italic"), text("de", "italic")]],
  ])("leaves %s as it was", (_what, content) => {
    const editor = open("");
    const doc = editor.schema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content }] });
    expect(openArticle(writeArticle(editor, doc))).toEqual({ doc: doc.toJSON() });
  });

  it("writes spaces, line ends and signs that are in the way outside of the mark", () => {
    expect(written(text("x"), text(" b ", "bold"), text("c"))).toBe("x **b** c");
    expect(written(text("x"), text("“b”", "bold"), text("c"))).toBe("x“**b**”c");
    expect(written(text("注意：", "bold"), text("这是"))).toBe("**注意**：这是");
    expect(written(text("x"), { type: "softBreak", marks: [{ type: "bold" }] }, text("b", "bold"))).toBe("x\n**b**");
  });

  it("never cuts an emoji", () => {
    expect(written(text("x"), text("👩‍💻 b ❤️", "bold"), text("y"))).toBe("x👩‍💻 **b** ❤️y");
  });
});

describe("something empty", () => {
  const paragraph = (...content: JSONContent[]): JSONContent => ({ type: "paragraph", content });
  const list = (...items: JSONContent[][]): JSONContent => ({
    type: "bulletList",
    attrs: { tight: true },
    content: items.map((content) => ({ type: "listItem", content })),
  });
  const writtenBlocks = (...content: JSONContent[]) => {
    const editor = open("");
    return writeArticle(editor, editor.schema.nodeFromJSON({ type: "doc", content }));
  };

  it("a line break at the end of a paragraph leaves nothing behind", () => {
    expect(written(text("b"), { type: "hardBreak" }, text(" "))).toBe("b");
    // An empty line between two items would spread out the whole list.
    expect(writtenBlocks(list([paragraph(text("a"), { type: "softBreak" })], [paragraph(text("b"))]))).toBe("- a\n- b");
  });

  it("an empty list item does not make a heading of the line above it", () => {
    const markdown = writtenBlocks(list([paragraph(text("a")), list([paragraph()], [paragraph(text("b"))])]));
    expect(markdown).toBe("- a\n  - &#x20;\n  - b");
    expect("doc" in openArticle(markdown)).toBe(true);
  });

  it("an empty list item keeps the list inside it", () => {
    const markdown = writtenBlocks(list([paragraph(text("a"))], [paragraph(), list([paragraph(text("b"))])]));
    expect(markdown).toBe("- a\n- &#x20;\n  - b");
    expect("doc" in openArticle(markdown)).toBe(true);
  });

  it("an empty item elsewhere is written as it always was", () => {
    expect(writtenBlocks(list([paragraph()]))).toBe("- ");
    expect(writtenBlocks(list([paragraph(text("a"))], [paragraph()]))).toBe("- a\n- ");
  });
});
