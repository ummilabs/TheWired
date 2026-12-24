import { describe, it, expect } from "vitest";
import { nip19 } from "nostr-tools";
import { contentParser, parseContent, type ContentSegment } from "../parseContent";
import { splitMessageSegments } from "../messageLayout";
import { MAX_LINKS, MAX_MARKED_LINES, parseMessageBlocks, type MessageBlock } from "../messageBlocks";

/**
 * Every case starts from a message as typed and goes through `parseContent`,
 * the way a real message does: what the NIP-27 parser does to "#", to links
 * and to mentions is part of what is being tested.
 */

const PK = "a".repeat(64);
const npub = nip19.npubEncode(PK);

/** The message's blocks, and what is drawn below them. */
const read = (content: string, isCardUrl?: (url: string) => boolean, emoji?: string[][]) =>
  parseMessageBlocks(content, contentParser(emoji), isCardUrl);

function show(items: ContentSegment[]): string {
  return items
    .map((item) => {
      switch (item.type) {
        case "text":
          return item.text;
        case "link":
          return `<${show(item.label)}|${item.url}|${item.host}${item.path ? `|${item.path}` : ""}>`;
        case "url":
          return `{${item.url}}`;
        case "hashtag":
          return `#${item.value}`;
        default:
          return `<${item.type}>`;
      }
    })
    .join("");
}

/** One line per block: its type, then what it holds. */
function outline(content: string, isCardUrl?: (url: string) => boolean, emoji?: string[][]): string[] {
  return read(content, isCardUrl, emoji).blocks.map((block: MessageBlock) => {
    switch (block.type) {
      case "heading":
        return `h${block.level} ${show(block.items)}`;
      case "quote":
        return `quote ${show(block.items)}`;
      case "list":
        return `list ${block.rows.map((row) => `${"  ".repeat(row.depth)}${row.marker} ${show(row.items)}`).join(" / ")}`;
      case "rule":
        return "rule";
      default:
        return `text ${show(block.items)}`;
    }
  });
}

describe("a message without block marks", () => {
  it("is one text block holding exactly the message's flow", () => {
    const content = `hello nostr:${npub}\n\nsecond **paragraph** https://example.com/a ok #tag`;
    expect(read(content).blocks).toEqual([{ type: "text", items: splitMessageSegments(parseContent(content)).flow }]);
  });

  it("is nothing at all when the message is only a picture", () => {
    expect(read("https://cdn.example.com/a.jpg").blocks).toEqual([]);
  });
});

describe("headings", () => {
  it("reads one to three # followed by a space", () => {
    expect(outline("# One\n## Two\n### Three")).toEqual(["h1 One", "h2 Two", "h3 Three"]);
  });

  it("leaves four #, a # with no space, and a # with nothing after it", () => {
    expect(outline("#### Four")).toEqual(["text #### Four"]);
    expect(outline("#tag first")).toEqual(["text #tag first"]);
    expect(outline("#")).toEqual(["text #"]);
    expect(outline("# ")).toEqual(["text #"]);
  });

  it("only at the start of a line", () => {
    expect(outline("issue # 4 is open")).toEqual(["text issue # 4 is open"]);
  });

  it("can hold a mention, a hashtag and a link", () => {
    expect(outline(`## nostr:${npub} on #music at https://example.com/x`)).toEqual([
      "h2 <mention> on #music at {https://example.com/x}",
    ]);
    expect(outline(`# nostr:${npub}`)).toEqual(["h1 <mention>"]);
  });
});

describe("quotes", () => {
  it("groups the lines that start with > and a space", () => {
    expect(outline("> one\n> two\nafter")).toEqual(["quote one\ntwo", "text after"]);
  });

  it("keeps a bare > as an empty line of the quote", () => {
    expect(outline("> one\n>\n> two")).toEqual(["quote one\n\ntwo"]);
  });

  it("leaves > with no space after it", () => {
    expect(outline(">be me\n>.<")).toEqual(["text >be me\n>.<"]);
  });
});

