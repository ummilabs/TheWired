import { describe, it, expect } from "vitest";
import type { RootState } from "@/store";
import type { NostrEvent } from "@/types/nostr";
import type { MuteEntry } from "@/store/slices/identitySlice";
import {
  selectSpaceArticles,
  selectSpaceMediaEvents,
  selectSpaceNotes,
  selectSpaceRootNoteIds,
  selectSpaceRootNotes,
} from "../spaceSelectors";

function note(id: string, created_at: number, tags: string[][] = []): NostrEvent {
  return { id, pubkey: "pk", created_at, kind: 1, tags, content: "", sig: "sig" };
}

const NO_MUTES: MuteEntry[] = [];

function makeState(
  entities: Record<string, NostrEvent>,
  spaceFeeds: Record<string, string[]>,
  muteList: MuteEntry[] = NO_MUTES,
): RootState {
  return {
    identity: { pubkey: "me", muteList },
    spaces: { activeSpaceId: "space1" },
    events: { spaceFeeds, entities, longform: {} },
  } as unknown as RootState;
}

describe("spaceSelectors — stable references", () => {
  it("keeps the same array reference when an unrelated event is added", () => {
    const a = note("a", 2);
    const b = note("b", 1);
    const feeds = { "space1:notes": ["a", "b"] };

    const r1 = selectSpaceNotes(makeState({ a, b }, feeds));
    expect(r1.map((n) => n.id)).toEqual(["a", "b"]); // sorted desc

    // A new event lands in the entity map but NOT in this feed.
    const r2 = selectSpaceNotes(makeState({ a, b, x: note("x", 99) }, feeds));
    expect(r2).toBe(r1); // same reference → the feed does not re-render
  });

  it("returns a new reference when the feed actually gains a note", () => {
    const a = note("a", 2);
    const b = note("b", 1);
    const c = note("c", 3);

    const r1 = selectSpaceNotes(makeState({ a, b }, { "space1:notes": ["a", "b"] }));
    const r2 = selectSpaceNotes(
      makeState({ a, b, c }, { "space1:notes": ["a", "b", "c"] }),
    );
    expect(r2).not.toBe(r1);
    expect(r2.map((n) => n.id)).toEqual(["c", "a", "b"]); // sorted desc
  });

  it("selectSpaceRootNotes excludes replies", () => {
    const root = note("root", 2);
    const reply = note("reply", 1, [["e", "root", "", "reply"]]);
    const r = selectSpaceRootNotes(
      makeState({ root, reply }, { "space1:notes": ["root", "reply"] }),
    );
    expect(r.map((n) => n.id)).toEqual(["root"]);
  });
});

describe("spaceSelectors: muted posts are in no feed", () => {
  const post = (id: string, over: Partial<NostrEvent>): NostrEvent => ({ ...note(id, 1), ...over });
  const mutes: MuteEntry[] = [
    { type: "pubkey", value: "troll" },
    { type: "word", value: "spoiler" },
    { type: "tag", value: "ads" },
  ];
  const posts = {
    fine: post("fine", { created_at: 9 }),
    troll: post("troll", { pubkey: "troll" }),
    word: post("word", { content: "A SPOILER ahead" }),
    tag: post("tag", { tags: [["t", "Ads"]] }),
    mine: post("mine", { pubkey: "me", content: "my spoiler #ads" }),
  };
  const ids = Object.keys(posts);
  const feeds = { "space1:notes": ids, "space1:media": ids, "space1:articles": ids };

  it("leaves them out of notes, media and articles, and keeps the person's own", () => {
    const state = makeState(posts, feeds, mutes);
    for (const select of [selectSpaceNotes, selectSpaceRootNotes, selectSpaceMediaEvents, selectSpaceArticles]) {
      expect(select(state).map((e) => e.id).sort()).toEqual(["fine", "mine"]);
    }
    expect([...selectSpaceRootNoteIds(state)].sort()).toEqual(["fine", "mine"]);
  });

  it("shows them again after an unmute", () => {
    expect(selectSpaceNotes(makeState(posts, feeds, mutes))).toHaveLength(2);
    expect(selectSpaceNotes(makeState(posts, feeds))).toHaveLength(5);
  });

  it("a mute that hides nothing here does not make a new list", () => {
    const calm = { "space1:notes": ["fine"] };
    const before = selectSpaceNotes(makeState(posts, calm, mutes));
    const after = selectSpaceNotes(makeState(posts, calm, [...mutes, { type: "word", value: "else" }]));
    expect(after).toBe(before);
  });
});
