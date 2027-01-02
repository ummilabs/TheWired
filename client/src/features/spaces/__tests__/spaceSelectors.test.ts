import { describe, it, expect } from "vitest";
import type { RootState } from "@/store";
import type { NostrEvent } from "@/types/nostr";
import type { Space } from "@/types/space";
import type { MuteEntry } from "@/store/slices/identitySlice";
import {
  selectSpaceArticles,
  selectSpaceMediaEvents,
  selectSpaceNotes,
  selectSpaceRootNoteIds,
  selectSpaceRootNotes,
} from "../spaceSelectors";

function note(id: string, created_at: number, tags: string[][] = [], pubkey = "pk"): NostrEvent {
  return { id, pubkey, created_at, kind: 1, tags, content: "", sig: "sig" };
}

/** `list` and the mutes are the same objects from call to call, as in the store. */
const members = [
  { id: "space1", mode: "read-write", memberPubkeys: ["pk", "me", "troll"], feedPubkeys: [] },
] as unknown as Space[];
const NO_MUTES: MuteEntry[] = [];

function makeState(
  entities: Record<string, NostrEvent>,
  spaceFeeds: Record<string, string[]>,
  muteList: MuteEntry[] = NO_MUTES,
  loadedTo?: number,
  {
    activeSpaceId = "space1",
    list = members,
    longform = {},
  }: { activeSpaceId?: string; list?: Space[]; longform?: Record<string, string[]> } = {},
): RootState {
  return {
    identity: { pubkey: "me", muteList },
    spaces: { activeSpaceId, list },
    feedPrefs: { source: "following" },
    events: { spaceFeeds, entities, longform },
    feed: { meta: Object.fromEntries(["notes", "media", "articles"].map((t) => [`space1:${t}`, { loadedTo }])) },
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

describe("spaceSelectors — whose posts a feed shows", () => {
  const theirs = note("theirs", 2, [], "gone");
  const others = note("others", 1, [], "pk");
  const entities = { theirs, others };
  const feeds = {
    "space1:notes": ["theirs", "others"],
    "space1:media": ["theirs", "others"],
    "space1:articles": ["theirs", "others"],
  };
  const space = (over: Partial<Space>) =>
    [{ id: "space1", mode: "read-write", memberPubkeys: [], feedPubkeys: [], ...over }] as unknown as Space[];
  const shown = (list: Space[], longform: Record<string, string[]> = {}) => {
    const state = makeState(entities, feeds, NO_MUTES, undefined, { list, longform });
    return [selectSpaceNotes, selectSpaceMediaEvents, selectSpaceArticles].map((select) => select(state).map((e) => e.id));
  };

  it("takes someone who is no longer a member out of an open feed, and back in when they return", () => {
    const both = [["theirs", "others"], ["theirs", "others"], ["theirs", "others"]];
    expect(shown(space({ memberPubkeys: ["pk", "gone"] }))).toEqual(both);
    expect(shown(space({ memberPubkeys: ["pk"] }))).toEqual([["others"], ["others"], ["others"]]);
    expect(shown(space({ memberPubkeys: ["pk", "gone"] }))).toEqual(both);
  });

  it("goes by the chosen sources in a read-only space, not by who is a member", () => {
    const list = space({ mode: "read", memberPubkeys: ["pk", "gone"], feedPubkeys: ["pk"] });
    expect(shown(list)).toEqual([["others"], ["others"], ["others"]]);
  });

  it("keeps an article that was posted in the space itself, whoever left", () => {
    const [, , articles] = shown(space({ memberPubkeys: ["pk"] }), { space1: ["theirs"] });
    expect(articles).toEqual(["theirs", "others"]);
  });

  it("leaves the friends feed alone: it is no space", () => {
    const state = makeState(entities, { "__friends_feed__:notes": ["theirs", "others"] }, NO_MUTES, undefined, {
      activeSpaceId: "__friends_feed__",
    });
    expect(selectSpaceNotes(state).map((e) => e.id)).toEqual(["theirs", "others"]);
  });
});

describe("spaceSelectors: a feed ends where it is loaded, while there is more", () => {
  const entities = { a: note("a", 5), b: note("b", 3), c: note("c", 1) };
  const ids = Object.keys(entities);
  const feeds = { "space1:notes": ids, "space1:media": ids, "space1:articles": ids };

  it("holds back older posts that the store already has, until the reader gets there", () => {
    for (const select of [selectSpaceNotes, selectSpaceRootNotes, selectSpaceMediaEvents, selectSpaceArticles]) {
      const seen = (loadedTo?: number) => select(makeState(entities, feeds, NO_MUTES, loadedTo)).map((e) => e.id);
      expect(seen(4)).toEqual(["a"]);
      expect(seen(3)).toEqual(["a", "b"]); // the second itself is loaded
      expect(seen(0)).toEqual(["a", "b", "c"]);
      expect(seen()).toEqual(["a", "b", "c"]);
    }
  });

  it("lists an article by when it was first published, and never above what is loaded", () => {
    const edited = note("edited", 9, [["published_at", "2"]]);
    // Dated ahead of its own event: a later page would bring it in further up.
    const ahead = note("ahead", 1, [["published_at", "8"]]);
    const all = { ...entities, edited, ahead };
    const seen = (loadedTo: number) =>
      selectSpaceArticles(makeState(all, { "space1:articles": Object.keys(all) }, NO_MUTES, loadedTo)).map((e) => e.id);
    expect(seen(0)).toEqual(["a", "b", "edited", "c", "ahead"]);
    expect(seen(3)).toEqual(["a", "b"]);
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
