import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { GROWTH_TEST, readingGrowth, STEADY } from "@/__tests__/helpers/readingGrowth";
import { remarkRealHost } from "@/lib/content/remarkRealHost";
import { ArticleMarkdown } from "@/features/longform/ArticleMarkdown";
import { AIMarkdown } from "@/features/ai/markdown/AIMarkdown";

/**
 * Articles and AI answers are written by other people (an answer can repeat a
 * page the assistant read). A label that reads as another site's address must
 * not be all there is to see. The disguises themselves are tried on chat
 * messages in `linkAttacks.test.tsx`; both use the rule in `linkLabel.ts`.
 */

const EVIL = "https://evil.example/x";
const cp = (code: number) => String.fromCodePoint(code);

/** (An AI answer is drawn a block at a time, so these are no links there.) */
it.each([`[github.com][1]\n\n[1]: ${EVIL}`, `[github.com]\n\n[github.com]: ${EVIL}`])(
  "an article's link with its address further down shows where it leads: %j",
  (content) => {
    const { container } = render(<ArticleMarkdown content={content} />);
    expect(container.querySelector("a[href]")?.getAttribute("href")).toBe(EVIL);
    expect(container.querySelector("bdi")?.textContent).toBe(" (evil.example)");
  },
);

const views: [string, (content: string) => HTMLElement][] = [
  ["an article", (content) => render(<ArticleMarkdown content={content} />).container],
  ["an AI answer", (content) => render(<AIMarkdown content={content} />).container],
];

describe.each(views)("a link in %s", (_, draw) => {
  it.each([
    ["a domain", `[github.com](${EVIL})`],
    ["a domain and a path", `[github.com/login](${EVIL})`],
    ["a whole address", `[https://github.com/login](${EVIL})`],
    ["a sentence", `[Sign in at github.com now](${EVIL})`],
    ["bold in the middle", `[git**hub**.com](${EVIL})`],
    ["code", `[\`github.com\`](${EVIL})`],
    ["a zero-width space", `[github${cp(0x200b)}.com](${EVIL})`],
    ["a full-width full stop", `[github${cp(0xff0e)}com](${EVIL})`],
    ["a character reference", `[github&#46;com](${EVIL})`],
    ["the start of the name in front of it", `github.[com/login](${EVIL})`],
    ["the end of the name after it", `[github](${EVIL}).com/login`],
    ["the name inside other marks", `**git*hub.[com](${EVIL})***`],
    ["a heading", `# [github.com](${EVIL})`],
    ["a list", `- a\n- [github.com](${EVIL})`],
    ["a quote", `> [github.com](${EVIL})`],
    ["a table", `| a |\n| - |\n| [github.com](${EVIL}) |`],
  ])("shows where it leads when it reads as another site: %s", (_what, content) => {
    const link = draw(content).querySelector("a[href]");
    expect(link?.getAttribute("href")).toBe(EVIL);
    expect(link?.nextElementSibling?.tagName).toBe("BDI");
    expect(link?.nextElementSibling?.textContent).toBe(" (evil.example)");
  });

  it("is set apart from a direction override in front of it", () => {
    const link = draw(`${cp(0x202e)} https://evil.example/moc.buhtig//:sptth`).querySelector("a[href]");
    expect(link?.getAttribute("dir")).toBe("auto");
  });

  it("shows the address a mail link really writes to", () => {
    expect(draw("[help@github.com](mailto:a@evil.example)").querySelector("bdi")?.textContent).toBe(" (a@evil.example)");
  });

  it.each([
    ["words", `[our page](${EVIL})`],
    ["its own address", `[evil.example/x](${EVIL})`],
    ["a plain address", `see ${EVIL} now`],
    ["an address in angle brackets", `<${EVIL}>`],
    ["a file name", `[setup.exe](${EVIL}) and [Node.js](${EVIL})`],
    ["a sentence that ends on it", `Read [this](${EVIL}). Then go.`],
    ["its own site, with www", "[github.com](https://www.github.com/a)"],
    ["a site named elsewhere in the sentence", `On github.com, [this](${EVIL}) is linked`],
  ])("is left as it is with %s", (_what, content) => {
    const view = draw(content);
    expect(view.querySelector("a[href]")).not.toBeNull();
    expect(view.querySelector("bdi")).toBeNull();
  });

  it("adds nothing to what is not drawn as a link", () => {
    const view = draw("[github.com](javascript:alert(1)) and `[github.com](https://evil.example)`");
    expect(view.querySelector("a[href]")).toBeNull();
    expect(view.querySelector("bdi")).toBeNull();
  });
});

it("stays in step with the size of a text full of links", GROWTH_TEST, () => {
  const transform = remarkRealHost();
  const paragraph = (size: number) => ({
    type: "paragraph",
    children: Array.from({ length: size / 20 }, () => ({
      type: "link",
      url: EVIL,
      children: [{ type: "text", value: "github.com" }],
    })),
  });
  const read = (text: string) => transform({ type: "root", children: [paragraph(text.length)] });
  expect(readingGrowth((size) => "a".repeat(size), read)).toBeLessThan(STEADY);
});
