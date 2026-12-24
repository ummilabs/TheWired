/**
 * The share pages' text handling (services/share/content.ts) runs on the
 * request path over text anyone can publish, so it must stay linear: no
 * crafted note or article may hold the event loop.
 */
import { describe, it, expect } from "vitest";
import { articleExcerpt, segmentText } from "../../src/services/share/content.js";

/** The relay accepts content up to 100 KB; fetch-on-miss reads up to 256 KB. */
const SIZES = [100 * 1024, 256 * 1024];

function timed(fn: () => void): number {
  const started = performance.now();
  fn();
  return performance.now() - started;
}

/**
 * The longest one call may take, in milliseconds.
 *
 * This is a check for work that grows faster than the input, not a speed
 * target. A regex that backtracks takes from many seconds to minutes on these
 * sizes; the linear code takes from a few milliseconds to about 80 on a
 * laptop (the slowest input is `![x`: a look-ahead of up to 300 characters at
 * every third one). The same call has taken 370 ms on a shared CI runner, so
 * a limit of 250 failed there with nothing wrong.
 */
const LIMIT_MS = 1_500;

describe("articleExcerpt", () => {
  it("stays fast on input built to make markdown regexes backtrack", () => {
    for (const unit of ["[x *a _a ", "*a ", " _a", "[x", "**a ", "~~a ", "`a ", "![x"]) {
      for (const size of SIZES) {
        const md = unit.repeat(Math.ceil(size / unit.length));
        expect(timed(() => articleExcerpt(md)), `${JSON.stringify(unit)} × ${size}`).toBeLessThan(LIMIT_MS);
      }
    }
  });

  it("still strips inline markdown from the shown paragraphs and counts the rest", () => {
    const md = [
      "# Title",
      "",
      "Some **bold**, *em*, _under_, ~~gone~~, `code` and a [link](https://example.com/x) with ![img](https://x.y/z.png).",
      "",
      "Second paragraph.",
      "",
      "Third one, not shown.",
    ].join("\n");
    const ex = articleExcerpt(md);
    expect(ex.paragraphs).toEqual(["Some bold, em, under, gone, code and a link with .", "Second paragraph."]);
    // The heading and the third paragraph: "Title" + "Third one, not shown".
    expect(ex.moreWords).toBe(5);
  });
});

describe("segmentText", () => {
  it("does work bounded by the budget, not the note's length", () => {
    for (const size of SIZES) {
      const lines = "\n".repeat(size);
      const r = segmentText(lines + "words", { names: new Map(), maxChars: 280 });
      expect(r.segs.length).toBeLessThan(300);
      const tags = "#tag ".repeat(size / 5);
      expect(timed(() => segmentText(tags, { names: new Map(), maxChars: 280 }))).toBeLessThan(LIMIT_MS);
    }
  });
});

describe("articleExcerpt markdown", () => {
  it("strips titled links and images, <...> targets and emphasis nested in bold", () => {
    const md = [
      'See [the docs](https://example.com/docs "The docs") and ![a chart](https://example.com/c.png "Chart").',
      "",
      "Open [this one](<https://example.com/a b>) please.",
      "",
      "Some **bold with *nested* emphasis** and ***both*** done.",
    ].join("\n");
    const { paragraphs } = articleExcerpt(md, 3);
    expect(paragraphs).toEqual([
      "See the docs and .",
      "Open this one please.",
      "Some bold with nested emphasis and both done.",
    ]);
  });
});
