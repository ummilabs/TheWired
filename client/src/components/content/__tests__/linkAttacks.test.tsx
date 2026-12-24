/**
 * Attacks on the masked links of chat and DM messages. A message is the least
 * trusted input the app draws, and `[label](url)` lets its sender choose the
 * words on a link, so each case here is something a sender could try. When a
 * new disguise is found, add it.
 *
 * What must hold for any message:
 *  - every link leads to http(s), and nothing in a message becomes markup;
 *  - a link that leaves the app shows the host it really leads to right after
 *    its label;
 *  - a label never reads as the address of another site, alone or together
 *    with the text it touches;
 *  - no message is slow to read.
 *
 * Odd characters are built from their code points, so that no tool or editor
 * rewrites them.
 */
import { describe, it, expect, vi, beforeAll } from "vitest";
import { render } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";
import { nip19 } from "nostr-tools";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { GROWTH_TEST, readingGrowth, STEADY } from "@/__tests__/helpers/readingGrowth";
import { contentParser, type ContentSegment } from "@/lib/content/parseContent";
import { parseMessageBlocks } from "@/lib/content/messageBlocks";
import { parseInlineMarkdown } from "@/lib/content/parseInlineMarkdown";
import { RichContent } from "../RichContent";

const names = vi.hoisted(() => new Map<string, string>());
vi.mock("@/features/profile/useProfile", () => ({
  useProfile: (pubkey: string) => ({ profile: names.has(pubkey) ? { name: names.get(pubkey) } : null }),
}));

// A shared post's card asks real relays for the post.
vi.mock("../EmbeddedNote", () => ({ EmbeddedNote: () => null }));

const cp = (...points: number[]) => String.fromCodePoint(...points);
const EVIL = "https://evil.example/x";
const PK = "a".repeat(64);
const npub = nip19.npubEncode(PK);
const OWN = `https://thewired.app/profile/${npub}`;

