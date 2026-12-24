import { describe, it, expect } from "vitest";
import { parseInlineMarkdown } from "../parseInlineMarkdown";
import { parseContent } from "../parseContent";
import { GROWTH_TEST, readingGrowth, STEADY } from "@/__tests__/helpers/readingGrowth";

const outline = (text: string) => parseInlineMarkdown(text).map((token) => `${token.type}:${token.text}`);

describe("parseInlineMarkdown", () => {
  it("reads each mark", () => {
    expect(outline("a **b** c")).toEqual(["plain:a ", "bold:b", "plain: c"]);
    expect(outline("*a* _b_")).toEqual(["italic:a", "plain: ", "italic:b"]);
    expect(outline("***a***")).toEqual(["bold-italic:a"]);
    expect(outline("~~a~~ `b` ||c||")).toEqual(["strikethrough:a", "plain: ", "code:b", "plain: ", "spoiler:c"]);
  });

  it("lets code win over the marks in it, and the longer mark over the shorter", () => {
    expect(outline("`**a**` b")).toEqual(["code:**a**", "plain: b"]);
    expect(outline("```\n*b* `c`\n```")).toEqual(["code-block:*b* `c`\n"]);
    expect(outline("**a *b* c**")).toEqual(["bold:a *b* c"]);
    expect(outline("snake_case_name")).toEqual(["plain:snake_case_name"]);
  });
});

describe("a message built to be slow", () => {
  // Read again and again from each mark, these took seconds, every time the
  // message was drawn.
  const fill = (part: string) => (size: number) => part.repeat(Math.ceil(size / part.length));

  it.each([" _a", "_a ", "** ", "**a** ", "__a ", "`a` ", "``` ", "||a||", "***a**"])(
    "has its inline marks read in time: %j",
    GROWTH_TEST,
    (part) => {
      expect(readingGrowth(fill(part), parseInlineMarkdown)).toBeLessThan(STEADY);
    },
  );

  it.each(["http://a", "http://a/", "http://localhost/invite", "nostr:npub1"])(
    "has its addresses read in time: %j",
    GROWTH_TEST,
    (part) => {
      expect(readingGrowth(fill(part), (text) => parseContent(text))).toBeLessThan(STEADY);
    },
  );
});
