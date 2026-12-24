import { describe, it, expect } from "vitest";
import { readReactionContent } from "../../src/lib/notifications/reactionContent.js";

describe("readReactionContent (NIP-25 content)", () => {
  it.each([
    ["", { kind: "like" }],
    ["+", { kind: "like" }],
    [" + ", { kind: "like" }],
    ["-", { kind: "downvote" }],
    [":blob_wave:", { kind: "custom" }],
    ["🔥", { kind: "emoji", emoji: "🔥" }],
    ["🔥🔥🔥", { kind: "emoji", emoji: "🔥" }],
    ["lol 😭", { kind: "emoji", emoji: "😭" }],
    ["❤️", { kind: "emoji", emoji: "❤️" }],
    ["👍🏽", { kind: "emoji", emoji: "👍🏽" }],
    ["👩‍🎤", { kind: "emoji", emoji: "👩‍🎤" }],
    ["🇯🇵", { kind: "emoji", emoji: "🇯🇵" }],
    ["#️⃣", { kind: "emoji", emoji: "#️⃣" }],
    ["like", { kind: "like" }],
    [":not a code:", { kind: "like" }],
  ])("%j", (raw, out) => {
    expect(readReactionContent(raw)).toEqual(out);
  });

  it("a joined run no one picked as an emoji is a like, not a long title", () => {
    expect(readReactionContent(Array(60).fill("🔥").join("\u200D"))).toEqual({ kind: "like" });
  });

  it("never scans a huge content (a like)", () => {
    expect(readReactionContent("x".repeat(100_000) + "🔥")).toEqual({ kind: "like" });
    expect(readReactionContent(undefined)).toEqual({ kind: "like" });
  });
});
