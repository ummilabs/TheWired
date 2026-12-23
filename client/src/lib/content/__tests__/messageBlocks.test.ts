import { describe, it, expect } from "vitest";
import { nip19 } from "nostr-tools";
import { parseContent, type ContentSegment } from "../parseContent";
import { splitMessageSegments } from "../messageLayout";
import { parseMessageBlocks, type MessageBlock } from "../messageBlocks";

/**
 * Every case starts from a message as typed and goes through `parseContent`,
 * the way a real message does: what the NIP-27 parser does to "#", to links
 * and to mentions is part of what is being tested.
 */

const PK = "a".repeat(64);
const npub = nip19.npubEncode(PK);

function show(items: ContentSegment[]): string {
  return items
    .map((item) => {
      switch (item.type) {
        case "text":
          return item.text;
        case "link":
          return `<${item.label}|${item.url}|${item.host}${item.path ? `|${item.path}` : ""}>`;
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
function outline(content: string, isCardUrl?: (url: string) => boolean): string[] {
  return parseMessageBlocks(parseContent(content), isCardUrl).map((block: MessageBlock) => {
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
    const segments = parseContent(content);
    expect(parseMessageBlocks(segments)).toEqual([{ type: "text", items: splitMessageSegments(segments).flow }]);
  });

  it("is nothing at all when the message is only a picture", () => {
    expect(parseMessageBlocks(parseContent("https://cdn.example.com/a.jpg"))).toEqual([]);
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
    const [ascii] = parseMessageBlocks(parseContent("[x](https://GitHub.COM/a)"));
    expect(ascii).toMatchObject({ items: [{ type: "link", label: "x", host: "github.com" }] });
    // A look-alike name is shown in its encoded form, which cannot pass for another.
    const [idn] = parseMessageBlocks(parseContent("[x](https://bücher.example/a)"));
    expect(idn).toMatchObject({ items: [{ type: "link", label: "x", host: "xn--bcher-kva.example" }] });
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
    const blocks = parseMessageBlocks(parseContent("[https://github.com/login](https://evil.example/x)"));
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
    const [block] = parseMessageBlocks(parseContent(`[her profile](${profile})`));
    expect(block).toEqual({
      type: "text",
      items: [{ type: "link", url: profile, label: "her profile", host: "thewired.app", path: `/profile/${PK}` }],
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
