import { describe, it, expect } from "vitest";
import { readPublishedAt } from "../publishedAt";

const at = (published?: string, created_at = 2_000) => ({
  created_at,
  tags: published === undefined ? [["d", "x"]] : [["d", "x"], ["published_at", published]],
});

describe("readPublishedAt", () => {
  it("reads the first-publish time", () => {
    expect(readPublishedAt(at("1500"))).toBe(1500);
  });

  it("is undefined when absent or not a positive number", () => {
    expect(readPublishedAt(at())).toBeUndefined();
    expect(readPublishedAt(at("soon"))).toBeUndefined();
    expect(readPublishedAt(at("0"))).toBeUndefined();
    expect(readPublishedAt(at("-5"))).toBeUndefined();
  });

  it("never believes a time later than the version itself (milliseconds, a clock ahead)", () => {
    expect(readPublishedAt(at("1999000"))).toBe(2_000);
    expect(readPublishedAt(at("2001"))).toBe(2_000);
  });
});
