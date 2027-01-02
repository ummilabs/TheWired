import { describe, expect, it, vi } from "vitest";
import { addEmojiSet, emojiSlice } from "@/store/slices/emojiSlice";
import { aggregateReactions, selectMyReactionEventIds } from "@/store/slices/reactionsSlice";
import type { RootState } from "@/store";
import { BUILTIN_EMOJI, SOOT_PACK_ADDRESS, emojiSrc, emojiTag, reactionEmojiTag, reactionKey, textEmojiTags } from "../customEmoji";
import { reactionEmojiUrl } from "../emojiSetParser";
import { SOOT_PACK } from "../sootPack";

const LURK = BUILTIN_EMOJI.find((e) => e.shortcode === "soot_lurk")!;
const OTHER = "https://elsewhere.test/lurk.png";

describe("the built-in pack", () => {
  it("names every file by its own hash, so a server and the app hold the same one", async () => {
    const { readFileSync } = await vi.importActual<{ readFileSync(path: string): Uint8Array }>("node:fs");
    const { createHash } = await vi.importActual<{
      createHash(name: string): { update(data: Uint8Array): { digest(encoding: string): string } };
    }>("node:crypto");
    for (const { sha, src } of SOOT_PACK) {
      expect(createHash("sha256").update(readFileSync(`public${src}`)).digest("hex")).toBe(sha);
    }
  });

  it("is drawn from the app, and only when the address is one of its files", () => {
    expect(emojiSrc("soot_lurk", LURK.url)).toBe("/emoji/soot/lurk.png");
    expect(emojiSrc("soot_lurk", LURK.url.replace("api.thewired.app", "mirror.test"))).toBe("/emoji/soot/lurk.png");
    expect(emojiSrc("soot_lurk", OTHER)).toBe(OTHER);
    expect(emojiSrc("wave")).toBeUndefined();
  });

  it("is sent with the address of its pack; any other emoji without one", () => {
    expect(emojiTag(LURK)).toEqual(["emoji", "soot_lurk", LURK.url, SOOT_PACK_ADDRESS]);
    expect(emojiTag({ shortcode: "soot_lurk", url: OTHER })).toEqual(["emoji", "soot_lurk", OTHER]);
    expect(reactionEmojiTag(":soot_lurk:")).toEqual(emojiTag(LURK));
    expect(reactionEmojiTag("🔥")).toBeUndefined();
    expect(reactionEmojiTag(":wave:")).toBeUndefined();
  });
});

describe("reactions with a custom emoji", () => {
  const A = "https://a.test/fire.png";
  const B = "https://b.test/fire.png";
  const map = {
    "1": { reactor: "me", content: ":fire:", emojiUrl: A },
    "2": { reactor: "al", content: ":fire:", emojiUrl: B },
    "3": { reactor: "bo", content: ":fire:", emojiUrl: B },
    "4": { reactor: "al", content: ":soot_lurk:", emojiUrl: LURK.url },
    "5": { reactor: "me", content: ":soot_lurk:" },
  };

  it("keep two pictures with one name apart, and each pill has its own picture", () => {
    expect(aggregateReactions(map, "me")).toEqual([
      { content: ":fire:", emojiUrl: A, count: 1, mine: true },
      { content: ":fire:", emojiUrl: B, count: 2, mine: false },
      { content: ":soot_lurk:", emojiUrl: LURK.url, count: 2, mine: true },
    ]);
  });

  it("are taken back by picture, not by name", () => {
    const state = { reactions: { byTarget: { note: map } } } as unknown as RootState;
    expect(selectMyReactionEventIds(state, "note", "me", ":fire:", A)).toEqual(["1"]);
    expect(selectMyReactionEventIds(state, "note", "me", ":fire:", B)).toEqual([]);
    expect(reactionKey("🔥", undefined)).toBe("🔥");
  });

  it("bring their picture in the tag that has their name", () => {
    const tags = [["e", "x"], ["emoji", "other", B], ["emoji", "fire", A]];
    expect(reactionEmojiUrl({ content: ":fire:", tags })).toBe(A);
    expect(reactionEmojiUrl({ content: "🔥", tags })).toBeUndefined();
    expect(reactionEmojiUrl({ content: ":fire:", tags: [["emoji", "fire", "javascript:alert(1)"]] })).toBeUndefined();
  });
});

it("an older version of a pack never replaces the newer one", () => {
  const pack = (createdAt: number, title: string) =>
    addEmojiSet({ addressableId: "30030:p:d", pubkey: "p", dTag: "d", title, emojis: [], createdAt, eventId: title });
  let state = emojiSlice.reducer(undefined, pack(20, "new"));
  state = emojiSlice.reducer(state, pack(10, "old"));
  expect(state.emojiSets["30030:p:d"].title).toBe("new");
});

it("a text brings the picture of every name in it that is known, picked or typed out", () => {
  const space = [{ emojis: [{ shortcode: "tape", url: OTHER }, { shortcode: "door", url: OTHER }] }];
  const picked = new Map([["door", "https://elsewhere.test/picked.png"]]);
  expect(textEmojiTags(":tape: :door: :tape: :soot_lurk: :nobody: 10:30:45", picked, space)).toEqual([
    ["emoji", "tape", OTHER],
    ["emoji", "door", "https://elsewhere.test/picked.png"],
    ["emoji", "soot_lurk", LURK.url, SOOT_PACK_ADDRESS],
  ]);
  expect(textEmojiTags("no names here")).toEqual([]);
});
