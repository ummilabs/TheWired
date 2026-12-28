import { describe, it, expect } from "vitest";
import { eventsSlice, eventsSelectors, selectEventByAddress } from "../eventsSlice";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import type { NostrEvent } from "@/types/nostr";

const {
  addEvent,
  addEvents,
  removeEvent,
  removeManyEvents,
  indexChatMessage,
  indexSpaceFeed,
  indexNote,
  indexReel,
  indexLongForm,
  indexLiveStream,
  indexMusicTrack,
  indexMusicAlbum,
  indexReply,
  indexRepost,
  indexQuote,
  hideMessage,
  removeChatMessage,
  indexEditedMessage,
  trackDeletedNote,
  trackDeletedAddrs,
  trackPendingDeletions,
  restorePendingDeletions,
  clearSpaceFeed,
  indexNotes,
  indexReplies,
  indexReposts,
  indexRepostsByAuthor,
  indexQuotes,
  indexChatMessages,
  indexSpaceFeeds,
} = eventsSlice.actions;

function makeEvent(overrides: Partial<NostrEvent> = {}): NostrEvent {
  return {
    id: "evt-1",
    pubkey: "pk-1",
    created_at: 1000000,
    kind: 1,
    tags: [],
    content: "test",
    sig: "sig-1",
    ...overrides,
  };
}

