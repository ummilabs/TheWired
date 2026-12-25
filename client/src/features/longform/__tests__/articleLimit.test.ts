import { describe, it, expect } from "vitest";
import { assertArticleFits } from "../articleLimit";
import { buildArticle } from "@/lib/nostr/eventBuilder";

const PK = "1".repeat(64);
const article = (content: string) => buildArticle(PK, { content, title: "T" });

/** The message the author sees, or null when the article fits. */
function articleTooBig(event: ReturnType<typeof article>): string | null {
  try {
    assertArticleFits(event);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

/** What the relay measures: the frame with the finished event in it. */
function frameBytes(content: string): number {
  const event = { ...article(content), id: "a".repeat(64), sig: "b".repeat(128) };
  return new TextEncoder().encode(JSON.stringify(["EVENT", event])).length;
}

describe("assertArticleFits", () => {
  it("lets an article through up to the relay's 102,400 characters", () => {
    expect(articleTooBig(article("Hello"))).toBeNull();
    expect(articleTooBig(article("a".repeat(102_400)))).toBeNull();
  });

  it("says how much to cut when it is longer", () => {
    const why = articleTooBig(article("a".repeat(102_400 + 1_234)));
    expect(why).toContain("103,634 characters");
    expect(why).toContain("limit is 102,400");
    expect(why).toContain("by 1,234");
  });

  it("counts characters like the relay, not UTF-16 units", () => {
    // 30,000 emoji: 60,000 units, 120,000 bytes, 30,000 characters.
    expect(articleTooBig(article("\u{1F600}".repeat(30_000)))).toBeNull();
  });

  it("refuses text under the character limit whose frame is over 128 KB", () => {
    const text = "\u65e5".repeat(50_000); // three bytes each
    expect(frameBytes(text)).toBeGreaterThan(131_072);
    expect(articleTooBig(article(text))).toMatch(/too big: 147 KB, and the limit is 128 KB/);
    // Line breaks and quotes are sent as two bytes.
    expect(articleTooBig(article('"'.repeat(70_000)))).toMatch(/too big/);
  });

  it("draws the line exactly at the relay's frame size", () => {
    const base = frameBytes("");
    const fits = "\u00e9".repeat(Math.floor((131_072 - base) / 2));
    expect(frameBytes(fits)).toBeLessThanOrEqual(131_072);
    expect(articleTooBig(article(fits))).toBeNull();
    expect(articleTooBig(article(fits + "\u00e9"))).not.toBeNull();
  });

  it("refuses too many tags", () => {
    const event = { ...article("x"), tags: Array.from({ length: 2_501 }, () => ["t", "a"]) };
    expect(articleTooBig(event)).toContain("2,501 tags and links, and the limit is 2,500");
  });
});