async function draw(content: string): Promise<HTMLElement> {
  const { container } = render(
    <Provider store={createTestStore()}>
      <MemoryRouter>
        <RichContent content={content} layout="message" emojiTags={[["emoji", "e", "https://cdn.example.com/e.png"]]} />
      </MemoryRouter>
    </Provider>,
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  return container;
}

/** The links of a message that show something else than their own address. */
const masked = (root: HTMLElement) =>
  [...root.querySelectorAll("a")].filter((a) => a.textContent !== a.getAttribute("href"));

beforeAll(async () => {
  await import("../MessageBlocks");
  await draw("# load the renderer");
});

describe("a label that reads as another site's address", () => {
  const labels: Record<string, string> = {
    "a bare domain": "github.com",
    "a domain and a path": "github.com/login",
    "a domain and a port": "github.com:443/login",
    "upper case": "GitHub.COM",
    "www.": "www.github.com",
    "a scheme": "ftp://github.com/login",
    "a scheme and no domain": "http://localhost:3000",
    "a domain in a sentence": "Sign in at github.com now",
    "a domain in brackets": "the release (github.com)",
    "a login in front of the domain": "github.com@evil.example",
    "a sub-domain of the real host's name": "github.com.evil.example",
    "an e-mail address": "help@github.com",
    bold: "**github.com**",
    "bold in the middle": "git**hub**.com",
    "marks around the dot": "github**.**com",
    italics: "_github.com_",
    code: "`github.com`",
    "a spoiler": "||github.com||",
    "a backslash": "github\\.com",
    "a zero-width space": `git${cp(0x200b)}hub.com`,
    "a zero-width space at the dot": `github${cp(0x200b)}.${cp(0x200b)}com`,
    "a soft hyphen": `github.c${cp(0xad)}om`,
    "a word joiner": `github${cp(0x2060)}.com`,
    "a zero-width no-break space": `github${cp(0xfeff)}.com`,
    "a combining joiner": `github.${cp(0x34f)}com`,
    "a Hangul filler": `github${cp(0x3164)}.com`,
    "a variation selector": `github.${cp(0xfe0f)}com`,
    "tag characters": `github${cp(0xe0061)}.com`,
    "a control character": `github${cp(1)}.com`,
    "a hair space": `github${cp(0x200a)}.com`,
    "a blank Braille cell": `github${cp(0x2800)}.com`,
    "a mark under the dot": `github.${cp(0x332)}com`,
    "a right-to-left override": `${cp(0x202e)}moc.buhtig`,
    "an override and a file ending": `${cp(0x202e)}moc.buhtig.sj`,
    "an isolate": `${cp(0x2067)}github.com${cp(0x2069)}`,
    "full-width letters": [..."github.com"].map((c) => (c === "." ? c : cp(c.charCodeAt(0) + 0xfee0))).join(""),
    "a full-width dot": `github${cp(0xff0e)}com`,
    "a one dot leader": `github${cp(0x2024)}com`,
    "an ideographic full stop": `github${cp(0x3002)}com`,
    "an Arabic zero as the dot": `github${cp(0x660)}com`,
    "a Lisu letter as the dot": `github${cp(0xa4f8)}com`,
    "mathematical letters": `github.${cp(0x1d5bc, 0x1d5c8, 0x1d5c6)}`,
    "a Cyrillic look-alike": `g${cp(0x456)}thub.com`,
    "a Cyrillic ending": `github.${cp(0x441)}om`,
    "another script": "пример.рф",
    "the real host and another": "evil.example or github.com",
  };

  for (const [what, label] of Object.entries(labels)) {
    it(`is not used: ${what}`, async () => {
      const root = await draw(`see [${label}](${EVIL}) now`);
      expect(masked(root)).toEqual([]);
      // Left as typed, with the address in the open.
      expect(root.textContent).toContain(EVIL);
    });
  }

  it("is not used on a link that opens in the app either, which prints no host", async () => {
    expect(masked(await draw(`[github.com](${OWN})`))).toEqual([]);
  });

  it("is used when it is the link's own", async () => {
    for (const label of ["github.com", "github.com/a/b", "www.github.com", "https://github.com/a/b"]) {
      const root = await draw(`see [${label}](https://github.com/a/b) now`);
      expect(root.textContent).toBe(`see ${label} (github.com) now`);
      expect(root.querySelector("a")?.textContent).toBe(label);
    }
  });

  it("is not seen in ordinary labels", async () => {
    const ordinary = ["The Wired v0.8.3", "Node.js docs", "setup.exe", "e.g. this one", "Wait...what", "1.5 GB", "Dr. Smith", "公式サイト。"];
    for (const label of ordinary) {
      const root = await draw(`get [${label}](${EVIL})`);
      expect(root.textContent).toBe(`get ${label} (evil.example)`);
    }
  });
});

describe("an address made of a label and what it touches", () => {
  const messages: Record<string, string> = {
    "the path of a bare domain": `github.com/[login](${EVIL})`,
    "the path of a link": `https://github.com/[login](${EVIL})`,
    "the end of a query": `https://github.com/?a=b,c&next=[login](${EVIL})`,
    "the ending of a name": `github[.com](${EVIL})`,
    "the ending after the dot": `github.[com/login](${EVIL})`,
    "an ideographic full stop before the ending": `github${cp(0x3002)}[com/login](${EVIL})`,
    "a port": `github.com:[443/login](${EVIL})`,
    "bold around the name": `**github.com/**[login](${EVIL})`,
    "a zero-width no-break space between them": `github.${cp(0xfeff)}[com/login](${EVIL})`,
    "many zero-width spaces between them": `github.${cp(0x200b).repeat(2000)}[com/login](${EVIL})`,
    "two links in the app, which print no host": `[git](${OWN})[hub](${OWN})[.com/login](${EVIL})`,
    "a label left behind by a picture": `[github](https://cdn.example.com/a.jpg)[.com/login](${EVIL})`,
    "a picture between them": `github![x](https://cdn.example.com/a.jpg)[.com/login](${EVIL})`,
    "a mention's name": `nostr:${npub}[.com/login](${EVIL})`,
    "a shared post between them": `github.nostr:${nip19.noteEncode(PK)}[com/login](${EVIL})`,
  };
  for (const [what, message] of Object.entries(messages)) {
    it(`is not made: ${what}`, async () => {
      const root = await draw(message);
      expect([...root.querySelectorAll("a")].filter((a) => /^\.?(com\/|443\/)?(login|com)/.test(a.textContent ?? ""))).toEqual([]);
      expect(root.textContent).toContain(EVIL);
    });
  }

  it("does not stop a link after a word, a bracket or another link", async () => {
    const root = await draw(`(see github.com) [a](${EVIL}), docs:[b](${EVIL})/[c](${EVIL})`);
    expect(masked(root).map((a) => a.textContent)).toEqual(["a", "b", "c"]);
  });
});

describe("a profile name in a label", () => {
  it("is not shown when it reads as another site's address", async () => {
    for (const name of ["github.com/login", `${cp(0x202e)}moc.buhtig.sj`, `github${cp(0x200b)}.com`, cp(0x200b)]) {
      names.set(PK, name);
      const root = await draw(`[nostr:${npub}](${EVIL})`);
      expect(root.querySelector("a")?.textContent).toBe("@aaaaaaaa...");
      expect(root.textContent).toContain("(evil.example)");
    }
    names.set(PK, "Luna");
    expect((await draw(`[ask nostr:${npub}](${EVIL})`)).textContent).toBe("ask @Luna (evil.example)");
    names.clear();
  });
});

describe("the printed host", () => {
  const hosts: Record<string, [url: string, host: string]> = {
    "a login that looks like a host": ["https://github.com@evil.example/x", "evil.example"],
    "a login and a password": ["https://github.com:443@evil.example/x", "evil.example"],
    "a backslash before the real path": ["https://evil.example\\@github.com/x", "evil.example"],
    "a host that starts like another": ["https://github.com.evil.example/x", "github.com.evil.example"],
    "another address in the path": ["https://evil.example/https://github.com/", "evil.example"],
    "another address after the #": ["https://evil.example/#github.com", "evil.example"],
    "a look-alike letter": [`https://g${cp(0x456)}thub.com/x`, "xn--gthub-n2e.com"],
    "a full-width dot": [`https://evil${cp(0xff0e)}example/x`, "evil.example"],
    "percent codes": ["https://%65vil.example/x", "evil.example"],
    "a direction override in the path": [`https://evil.example/${cp(0x202e)}moc.buhtig`, "evil.example"],
  };
  for (const [what, [url, host]] of Object.entries(hosts)) {
    it(`is where the link leads: ${what}`, async () => {
      const root = await draw(`[Sign in](${url})`);
      const link = root.querySelector("a") as HTMLAnchorElement;
      expect(link.textContent).toBe("Sign in");
      expect(new URL(link.href).hostname).toBe(host);
      expect(link.nextElementSibling?.textContent).toBe(`(${host})`);
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    });
  }

  it("cannot be pushed away or left without a label", async () => {
    const root = await draw(`[go${" ".repeat(200)}${cp(0xa0).repeat(200)}now](${EVIL})`);
    expect(root.textContent).toBe("go now (evil.example)");
    for (const nothing of [" ", cp(0x200b), cp(0x2800), cp(0x3164), "**", cp(0x202e)]) {
      expect(masked(await draw(`a [${nothing}](${EVIL})`))).toEqual([]);
    }
  });

  it("cannot be turned around from outside the link", async () => {
    const root = await draw(`${cp(0x202e)}see [this${cp(0x202e)}](${EVIL})`);
    const link = root.querySelector("a") as HTMLAnchorElement;
    expect(link.firstElementChild?.tagName).toBe("BDI");
    // The label's own controls are gone, so they cannot reach past it either.
    expect(link.textContent).toBe("this");
    expect(link.nextElementSibling?.tagName).toBe("BDI");
    expect(link.nextElementSibling?.getAttribute("dir")).toBe("ltr");
  });
});

describe("an address on its own", () => {
  it.each([`${EVIL}/nigol/moc.buhtig//:sptth`, OWN])(
    "is set apart from a direction override in front of it, in messages and notes: %s",
    (url) => {
      // Printed back to front, the first one starts "https://github.com/login".
      for (const layout of ["message", undefined] as const) {
        const { container } = render(
          <Provider store={createTestStore()}>
            <MemoryRouter>
              <RichContent content={`Sign in: ${cp(0x202e)} ${url}`} layout={layout} />
            </MemoryRouter>
          </Provider>,
        );
        const link = container.querySelector("a") as HTMLAnchorElement;
        expect(link.textContent).toBe(url);
        expect(link.getAttribute("dir")).toBe("ltr");
      }
    },
  );
});

describe("links that are not http(s), and markup", () => {
  it("never become a link", async () => {
    const urls = [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      `java${cp(9)}script:alert(1)`,
      `${cp(1)}javascript:alert(1)`,
      "javascript://example.com/%0aalert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "tauri://localhost",
      "asset://localhost/etc/passwd",
      "ipc://localhost",
      "thewired://login",
      "nostrconnect://x",
      "smb://evil.example/share",
      "//evil.example/x",
      "/settings",
      "http://",
      "https://localhost:9080/x",
    ];
    for (const url of urls) {
      const root = await draw(`# t\n[click](${url})`);
      expect([url, root.querySelectorAll("a").length]).toEqual([url, 0]);
      expect(root.textContent).toContain("[click](");
    }
  });

  it("are shown as the address they are read as when the slashes are missing", async () => {
    for (const url of ["https:evil.example", "https:/evil.example"]) {
      const root = await draw(`[click](${url})`);
      expect(root.textContent).toBe("[click](https://evil.example/)");
    }
  });

  it("stay text wherever a message can hold them", async () => {
    const html = '<img src=x onerror="alert(1)"><script>alert(1)</script><a href="javascript:alert(1)">x</a>';
    const quote = '"><img/src=x/onerror=alert(1)>';
    const root = await draw(
      [`# ${html}`, `> ${html}`, `- ${html}`, `1. ${html}`, "```html", html, "```", `[${html}](${EVIL})`, `[b](${EVIL}${quote})`].join("\n"),
    );
    expect(root.querySelectorAll("img, script, iframe, object, embed, form, style")).toHaveLength(0);
    for (const el of root.querySelectorAll("*")) {
      for (const attr of el.attributes) expect(attr.name.startsWith("on")).toBe(false);
    }
    for (const a of root.querySelectorAll("a")) expect(a.getAttribute("href")).toMatch(/^https:\/\/evil\.example\//);
  });
});

/** What a run of segments looks like, letter by letter (marks drawn away). */
function seen(items: ContentSegment[]): string {
  return items
    .map((item) => {
      if (item.type === "text") return parseInlineMarkdown(item.text).map((token) => token.text).join("");
      if (item.type === "link") return seen(item.label) + (item.path ? "" : ` (${item.host})`);
      if (item.type === "hashtag") return `#${item.value}`;
      if (item.type === "url" || item.type === "app-link") return item.url;
      // A mention or an emoji: something is drawn there.
      return cp(0x25a1);
    })
    .join("");
}

describe("messages put together at random", () => {
  it("never show github.com on a link that leads somewhere else", () => {
    const parts = [
      "github", "git", "hub", ".", ".com", "com", "/login", "/", "github.com", "https://github.com/", "www.",
      "[", "[", "[", "![", "](", `](${EVIL})`, `](${EVIL})`, `](${EVIL})`, `](${OWN})`, "](https://cdn.example.com/a.jpg)",
      "**", "*", "_", "`", "||", "~~", "\\", "```", " ", "\n", "# ", "- ", "> ", "#", "#a", ")", "(", ":e:", ",",
      `nostr:${npub}`, cp(0x200b), cp(0xfeff), cp(0x202e), cp(0xad), cp(0x200a), cp(0xff0e), cp(0x3002), cp(0x2028),
    ];
    // A fixed seed: a failure can be run again.
    let state = 0x2f6e2b1;
    const next = (n: number) => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
      return (state >>> 8) % n;
    };
    const parse = contentParser([["emoji", "e", "https://cdn.example.com/e.png"]]);
    const plain = (value: string) =>
      value
        .replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]|\u200A/gu, "")
        .normalize("NFKC")
        .replaceAll(cp(0x3002), ".")
        .toLowerCase();
    let links = 0;
    for (let round = 0; round < 20_000; round++) {
      const message = Array.from({ length: 2 + next(11) }, () => parts[next(parts.length)]).join("");
      const { blocks } = parseMessageBlocks(message, parse);
      const lines = blocks.flatMap((block) =>
        block.type === "rule" ? [] : block.type === "list" ? block.rows.map((row) => row.items) : [block.items],
      );
      for (const items of lines) {
        items.forEach((item, i) => {
          if (item.type !== "link") return;
          links++;
          expect(item.url).toMatch(/^https:\/\//);
          expect(item.host).toBe(new URL(item.url).hostname);
          // The word the label ends, with everything in front that touches it.
          const before = plain(seen(items.slice(0, i))).split(/\s/).pop() ?? "";
          const label = plain(seen(item.label));
          const word = before + label;
          const at = word.lastIndexOf("github.com");
          const onLabel = at >= 0 && at + "github.com".length > before.length;
          const inPath = at >= 0 && /^[\w./:-]*\w$/.test(word.slice(at, before.length + 1));
          if (onLabel || inPath) throw new Error(`${JSON.stringify(message)} reads ${JSON.stringify(word)} on ${item.url}`);
        });
      }
    }
    // The messages did make links, so the check above looked at something.
    expect(links).toBeGreaterThan(500);
  }, 30_000);
});