describe("eventsSlice", () => {
  // ─── Entity adapter basics ─────────────────────

  it("adds an event via addEvent", () => {
    const store = createTestStore();
    const event = makeEvent();
    store.dispatch(addEvent(event));
    const stored = eventsSelectors.selectById(store.getState().events, "evt-1");
    expect(stored).toBeDefined();
    expect(stored!.content).toBe("test");
  });

  it("upserts on duplicate addEvent", () => {
    const store = createTestStore();
    store.dispatch(addEvent(makeEvent({ content: "v1" })));
    store.dispatch(addEvent(makeEvent({ content: "v2" })));
    const stored = eventsSelectors.selectById(store.getState().events, "evt-1");
    expect(stored!.content).toBe("v2");
  });

  it("adds multiple events via addEvents", () => {
    const store = createTestStore();
    store.dispatch(
      addEvents([makeEvent({ id: "e1" }), makeEvent({ id: "e2" })]),
    );
    expect(eventsSelectors.selectAll(store.getState().events)).toHaveLength(2);
  });

  it("removes an event", () => {
    const store = createTestStore();
    store.dispatch(addEvent(makeEvent()));
    store.dispatch(removeEvent("evt-1"));
    expect(
      eventsSelectors.selectById(store.getState().events, "evt-1"),
    ).toBeUndefined();
  });

  // ─── indexChatMessage ──────────────────────────

  it("indexes a chat message by groupId", () => {
    const store = createTestStore();
    store.dispatch(indexChatMessage({ groupId: "g1", eventId: "evt-1" }));
    expect(store.getState().events.chatMessages["g1"]).toEqual(["evt-1"]);
  });

  it("deduplicates chat message index", () => {
    const store = createTestStore();
    store.dispatch(indexChatMessage({ groupId: "g1", eventId: "evt-1" }));
    store.dispatch(indexChatMessage({ groupId: "g1", eventId: "evt-1" }));
    expect(store.getState().events.chatMessages["g1"]).toHaveLength(1);
  });

  // ─── indexSpaceFeed ────────────────────────────

  it("indexes space feed events", () => {
    const store = createTestStore();
    store.dispatch(
      indexSpaceFeed({ contextId: "space:notes", eventId: "evt-1" }),
    );
    expect(store.getState().events.spaceFeeds["space:notes"]).toEqual(["evt-1"]);
  });

  it("caps space feed at 2000 entries", () => {
    const store = createTestStore();
    store.dispatch(indexSpaceFeeds(Array.from({ length: 2000 }, (_, i) => ({ contextId: "space:notes", eventId: `evt-${i}` }))));
    store.dispatch(indexSpaceFeed({ contextId: "space:notes", eventId: "evt-2000" }));
    const feed = store.getState().events.spaceFeeds["space:notes"];
    expect(feed).toHaveLength(2000);
    expect(feed).toContain("evt-2000");
  });

  it("a feed over the cap loses its oldest posts, not those that arrived first", () => {
    const store = createTestStore();
    // The newest first, as "Load more" brings them, and one more from now.
    const posts = Array.from({ length: 2050 }, (_, i) => makeEvent({ id: `e${i}`, created_at: 1_000_000 - i }));
    const now = makeEvent({ id: "now", created_at: 1_000_001 });
    store.dispatch(addEvents([...posts, now]));
    store.dispatch(indexSpaceFeeds(posts.map((e) => ({ contextId: "f:notes", eventId: e.id }))));
    store.dispatch(indexNotes([...posts, now].map((e) => ({ pubkey: "pk-1", eventId: e.id }))));
    expect(store.getState().events.spaceFeeds["f:notes"]).toEqual(posts.slice(0, 2000).map((e) => e.id));
    expect(store.getState().events.notesByAuthor["pk-1"]).toEqual([...posts.slice(0, 1999), now].map((e) => e.id));

    store.dispatch(indexSpaceFeed({ contextId: "f:notes", eventId: "now" }));
    expect(store.getState().events.spaceFeeds["f:notes"]).toEqual([...posts.slice(0, 1999), now].map((e) => e.id));
  });

  it("also when many of them are from the same second", () => {
    const store = createTestStore();
    // Four posts a second, so the cap falls into the middle of one.
    const posts = Array.from({ length: 2002 }, (_, i) => makeEvent({ id: `e${i}`, created_at: 1_000_000 - Math.floor((i + 2) / 4) }));
    const live = Array.from({ length: 50 }, (_, i) => makeEvent({ id: `live${i}`, created_at: 1_000_001 + i }));
    store.dispatch(addEvents([...posts, ...live]));
    store.dispatch(indexSpaceFeeds(posts.map((e) => ({ contextId: "f:notes", eventId: e.id }))));
    for (const e of live) store.dispatch(indexSpaceFeed({ contextId: "f:notes", eventId: e.id }));
    const feed = store.getState().events.spaceFeeds["f:notes"];
    expect(feed).toHaveLength(2000);
    expect(feed.slice(0, 1940)).toEqual(posts.slice(0, 1940).map((e) => e.id));
    expect(feed.slice(-50)).toEqual(live.map((e) => e.id));
  });

  it("clears space feed", () => {
    const store = createTestStore();
    store.dispatch(
      indexSpaceFeed({ contextId: "space:notes", eventId: "evt-1" }),
    );
    store.dispatch(clearSpaceFeed("space:notes"));
    expect(store.getState().events.spaceFeeds["space:notes"]).toBeUndefined();
  });

  // ─── indexNote ─────────────────────────────────

  it("indexes notes by author pubkey", () => {
    const store = createTestStore();
    store.dispatch(indexNote({ pubkey: "pk-1", eventId: "evt-1" }));
    expect(store.getState().events.notesByAuthor["pk-1"]).toEqual(["evt-1"]);
  });

  // ─── indexReply / indexRepost / indexQuote ───

  it("indexes replies by parent event", () => {
    const store = createTestStore();
    store.dispatch(
      indexReply({ parentEventId: "parent-1", eventId: "reply-1" }),
    );
    expect(store.getState().events.replies["parent-1"]).toEqual(["reply-1"]);
  });

  it("indexes reposts by target event", () => {
    const store = createTestStore();
    store.dispatch(
      indexRepost({ targetEventId: "target-1", eventId: "repost-1" }),
    );
    expect(store.getState().events.reposts["target-1"]).toEqual(["repost-1"]);
  });

  it("indexes quotes by target event", () => {
    const store = createTestStore();
    store.dispatch(
      indexQuote({ targetEventId: "target-1", eventId: "quote-1" }),
    );
    expect(store.getState().events.quotes["target-1"]).toEqual(["quote-1"]);
  });

  // ─── Deletion tracking ────────────────────────

  it("hides a message (local deletion)", () => {
    const store = createTestStore();
    store.dispatch(hideMessage("evt-1"));
    expect(store.getState().events.deletedMessageIds["evt-1"]).toBe(true);
  });

  it("tracks deleted note IDs (kind:5)", () => {
    const store = createTestStore();
    store.dispatch(trackDeletedNote("evt-1"));
    expect(store.getState().events.deletedNoteIds["evt-1"]).toBe(true);
  });

  it("tracks deleted addressable IDs with max timestamp", () => {
    const store = createTestStore();
    store.dispatch(trackDeletedAddrs({ "30023:pk:slug": 100 }));
    expect(store.getState().events.deletedAddrIds["30023:pk:slug"]).toBe(100);
    // Higher timestamp overwrites
    store.dispatch(trackDeletedAddrs({ "30023:pk:slug": 200, "30023:pk:other": 5 }));
    expect(store.getState().events.deletedAddrIds["30023:pk:slug"]).toBe(200);
    // Lower timestamp does not overwrite
    store.dispatch(trackDeletedAddrs({ "30023:pk:slug": 50 }));
    expect(store.getState().events.deletedAddrIds).toEqual({ "30023:pk:slug": 200, "30023:pk:other": 5 });
  });

  it("restores saved deletions next to one that has already arrived, and drops the first ones over the cap", () => {
    const store = createTestStore();
    store.dispatch(trackPendingDeletions({ eventIds: ["both", "live-only"], deleter: "live" }));
    const saved = Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`e${i}`, ["pk"]]));
    store.dispatch(restorePendingDeletions({ ...saved, both: ["pk", "live"] }));
    const pending = store.getState().events.pendingDeletions;
    expect(Object.keys(pending)).toHaveLength(4000);
    expect(pending.both).toEqual(["pk", "live"]);
    expect(pending["live-only"]).toEqual(["live"]);
    expect(pending.e1).toBeUndefined();
    expect(pending.e2).toEqual(["pk"]);
  });

  it("remembers who asked for each pending deletion, once each, and drops the first ones over the cap", () => {
    const store = createTestStore();
    const all = Array.from({ length: 4000 }, (_, i) => `e${i}`);
    store.dispatch(trackPendingDeletions({ eventIds: all, deleter: "one" }));
    store.dispatch(trackPendingDeletions({ eventIds: ["e0", "e5"], deleter: "two" }));
    store.dispatch(trackPendingDeletions({ eventIds: ["e5", "new", "newer"], deleter: "two" }));
    const pending = store.getState().events.pendingDeletions;
    expect(Object.keys(pending)).toEqual([...all.slice(2), "new", "newer"]);
    expect(pending).toMatchObject({ e5: ["one", "two"], new: ["two"], e2: ["one"] });
  });

  // ─── removeChatMessage ─────────────────────────

  it("removes a chat message from index", () => {
    const store = createTestStore();
    store.dispatch(indexChatMessage({ groupId: "g1", eventId: "evt-1" }));
    store.dispatch(indexChatMessage({ groupId: "g1", eventId: "evt-2" }));
    store.dispatch(removeChatMessage({ contextId: "g1", eventId: "evt-1" }));
    expect(store.getState().events.chatMessages["g1"]).toEqual(["evt-2"]);
  });

  // ─── indexEditedMessage ────────────────────────

  it("maps original event to edit event", () => {
    const store = createTestStore();
    store.dispatch(
      indexEditedMessage({ originalId: "orig-1", editEventId: "edit-1" }),
    );
    expect(store.getState().events.editedMessages["orig-1"]).toBe("edit-1");
  });

  it("overwrites edit mapping with newer edit", () => {
    const store = createTestStore();
    store.dispatch(
      indexEditedMessage({ originalId: "orig-1", editEventId: "edit-1" }),
    );
    store.dispatch(
      indexEditedMessage({ originalId: "orig-1", editEventId: "edit-2" }),
    );
    expect(store.getState().events.editedMessages["orig-1"]).toBe("edit-2");
  });
});

