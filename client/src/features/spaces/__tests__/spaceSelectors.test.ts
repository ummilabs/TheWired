import { describe, it, expect } from "vitest";
import type { RootState } from "@/store";
import type { NostrEvent } from "@/types/nostr";
import type { Space } from "@/types/space";
import { selectSpaceArticles, selectSpaceMediaEvents, selectSpaceNotes, selectSpaceRootNotes } from "../spaceSelectors";

function note(id: string, created_at: number, tags: string[][] = [], pubkey = "pk"): NostrEvent {
  return { id, pubkey, created_at, kind: 1, tags, content: "", sig: "sig" };
}

/** `list` holds the same spaces from call to call, as the store does. */
const members = [{ id: "space1", mode: "read-write", memberPubkeys: ["pk"], feedPubkeys: [] }] as unknown as Space[];

function makeState(
  entities: Record<string, NostrEvent>,
  spaceFeeds: Record<string, string[]>,
  activeSpaceId: string | null = "space1",
  { list = members, longform = {} }: { list?: Space[]; longform?: Record<string, string[]> } = {},
): RootState {
  return {
    spaces: { activeSpaceId, list },
    events: { spaceFeeds, entities, longform },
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
    const state = makeState(entities, feeds, "space1", { list, longform });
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
    expect(articles).toEqual(["others", "theirs"]);
  });

  it("leaves the friends feed alone: it is no space", () => {
    const state = makeState(entities, { "__friends_feed__:notes": ["theirs", "others"] }, "__friends_feed__");
    expect(selectSpaceNotes(state).map((e) => e.id)).toEqual(["theirs", "others"]);
  });
});