describe("lists", () => {
  it("draws - and * rows as bullets", () => {
    expect(outline("- one\n* two")).toEqual(["list • one / • two"]);
  });

  it("keeps the numbers as they were written", () => {
    expect(outline("1. one\n2. two\n7. seven")).toEqual(["list 1. one / 2. two / 7. seven"]);
  });

  it("nests by indent, two spaces a level, three levels at most", () => {
    expect(outline("- a\n  - b\n    - c\n          - d")).toEqual(["list • a /   • b /     • c /       • d"]);
  });

  it("leaves what only looks like a row", () => {
    expect(outline("-5 degrees")).toEqual(["text -5 degrees"]);
    expect(outline("1.5 hours")).toEqual(["text 1.5 hours"]);
    expect(outline("*correction")).toEqual(["text *correction"]);
    expect(outline("-")).toEqual(["text -"]);
    expect(outline("1.")).toEqual(["text 1."]);
  });

  it("ends at a quote, and a quote ends at a list", () => {
    expect(outline("- a\n> q\n- b")).toEqual(["list • a", "quote q", "list • b"]);
  });
});

describe("rules", () => {
  it("reads three or more -, * or _ alone on a line", () => {
    expect(outline("a\n---\nb\n***\nc\n_____\nd")).toEqual([
      "text a",
      "rule",
      "text b",
      "rule",
      "text c",
      "rule",
      "text d",
    ]);
  });

  it("leaves two, and a line with anything else on it", () => {
    expect(outline("--")).toEqual(["text --"]);
    expect(outline("--- cut here")).toEqual(["text --- cut here"]);
    expect(outline("-*-")).toEqual(["text -*-"]);
  });
});

describe("blank lines", () => {
  it("are dropped next to a block and kept between plain lines", () => {
    expect(outline("# Title\n\nfirst\n\nsecond\n\n- a\n\nlast")).toEqual([
      "h1 Title",
      "text first\n\nsecond",
      "list • a",
      "text last",
    ]);
  });
});

describe("code blocks", () => {
  it("are left whole, whatever their lines start with", () => {
    const code = "```\n# not a heading\n- not a row\n> not a quote\n---\n```";
    expect(outline(`before\n${code}\nafter`)).toEqual([`text before\n${code}\nafter`]);
  });

  it("are left whole when they hold an address or a #word", () => {
    const sh = "```sh\ncurl -O https://example.com/a.sh\n# run it\n- x\nbash a.sh\n```";
    expect(outline(`# Install\n${sh}\n- done`)).toEqual(["h1 Install", `text ${sh}`, "list • done"]);
    const c = "```c\n#include <stdio.h>\n# define X 1\n> y\n```";
    expect(outline(c)).toEqual([`text ${c}`]);
    // Nor is anything in them lifted out, masked or read as a mention.
    const mixed = `\`\`\`\n- [a](https://example.com/x) https://cdn.example.com/a.jpg nostr:${npub}\n\`\`\``;
    expect(outline(mixed)).toEqual([`text ${mixed}`]);
    expect(read(mixed).attachments).toEqual([]);
  });

  it("only between two fences: one that is never closed is text", () => {
    expect(outline("```\n# Title")).toEqual(["text ```", "h1 Title"]);
  });

  it("do not stop a heading above them", () => {
    expect(outline("## Run\n```sh\n# comment\nls\n```")).toEqual(["h2 Run", "text ```sh\n# comment\nls\n```"]);
  });
});