describe("eventsSlice — batched index reducers", () => {
  it("indexNotes applies many entries in one dispatch", () => {
    const store = createTestStore();
    store.dispatch(
      indexNotes([
        { pubkey: "pk-1", eventId: "e1" },
        { pubkey: "pk-1", eventId: "e2" },
        { pubkey: "pk-2", eventId: "e3" },
      ]),
    );
    expect(store.getState().events.notesByAuthor["pk-1"]).toEqual(["e1", "e2"]);
    expect(store.getState().events.notesByAuthor["pk-2"]).toEqual(["e3"]);
  });

  it("batched index matches repeated single dispatches", () => {
    const single = createTestStore();
    single.dispatch(indexReply({ parentEventId: "t", eventId: "r1" }));
    single.dispatch(indexReply({ parentEventId: "t", eventId: "r2" }));

    const batched = createTestStore();
    batched.dispatch(
      indexReplies([
        { parentEventId: "t", eventId: "r1" },
        { parentEventId: "t", eventId: "r2" },
      ]),
    );

    expect(batched.getState().events.replies).toEqual(
      single.getState().events.replies,
    );
  });

  it("deduplicates within a single batch (same id twice)", () => {
    const store = createTestStore();
    store.dispatch(
      indexReplies([
        { parentEventId: "p", eventId: "dup" },
        { parentEventId: "p", eventId: "dup" },
        { parentEventId: "p", eventId: "other" },
      ]),
    );
    expect(store.getState().events.replies["p"]).toEqual(["dup", "other"]);
  });

  it("batches reposts / repostsByAuthor / quotes", () => {
    const store = createTestStore();
    store.dispatch(indexReposts([{ targetEventId: "t", eventId: "rp" }]));
    store.dispatch(indexRepostsByAuthor([{ pubkey: "pk", eventId: "rp" }]));
    store.dispatch(indexQuotes([{ targetEventId: "t", eventId: "q" }]));
    expect(store.getState().events.reposts["t"]).toEqual(["rp"]);
    expect(store.getState().events.repostsByAuthor["pk"]).toEqual(["rp"]);
    expect(store.getState().events.quotes["t"]).toEqual(["q"]);
  });

  it("indexChatMessages batches multiple groups in one dispatch", () => {
    const store = createTestStore();
    store.dispatch(
      indexChatMessages([
        { groupId: "g1", eventId: "m1" },
        { groupId: "g2", eventId: "m2" },
        { groupId: "g1", eventId: "m3" },
      ]),
    );
    expect(store.getState().events.chatMessages["g1"]).toEqual(["m1", "m3"]);
    expect(store.getState().events.chatMessages["g2"]).toEqual(["m2"]);
  });

  it("indexSpaceFeeds enforces the 2000-cap within a single batch", () => {
    const store = createTestStore();
    const items = Array.from({ length: 2001 }, (_, i) => ({
      contextId: "space:notes",
      eventId: `e${i}`,
    }));
    store.dispatch(indexSpaceFeeds(items));
    const feed = store.getState().events.spaceFeeds["space:notes"];
    expect(feed).toHaveLength(2000);
    // Oldest trimmed, newest kept
    expect(feed[feed.length - 1]).toBe("e2000");
    expect(feed).not.toContain("e0");
  });
});

