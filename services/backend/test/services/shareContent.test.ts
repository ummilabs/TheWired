/**
 * The share pages' text handling (services/share/content.ts) runs on the
 * request path over text anyone can publish, so it must stay linear: no
 * crafted note or article may hold the event loop.
 */
import { describe, it, expect } from "vitest";
import { articleExcerpt, segmentText } from "../../src/services/share/content.js";

/** The relay accepts content up to 100 KB; fetch-on-miss reads up to 256 KB. */
const SIZES = [100 * 1024, 256 * 1024];
/** A run of one character this long, inside a link or at its end. */
const RUN = 100_000;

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
    for (const unit of ["[x *a _a ", "*a ", " _a", "[x", "**a ", "~~a ", "`a ", "![x", "](", "](<", "![](<", '](a "', "]((a)"]) {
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
  it("ends a link before the punctuation that follows it", () => {
    const at = (text: string) => segmentText(text, { names: new Map(), maxChars: 280 });
    for (const [text, href, rest] of [
      ["(see https://example.com/a).", "https://example.com/a", ")."],
      ["https://example.com/a?!", "https://example.com/a", "?!"],
      ["https://example.com/a.b/c, and", "https://example.com/a.b/c", ", and"],
      ["https://example.com/?q=1;x", "https://example.com/?q=1;x", undefined],
    ] as const) {
      const { segs, plain } = at(text);
      const link = segs.findIndex((s) => s.t === "link");
      expect(segs[link], text).toMatchObject({ href });
      expect(segs[link + 1], text).toEqual(rest === undefined ? undefined : { t: "text", v: rest });
      expect(plain, text).toBe(text);
    }
  });

  it("trims a link in linear time, however long the run after it", () => {
    for (const mark of [".", ")", "!?"]) {
      const run = mark.repeat(RUN / mark.length);
      for (const text of [`https://a${run}a`, `https://example.com/${run}`, `${`https://a${run.slice(0, 5_000)}a `.repeat(20)}`]) {
        for (const keepImages of [false, true]) {
          const took = timed(() => segmentText(text, { names: new Map(), keepImages, maxChars: 1500 }));
          expect(took, `${JSON.stringify(mark)}: ${text.length} characters`).toBeLessThan(LIMIT_MS);
        }
      }
    }
  });

  it("shows an address too long to link as text, cut like any other", () => {
    const long = `https://example.com/${"a".repeat(2000)}`;
    const r = segmentText(`${long} end`, { names: new Map(), maxChars: 280 });
    expect(r.segs).toEqual([{ t: "text", v: `${long.slice(0, 280)}…` }]);
    expect(r.truncated).toBe(true);
    // Its length decides, whatever it ends in.
    const dotted = `https://example.com/${".".repeat(3000)}`;
    expect(segmentText(dotted, { names: new Map(), maxChars: 280 }).segs.map((s) => s.t)).toEqual(["text"]);
  });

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

  it("reads a link whose address holds parentheses, and leaves an unclosed one as typed", () => {
    const md = [
      "On [Foo](https://example.com/wiki/Foo_(bar)), and ([the same](https://example.com/Foo)).",
      "",
      "Here [a broken one](https://example.com/Foo ends the line, [this](https://example.com/b) does not.",
    ].join("\n");
    const { paragraphs, totalWords } = articleExcerpt(md, 2);
    expect(paragraphs).toEqual([
      "On Foo, and (the same).",
      "Here [a broken one](https://example.com/Foo ends the line, this does not.",
    ]);
    // "On Foo and the same" + "Here a broken one https example.com Foo ends the line this does not".
    expect(totalWords).toBe(19);
  });
});