describe("messages built to be slow", () => {
  const fill = (part: string, size: number) => part.repeat(Math.ceil(size / part.length));
  const messages: Record<string, (size: number) => string> = {
    "opening brackets": (size) => fill("[", size),
    "opening brackets and words": (size) => fill("[a ", size),
    "one endless label": (size) => `[${fill("a", size)}](${EVIL})`,
    "labels just inside the limit": (size) => fill(`[${"a.b-".repeat(124)}](${EVIL}) `, size),
    "links that never close": (size) => fill("[a](https://b.cc/", size),
    "links that never close, with brackets": (size) => fill("[a](https://b.cc/(((", size),
    "links that are refused": (size) => fill(`[github.com](${EVIL})`, size),
    "links that touch": (size) => fill("[a](https://b.cc)", size),
    "a long word in front of many links": (size) => fill(`${"a.".repeat(100)}[a.b](https://b.cc)`, size),
    "dots": (size) => `[${fill(".", size)}](${EVIL})`,
    "zero-width spaces": (size) => fill(`${cp(0x200b).repeat(50)}[${cp(0x200b)}](${EVIL})`, size),
    "fences that never close": (size) => fill("``` `` ", size),
    "backticks": (size) => fill("`", size),
    "list rows": (size) => fill("- a\n", size),
    "headings": (size) => fill("# a\n", size),
    "quotes": (size) => fill("> \n", size),
    "spaces in front of a mark": (size) => fill(" ", size),
    "hashes": (size) => fill("#", size),
    "rules": (size) => fill("---\n", size),
  };
  for (const [what, message] of Object.entries(messages)) {
    it(`are read in time: ${what}`, GROWTH_TEST, () => {
      const parse = contentParser(
        undefined,
        { pubkey: PK, tags: Array.from({ length: 2000 }, (_, i) => ["imeta", `url https://cdn.example.com/${i}.jpg`, "m image/jpeg"]) } as never,
      );
      expect(readingGrowth(message, (text) => parseMessageBlocks(text, parse))).toBeLessThan(STEADY);
    });
  }
});