describe("eventsSlice — engagement index cap (300)", () => {
  it("caps replies per parent at 300 (newest kept, oldest trimmed)", () => {
    const store = createTestStore();
    for (let i = 0; i < 350; i++) {
      store.dispatch(indexReply({ parentEventId: "hot", eventId: `r${i}` }));
    }
    const replies = store.getState().events.replies["hot"];
    expect(replies).toHaveLength(300);
    expect(replies[replies.length - 1]).toBe("r349");
    expect(replies).not.toContain("r0");
  });

  it("caps reposts and quotes per target at 300", () => {
    const store = createTestStore();
    for (let i = 0; i < 350; i++) {
      store.dispatch(indexRepost({ targetEventId: "hot", eventId: `rp${i}` }));
      store.dispatch(indexQuote({ targetEventId: "hot", eventId: `q${i}` }));
    }
    expect(store.getState().events.reposts["hot"]).toHaveLength(300);
    expect(store.getState().events.quotes["hot"]).toHaveLength(300);
  });

  it("enforces the 300-cap within a single batched dispatch", () => {
    const store = createTestStore();
    const items = Array.from({ length: 350 }, (_, i) => ({
      parentEventId: "hot",
      eventId: `r${i}`,
    }));
    store.dispatch(indexReplies(items));
    const replies = store.getState().events.replies["hot"];
    expect(replies).toHaveLength(300);
    expect(replies[replies.length - 1]).toBe("r349");
    expect(replies).not.toContain("r0");
  });
});

