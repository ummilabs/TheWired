import { describe, it, expect } from "vitest";
import type { NostrEvent } from "@ishtarservices/shared-types";
import {
  REACTION_DOWNVOTE,
  REACTION_LIKE,
  buildReactionTags,
  isCustomEmojiCode,
  normalizeReactionContent,
  reactionEmojiUrl,
  reactionKey,
  reactionPeopleCount,
  reactionPhrase,
  reactionTargetId,
  reactionsPhrase,
  repostTargetId,
  shortcodeName,
  tallyReactions,
} from "../reactions";

function evt(partial: Partial<NostrEvent>): NostrEvent {
  return { id: "id", pubkey: "pk", created_at: 1000, kind: 7, tags: [], content: "", sig: "sig", ...partial };
}

describe("normalizeReactionContent", () => {
  it.each([
    ["", "+"],
    [null, "+"],
    [undefined, "+"],
    ["+", "+"],
    [" + ", "+"],
    ["-", "-"],
    ["🔥", "🔥"],
    ["🔥🔥🔥", "🔥"],
    ["lol 😭", "😭"],
    ["❤️", "❤️"],
    ["👍🏽", "👍🏽"],
    ["👩‍🎤", "👩‍🎤"],
    ["🇯🇵", "🇯🇵"],
    ["#️⃣", "#️⃣"],
    ["🏴󠁧󠁢󠁳󠁣󠁴󠁿", "🏴󠁧󠁢󠁳󠁣󠁴󠁿"],
    [":blob_wave:", ":blob_wave:"],
    [":fire-2:", ":fire-2:"],
    ["like", "+"],
    ["nice one", "+"],
    [":not a code:", "+"],
  ])("%j → %j", (raw, out) => {
    expect(normalizeReactionContent(raw as string | null | undefined)).toBe(out);
  });

  it("a joined sequence no keyboard makes is a like, not one huge emoji", () => {
    expect(normalizeReactionContent(Array(200).fill("\u{1F525}").join("\u{200D}"))).toBe("+");
  });

  it("a very long string is one scan, never a throw", () => {
    expect(normalizeReactionContent("a".repeat(100_000) + "🎧")).toBe("🎧");
  });
});

describe("custom emoji codes and keys", () => {
  it("recognizes :code: with letters, digits, _ and -", () => {
    expect(isCustomEmojiCode(":lurk_2-x:")).toBe(true);
    expect(isCustomEmojiCode("::")).toBe(false);
    expect(isCustomEmojiCode(":lu rk:")).toBe(false);
    expect(isCustomEmojiCode("lurk")).toBe(false);
    expect(shortcodeName(":lurk:")).toBe("lurk");
    expect(shortcodeName("🔥")).toBe("🔥");
  });

  it("keys a custom emoji by its image, a unicode one by itself", () => {
    expect(reactionKey(":pepe:", "https://a/p.png")).toBe(":pepe: https://a/p.png");
    expect(reactionKey(":pepe:")).toBe(":pepe:");
    expect(reactionKey("🔥", "https://a/p.png")).toBe("🔥");
  });
});

describe("reading a kind 7", () => {
  it("targets the last e tag", () => {
    expect(reactionTargetId(evt({ tags: [["e", "root"], ["p", "x"], ["e", "target"]] }))).toBe("target");
    expect(reactionTargetId(evt({ tags: [["p", "x"]] }))).toBeUndefined();
  });

  it("finds a custom emoji's image in its matching emoji tag only", () => {
    const tags = [
      ["emoji", "other", "https://a/other.png"],
      ["emoji", "lurk", "https://a/lurk.png"],
    ];
    expect(reactionEmojiUrl(evt({ content: ":lurk:", tags }))).toBe("https://a/lurk.png");
    expect(reactionEmojiUrl(evt({ content: ":missing:", tags }))).toBeUndefined();
    expect(reactionEmojiUrl(evt({ content: "🔥", tags }))).toBeUndefined();
    expect(reactionEmojiUrl(evt({ content: ":lurk:", tags: [["emoji", "lurk", ""]] }))).toBeUndefined();
  });
});

describe("buildReactionTags", () => {
  const note = evt({ id: "n1", pubkey: "author", kind: 1 });

  it("names the target, its author and its kind", () => {
    expect(buildReactionTags(note, "🔥")).toEqual([
      ["e", "n1"],
      ["p", "author"],
      ["k", "1"],
    ]);
  });

  it("addresses an addressable target with its d tag", () => {
    const track = evt({ id: "t1", pubkey: "artist", kind: 31683, tags: [["d", "tape-2"]] });
    expect(buildReactionTags(track, "+")).toEqual([
      ["e", "t1"],
      ["p", "artist"],
      ["a", "31683:artist:tape-2"],
      ["k", "31683"],
    ]);
  });

  it("carries a custom emoji's tag only with an image", () => {
    expect(buildReactionTags(note, ":lurk:", "https://a/lurk.png")).toContainEqual(["emoji", "lurk", "https://a/lurk.png"]);
    expect(buildReactionTags(note, ":lurk:").some((t) => t[0] === "emoji")).toBe(false);
    expect(buildReactionTags(note, "🔥", "https://a/lurk.png").some((t) => t[0] === "emoji")).toBe(false);
  });
});

