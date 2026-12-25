import { describe, expect, it } from "vitest";
import { muteEntries, muteOfTag } from "../muteList";

const PK = "a".repeat(64);

describe("muteEntries", () => {
  it("reads accounts, hashtags, words and threads in list order, each once", () => {
    expect(
      muteEntries([
        ["p", PK, "wss://hint.example"],
        ["t", "Spam"],
        ["word", " Buy Now "],
        ["e", "b".repeat(64)],
        ["p", PK.toUpperCase()],
      ]),
    ).toEqual([
      { type: "pubkey", value: PK },
      { type: "tag", value: "spam" },
      { type: "word", value: "buy now" },
      { type: "event", value: "b".repeat(64) },
    ]);
  });

  it("ignores tags it does not know, empty values and names every object has", () => {
    expect(
      muteEntries([["d", "x"], ["word", "  "], ["p"], [], ["constructor", "x"], ["toString", "x"], ["__proto__", "x"]]),
    ).toEqual([]);
    expect(muteOfTag(["word", 5 as never])).toBeNull();
  });
});