// B1 — bound the previously-uncapped recoverable indices, but NEVER chat.
describe("eventsSlice — recoverable index caps (B1)", () => {
  it("caps notesByAuthor at 2000 (newest kept, oldest trimmed)", () => {
    const store = createTestStore();
    store.dispatch(indexNotes(Array.from({ length: 2050 }, (_, i) => ({ pubkey: "author", eventId: `n${i}` }))));
    store.dispatch(indexNote({ pubkey: "author", eventId: "n2050" }));
    const notes = store.getState().events.notesByAuthor["author"];
    // PRE-fix: notesByAuthor was uncapped (unbounded growth).
    expect(notes).toHaveLength(2000);
    expect(notes[notes.length - 1]).toBe("n2050");
    expect(notes).not.toContain("n0");
  });

  it("caps reels/longform/liveStreams/music at 500 each", () => {
    const store = createTestStore();
    for (let i = 0; i < 600; i++) {
      store.dispatch(indexReel({ contextId: "global", eventId: `re${i}` }));
      store.dispatch(indexLongForm({ contextId: "global", eventId: `lf${i}` }));
      store.dispatch(indexLiveStream({ contextId: "global", eventId: `ls${i}` }));
      store.dispatch(indexMusicTrack({ contextId: "global", eventId: `mt${i}` }));
      store.dispatch(indexMusicAlbum({ contextId: "global", eventId: `ma${i}` }));
    }
    const s = store.getState().events;
    expect(s.reels["global"]).toHaveLength(500);
    expect(s.longform["global"]).toHaveLength(500);
    expect(s.liveStreams["global"]).toHaveLength(500);
    expect(s.musicTracks["global"]).toHaveLength(500);
    expect(s.musicAlbums["global"]).toHaveLength(500);
    expect(s.reels["global"]).not.toContain("re0");
  });

  it("does NOT cap chatMessages — chat has no recovery path, so it must never truncate", () => {
    const store = createTestStore();
    for (let i = 0; i < 2000; i++) {
      store.dispatch(indexChatMessage({ groupId: "room", eventId: `c${i}` }));
    }
    const chat = store.getState().events.chatMessages["room"];
    // The whole point of the decision: chat scrollback is never dropped in-session.
    expect(chat).toHaveLength(2000);
    expect(chat[0]).toBe("c0");
    expect(chat).toContain("c1999");
  });
});

// B2 — global entity mark-and-sweep removal primitive.
describe("eventsSlice — removeManyEvents (B2)", () => {
  it("bulk-removes entities by id and leaves others intact", () => {
    const store = createTestStore();
    store.dispatch(addEvents([
      makeEvent({ id: "a", created_at: 1 }),
      makeEvent({ id: "b", created_at: 2 }),
      makeEvent({ id: "c", created_at: 3 }),
    ]));
    store.dispatch(removeManyEvents(["a", "c"]));
    expect(eventsSelectors.selectById(store.getState().events, "a")).toBeUndefined();
    expect(eventsSelectors.selectById(store.getState().events, "c")).toBeUndefined();
    expect(eventsSelectors.selectById(store.getState().events, "b")).toBeDefined();
  });
});