describe("masked links", () => {
  const URL = "https://github.com/ummilabs/TheWired/releases/tag/v0.8.3";

  it("turns [label](url) into one link that carries its host", () => {
    expect(outline(`get [The Wired v0.8.3](${URL}) now`)).toEqual([`text get <The Wired v0.8.3|${URL}|github.com> now`]);
  });

  it("ends the URL at the closing bracket, whatever follows it", () => {
    for (const tail of [".", "?", "!", ",", ")", "for more", ":"]) {
      expect(outline(`see [this](${URL})${tail}`)).toEqual([`text see <this|${URL}|github.com>${tail}`]);
    }
  });

  it("leaves the text right after a link as it was typed", () => {
    expect(outline("see [this](https://example.com/a)\u2014it is new")).toEqual([
      "text see <this|https://example.com/a|example.com>\u2014it is new",
    ]);
    expect(outline("[公式サイト](https://example.com/a)を見てください")).toEqual([
      "text <公式サイト|https://example.com/a|example.com>を見てください",
    ]);
    expect(outline("[gh](https://github.com)!")).toEqual(["text <gh|https://github.com/|github.com>!"]);
    expect(outline(`[a](https://example.com/a)#tag [b](https://example.com/b)nostr:${npub}`)).toEqual([
      "text <a|https://example.com/a|example.com>#tag <b|https://example.com/b|example.com><mention>",
    ]);
  });

  it("reads links with nothing between them", () => {
    expect(outline("[Mac](https://github.com/a/b)/[Windows](https://example.com/w)")).toEqual([
      "text <Mac|https://github.com/a/b|github.com>/<Windows|https://example.com/w|example.com>",
    ]);
    expect(outline("[EN](https://example.com/en)|[FR](https://example.com/fr)[DE](https://example.com/de)")).toEqual([
      "text <EN|https://example.com/en|example.com>|<FR|https://example.com/fr|example.com><DE|https://example.com/de|example.com>",
    ]);
  });

  it("takes a number, a hashtag, a mention and an emoji in the label", () => {
    expect(outline("see [PR #301](https://github.com/a/b) ok")).toEqual([
      "text see <PR #301|https://github.com/a/b|github.com> ok",
    ]);
    expect(outline("[about #music](https://example.com/m)")).toEqual(["text <about #music|https://example.com/m|example.com>"]);
    expect(outline(`[ask nostr:${npub} here](https://example.com/m)`)).toEqual([
      "text <ask <mention> here|https://example.com/m|example.com>",
    ]);
    const emoji = [["emoji", "wave", "https://cdn.example.com/wave.png"]];
    expect(outline("[hi :wave:](https://example.com/m)", undefined, emoji)).toEqual([
      "text <hi <custom-emoji>|https://example.com/m|example.com>",
    ]);
    // Words again, so that a mark around them still finds both of its ends.
    expect(read("[**PR #301**](https://github.com/a/b)").blocks).toMatchObject([
      { items: [{ label: [{ type: "text", text: "**PR #301**" }] }] },
    ]);
  });

  it("does not put a shared post inside a link", () => {
    const note = `nostr:${nip19.noteEncode("b".repeat(64))}`;
    expect(outline(`[${note}](https://example.com/m)`)).toEqual(["text []({https://example.com/m})"]);
    expect(read(`[${note}](https://example.com/m)`).attachments).toMatchObject([{ type: "event-ref" }]);
  });

  it("lifts out what the message shows below its text, once", () => {
    const { blocks, attachments } = read("[a cat](https://cdn.example.com/a.jpg)\u2014mine, [b](https://example.com/b)");
    expect(blocks).toMatchObject([{ items: [{ text: "a cat\u2014mine, " }, { type: "link" }] }]);
    expect(attachments).toMatchObject([{ type: "image", url: "https://cdn.example.com/a.jpg" }]);
  });

  it("keeps brackets that belong to the URL", () => {
    const wiki = "https://en.wikipedia.org/wiki/Nostr_(protocol)";
    expect(outline(`[wiki](${wiki})`)).toEqual([`text <wiki|${wiki}|en.wikipedia.org>`]);
  });

  it("works inside a heading and a list row", () => {
    expect(outline(`# [a](${URL})\n1. **Download** [b](${URL})`)).toEqual([
      `h1 <a|${URL}|github.com>`,
      `list 1. **Download** <b|${URL}|github.com>`,
    ]);
  });

  it("gives the host as the browser reads it", () => {
    const [ascii] = read("[x](https://GitHub.COM/a)").blocks;
    expect(ascii).toMatchObject({ items: [{ type: "link", host: "github.com" }] });
    // A look-alike name is shown in its encoded form, which cannot pass for another.
    const [idn] = read("[x](https://bücher.example/a)").blocks;
    expect(idn).toMatchObject({ items: [{ type: "link", host: "xn--bcher-kva.example" }] });
  });

  it("never covers one address with another", () => {
    expect(outline("[www.github.com](https://evil.example/x)")).toEqual([
      "text [www.github.com]({https://evil.example/x})",
    ]);
    expect(outline("[ftp://github.com/login](https://evil.example/x)")).toEqual([
      "text [ftp://github.com/login]({https://evil.example/x})",
    ]);
    // An http address in the label is read by the parser as part of one long
    // URL, as before: there is no label left to mask anything with.
    const { blocks } = read("[https://github.com/login](https://evil.example/x)");
    expect(blocks).toHaveLength(1);
    expect(JSON.stringify(blocks)).not.toContain('"link"');
  });

  it("leaves what is not a whole link", () => {
    expect(outline(`[open](${URL} and more`)).toEqual([`text [open]({${URL}} and more`]);
    expect(outline(`[](${URL})`)).toEqual([`text []({${URL}})`]);
    expect(outline(`(${URL})`)).toEqual([`text ({${URL}})`]);
    expect(outline("call fns[i]() and list[0](x)")).toEqual(["text call fns[i]() and list[0](x)"]);
  });

  it("opens a link to the platform's own pages in the app", () => {
    const profile = `https://thewired.app/profile/${npub}`;
    const [block] = read(`[her profile](${profile})`).blocks;
    expect(block).toEqual({
      type: "text",
      items: [{ type: "link", url: profile, label: [{ type: "text", text: "her profile" }], host: "thewired.app", path: `/profile/${PK}` }],
    });
  });

  it("around a picture, the brackets go and the picture is drawn below", () => {
    const img = "https://cdn.example.com/a.jpg";
    // Image syntax: the alt text goes too.
    expect(outline(`look ![a cat](${img}) there`)).toEqual(["text look there"]);
    // Link syntax: the label stays as words.
    expect(outline(`look [a cat](${img}) there`)).toEqual(["text look a cat there"]);
    expect(outline(`![a cat](${img})`)).toEqual([]);
  });

  it("around a link that is drawn as a card, the label stays as words", () => {
    const yt = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    expect(outline(`watch [this video](${yt}) tonight`)).toEqual(["text watch this video tonight"]);
    const card = "https://music.example/album/1";
    expect(outline(`hear [the album](${card})`, (url) => url === card)).toEqual(["text hear the album"]);
  });
});

