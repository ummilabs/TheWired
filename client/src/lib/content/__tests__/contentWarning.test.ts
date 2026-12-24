import { describe, it, expect } from "vitest";
import { contentWarningOf, coveredText, withEditTags } from "../contentWarning";

const tagged = (...tags: string[][]) => ({ tags });

describe("contentWarningOf", () => {
  it("is null without the tag, and the reason or an empty string with it", () => {
    expect(contentWarningOf(tagged(["t", "nsfw"]))).toBeNull();
    expect(contentWarningOf(tagged(["content-warning"]))).toBe("");
    expect(contentWarningOf(tagged(["content-warning", "spoilers"]))).toBe("spoilers");
  });

  it("reads the label form of the same warning", () => {
    expect(contentWarningOf(tagged(["L", "content-warning"], ["l", "nudity", "content-warning"]))).toBe("nudity");
    expect(contentWarningOf(tagged(["l", "nudity", "content-warning"], ["l", "gore", "content-warning"]))).toBe("nudity, gore");
    expect(contentWarningOf(tagged(["L", "content-warning"]))).toBe("");
    expect(contentWarningOf(tagged(["l", "nudity", "content-warning"], ["content-warning", "my words"]))).toBe("my words");
    expect(contentWarningOf(tagged(["l", "nudity", "content-warning"], ["content-warning"]))).toBe("nudity");
    expect(contentWarningOf(tagged(["L", "ISO-639-1"], ["l", "en", "ISO-639-1"], ["l", "content-warning"]))).toBeNull();
  });

  it("keeps an author's reason to one bounded line", () => {
    expect(contentWarningOf(tagged(["content-warning", "  a\n\n b\t c "]))).toBe("a b c");
    expect(contentWarningOf(tagged(["content-warning", "x".repeat(5000)]))).toHaveLength(140);
  });
});

describe("withEditTags", () => {
  it("flags a message when either it or its edit is flagged", () => {
    const plain = tagged(["h", "g"]);
    const warned = tagged(["content-warning", "gore"]);
    expect(contentWarningOf(withEditTags(plain, warned.tags))).toBe("gore");
    expect(contentWarningOf(withEditTags(warned, plain.tags))).toBe("gore");
    expect(withEditTags(plain, undefined)).toBe(plain);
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