describe("eventsSlice — an event delivered again", () => {
  it("keeps the stored object, so views of it do not re-render", () => {
    const store = createTestStore();
    const event = makeEvent({ id: "a" });
    store.dispatch(addEvent(event));
    const before = store.getState().events.entities;
    store.dispatch(addEvent(event));
    store.dispatch(addEvents([event]));
    expect(store.getState().events.entities).toBe(before);
  });
});

describe("eventsSlice — address index", () => {
  const AUTHOR = "a".repeat(64);
  const ADDRESS = `30023:${AUTHOR}:slug`;
  const version = (id: string, created_at: number, over: Partial<NostrEvent> = {}) =>
    makeEvent({ id, created_at, kind: 30023, pubkey: AUTHOR, tags: [["d", "slug"]], ...over });
  const at = (store: ReturnType<typeof createTestStore>, address = ADDRESS) =>
    selectEventByAddress(store.getState().events, address)?.id;

  it("answers with the newest version, whatever order they arrive in", () => {
    const store = createTestStore();
    store.dispatch(addEvent(version("v2", 20)));
    expect(at(store)).toBe("v2");
    store.dispatch(addEvents([version("v1", 10), version("v3", 30), version("v0", 5)]));
    expect(at(store)).toBe("v3");
    store.dispatch(addEvent(version("v3", 30))); // delivered again
    expect(at(store)).toBe("v3");
  });

  it("breaks a tie by the lower id (NIP-01)", () => {
    const store = createTestStore();
    store.dispatch(addEvents([version("b", 10), version("a", 10), version("c", 10)]));
    expect(at(store)).toBe("a");
  });

  it("keeps kinds, authors and d-tags apart, and ignores regular kinds", () => {
    const store = createTestStore();
    const other = "b".repeat(64);
    store.dispatch(addEvents([
      version("mine", 10),
      version("forged", 99, { pubkey: other }),
      version("elsewhere", 99, { tags: [["d", "slug:2"]] }),
      version("other-kind", 99, { kind: 30024 }),
      version("a-note", 99, { kind: 1 }),
      version("profile", 10, { kind: 0, tags: [] }),
    ]));
    expect(at(store)).toBe("mine");
    expect(at(store, `30023:${other}:slug`)).toBe("forged");
    expect(at(store, `30023:${AUTHOR}:slug:2`)).toBe("elsewhere");
    expect(at(store, `0:${AUTHOR}:`)).toBe("profile");
    expect(at(store, `1:${AUTHOR}:slug`)).toBeUndefined();
    expect(at(store, `30023:${AUTHOR}:missing`)).toBeUndefined();
  });

  it("falls back to the newest version left when the newest is removed", () => {
    const store = createTestStore();
    store.dispatch(addEvents([version("v1", 10), version("v3", 30), version("v2", 20)]));
    store.dispatch(removeEvent("v1")); // an old one: nothing changes
    expect(at(store)).toBe("v3");
    store.dispatch(removeEvent("v3"));
    expect(at(store)).toBe("v2");
    store.dispatch(removeEvent("v2"));
    expect(at(store)).toBeUndefined();
    expect(store.getState().events.addrIndex).toEqual({});
  });

  it("stays right through a bulk removal", () => {
    const store = createTestStore();
    const second = (id: string, created_at: number) => version(id, created_at, { tags: [["d", "two"]] });
    store.dispatch(addEvents([version("v1", 10), version("v2", 20), version("v3", 30), second("w1", 10), second("w2", 20)]));
    store.dispatch(removeManyEvents(["v3", "v2", "w2", "w1", "never-loaded"]));
    expect(store.getState().events.addrIndex).toEqual({ [ADDRESS]: "v1" });
  });
});
