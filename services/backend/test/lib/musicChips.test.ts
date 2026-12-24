/**
 * The genre and hashtags a release counts toward the browse chips are the
 * same ones its search doc stores, so undoing a count from the doc removes
 * exactly what was added.
 */
import { describe, it, expect } from "vitest";
import { buildMusicSearchDoc, chipGenre, chipHashtags, MAX_CHIP_TAGS } from "../../src/lib/musicSearchDoc.js";

const PK = "a".repeat(64);

describe("music chips", () => {
  it("keeps chip-sized values only, at most MAX_CHIP_TAGS hashtags", () => {
    const tags = [
      ["genre", "x".repeat(65)],
      ...Array.from({ length: MAX_CHIP_TAGS + 5 }, (_, i) => ["t", `tag${i}`]),
      ["t", ""],
      ["t", "y".repeat(65)],
    ];
    expect(chipGenre(tags)).toBe("");
    expect(chipHashtags(tags)).toEqual(Array.from({ length: MAX_CHIP_TAGS }, (_, i) => `tag${i}`));
    expect(chipGenre([["genre", "ambient"]])).toBe("ambient");
  });

  it("stores in the search doc exactly what the chip counts use", () => {
    const tags = [["d", "song"], ["genre", "ambient"], ...Array.from({ length: 25 }, (_, i) => ["t", `t${i}`])];
    const doc = buildMusicSearchDoc({ id: "e".repeat(64), pubkey: PK, created_at: 1, tags }, 31683);
    expect(doc.genre).toBe(chipGenre(tags));
    expect(doc.hashtags).toEqual(chipHashtags(tags));
  });
});
