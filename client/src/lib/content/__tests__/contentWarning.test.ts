import { describe, it, expect } from "vitest";
import { contentWarningOf, coveredText } from "../contentWarning";

const tagged = (...tags: string[][]) => ({ tags });

describe("contentWarningOf", () => {
  it("is null without the tag, and the reason or an empty string with it", () => {
    expect(contentWarningOf(tagged(["t", "nsfw"]))).toBeNull();
    expect(contentWarningOf(tagged(["content-warning"]))).toBe("");
    expect(contentWarningOf(tagged(["content-warning", "spoilers"]))).toBe("spoilers");
  });

  it("keeps an author's reason to one bounded line", () => {
    expect(contentWarningOf(tagged(["content-warning", "  a\n\n b\t c "]))).toBe("a b c");
    expect(contentWarningOf(tagged(["content-warning", "x".repeat(5000)]))).toHaveLength(140);
  });
});

describe("coveredText", () => {
  it("stands in for the words of a flagged event only", () => {
    expect(coveredText(tagged(), false)).toBeNull();
    expect(coveredText(tagged(["content-warning"]), false)).toBe("Content warning");
    expect(coveredText(tagged(["content-warning", "gore"]), false)).toBe("Content warning: gore");
    expect(coveredText(tagged(["content-warning", "gore"]), true)).toBeNull();
  });
});