describe("tallyReactions", () => {
  it("counts people per emoji: stacked repeats once, several emoji per person each", () => {
    const tally = tallyReactions([
      { reactor: "a", content: "🔥" },
      { reactor: "a", content: "🔥" },
      { reactor: "a", content: "🖤" },
      { reactor: "b", content: "🔥" },
    ]);
    expect(tally.map((t) => [t.content, t.count])).toEqual([
      ["🔥", 2],
      ["🖤", 1],
    ]);
  });

  it("leaves downvotes out and reads raw content the same way as one reaction", () => {
    const tally = tallyReactions([
      { reactor: "a", content: "-" },
      { reactor: "b", content: "" },
      { reactor: "c", content: "like" },
      { reactor: "d", content: "🔥🔥" },
    ]);
    expect(tally.map((t) => [t.content, t.count])).toEqual([
      [REACTION_LIKE, 2],
      ["🔥", 1],
    ]);
  });

  it("keeps two packs' :pepe: apart, and marks mine", () => {
    const tally = tallyReactions(
      [
        { reactor: "a", content: ":pepe:", emojiUrl: "https://one/p.png" },
        { reactor: "me", content: ":pepe:", emojiUrl: "https://two/p.png" },
      ],
      "me",
    );
    expect(tally).toEqual([
      { key: ":pepe: https://one/p.png", content: ":pepe:", emojiUrl: "https://one/p.png", count: 1, mine: false },
      { key: ":pepe: https://two/p.png", content: ":pepe:", emojiUrl: "https://two/p.png", count: 1, mine: true },
    ]);
  });

  it("drops an image sent with a unicode emoji", () => {
    expect(tallyReactions([{ reactor: "a", content: "🔥", emojiUrl: "https://a/x.png" }])).toEqual([
      { key: "🔥", content: "🔥", count: 1, mine: false },
    ]);
  });

  it("sorts by people, ties in first-seen order", () => {
    const tally = tallyReactions(
      [
        { reactor: "a", content: "😭" },
        { reactor: "a", content: "🎧" },
        { reactor: "b", content: "🔥" },
        { reactor: "c", content: "🔥" },
      ],
      null,
      { sort: "count" },
    );
    expect(tally.map((t) => t.content)).toEqual(["🔥", "😭", "🎧"]);
  });

  it("counts each person once across every emoji, downvoters not at all", () => {
    expect(
      reactionPeopleCount([
        { reactor: "a", content: "🔥" },
        { reactor: "a", content: "🖤" },
        { reactor: "b", content: "+" },
        { reactor: "c", content: REACTION_DOWNVOTE },
      ]),
    ).toBe(2);
  });
});

describe("phrases", () => {
  it("says which emoji, or 'liked'", () => {
    expect(reactionPhrase("🔥", "your note")).toBe("reacted 🔥 to your note");
    expect(reactionPhrase("+", "your note")).toBe("liked your note");
    expect(reactionPhrase(undefined, "your message")).toBe("liked your message");
    expect(reactionPhrase(":lurk:", "your note")).toBe("reacted :lurk: to your note");
    expect(reactionPhrase("🔥🔥", "your note")).toBe("reacted 🔥 to your note");
  });

  it("groups up to three distinct emoji, a like drawn as ♥, downvotes out", () => {
    expect(reactionsPhrase(["+", "+"], "your note")).toBe("liked your note");
    expect(reactionsPhrase(["-", "-"], "your note")).toBe("liked your note");
    expect(reactionsPhrase(["🔥", "+", "🔥", "😭", "-", "💀"], "your note")).toBe("reacted 🔥 ♥ 😭 to your note");
  });
});

describe("repostTargetId", () => {
  it("is the one e tag a repost has", () => {
    expect(repostTargetId(evt({ kind: 6, tags: [["e", "note", "wss://r"], ["p", "author"]] }))).toBe("note");
    expect(repostTargetId(evt({ kind: 6, tags: [["p", "author"]] }))).toBeUndefined();
  });

  it("is the reposted reply, not the root of its thread, when the reply's own e tags came along", () => {
    const tags = [["e", "root"], ["e", "parent"], ["p", "author"], ["e", "reply"], ["p", "me"]];
    expect(repostTargetId(evt({ kind: 6, tags }))).toBe("reply");
  });
});