describe("limits", () => {
  it("masks a bounded number of links, and still reads code after them", () => {
    const link = "[a](https://example.com/b) ";
    const { blocks } = read(`${link.repeat(MAX_LINKS + 5)}\n\`\`\`\n# https://example.com/c\n\`\`\``);
    expect(blocks).toHaveLength(1);
    const items = blocks[0].type === "text" ? blocks[0].items : [];
    expect(items.filter((item) => item.type === "link")).toHaveLength(MAX_LINKS);
    expect(show(items).endsWith("```\n# https://example.com/c\n```")).toBe(true);
  });

  it("leaves a link with a very long label or address as typed", () => {
    const has = (content: string) => JSON.stringify(read(content).blocks).includes('"link"');
    expect(has(`[a](https://example.com/${"b".repeat(4000)})`)).toBe(true);
    expect(has(`[a](https://example.com/${"b".repeat(4200)})`)).toBe(false);
    expect(has(`[${"a".repeat(500)}](https://example.com/b)`)).toBe(true);
    expect(has(`[${"a".repeat(501)}](https://example.com/b)`)).toBe(false);
  });

  it("draws a bounded number of lines as blocks and the rest as text", () => {
    const { blocks } = read("- a\n".repeat(MAX_MARKED_LINES + 5));
    expect(blocks.map((block) => block.type)).toEqual(["list", "text"]);
    expect(blocks[0].type === "list" && blocks[0].rows).toHaveLength(MAX_MARKED_LINES);
  });
});

describe("the announcement that showed the gap", () => {
  it("reads as headings, a list, a quote and a rule", () => {
    const content = [
      "# ⚠️ Windows users: install 0.8.3 by hand, once",
      "",
      "Versions of **The Wired** before **0.8.3** can no longer update themselves on Windows.",
      "",
      "## The fix (same for everyone on Windows)",
      "",
      "1. **Download** the 0.8.3 installer: [The Wired v0.8.3](https://github.com/ummilabs/TheWired/releases/tag/v0.8.3)",
      "2. **Run it** over your existing copy. You don't need to uninstall first.",
      '3. If it says "The Wired is running! Click OK to kill it", click **OK**.',
      "",
      '> **Your account and key stay.** Leave **"Delete the application data"** unticked.',
      "",
      "**On an ARM PC?** If the installer says it can't close The Wired, restart your PC and run it again.",
      "",
      "## Which version do I have?",
      "",
      "Open **Settings → App**. If **Check for updates** shows an error, you're on an old version and need this.",
      "",
      "---",
      "",
      "From 0.8.3 on, updates inside the app work again. **Mac and Linux are not affected.**",
    ].join("\n");
    expect(outline(content).map((line) => line.split(" ")[0])).toEqual([
      "h1",
      "text",
      "h2",
      "list",
      "quote",
      "text",
      "h2",
      "text",
      "rule",
      "text",
    ]);
    expect(outline(content)[3]).toContain(
      "<The Wired v0.8.3|https://github.com/ummilabs/TheWired/releases/tag/v0.8.3|github.com>",
    );
  });
});
