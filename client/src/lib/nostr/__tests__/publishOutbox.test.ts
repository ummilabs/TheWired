import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { NostrEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({
  putOutbox: vi.fn().mockResolvedValue(undefined),
  deleteOutbox: vi.fn().mockResolvedValue(undefined),
  getAllOutbox: vi.fn(),
  publish: vi.fn(),
  tell: vi.fn(),
  eventsState: {
    addrIndex: {} as Record<string, string>,
    entities: {} as Record<string, NostrEvent>,
    deletedAddrIds: {} as Record<string, number>,
  },
  musicState: { tracks: {} as Record<string, { createdAt: number }>, albums: {}, playlists: {} },
}));
vi.mock("@/lib/db/outboxStore", () => ({
  putOutbox: h.putOutbox,
  deleteOutbox: h.deleteOutbox,
  getAllOutbox: h.getAllOutbox,
}));
vi.mock("@/lib/nostr/relayManager", () => ({ relayManager: { publish: h.publish } }));
vi.mock("@/features/music/unpublishedRelease", () => ({ tellUnpublished: h.tell }));
vi.mock("@/store", () => ({ store: { getState: () => ({ events: h.eventsState, music: h.musicState }) } }));

const { putOutbox, deleteOutbox, getAllOutbox, publish, tell } = h;
let outboxRows: Array<{ id: string; event: NostrEvent; targetRelays?: string[]; queuedAt: number }> = [];

import { publishOutbox } from "../publishOutbox";
import { noteRefusal } from "../publishRefusals";

function ev(over: Partial<NostrEvent> = {}): NostrEvent {
  return { id: "id1", pubkey: "pk", created_at: 1000, kind: 1, tags: [], content: "", sig: "s", ...over };
}

beforeEach(() => {
  putOutbox.mockClear();
  deleteOutbox.mockClear();
  publish.mockClear();
  tell.mockClear();
  getAllOutbox.mockClear().mockImplementation(async () => outboxRows);
  outboxRows = [];
  h.eventsState = { addrIndex: {}, entities: {}, deletedAddrIds: {} };
  h.musicState.tracks = {};
});

describe("publishOutbox", () => {
  it("record() queues the event; the first SUCCESS OK deletes the row", () => {
    const e = ev({ id: "abc" });
    publishOutbox.record(e);
    expect(putOutbox).toHaveBeenCalledWith(e, undefined, expect.any(Number));

    publishOutbox.handleOK("abc", false); // a rejection must NOT clear the row
    expect(deleteOutbox).not.toHaveBeenCalled();

    publishOutbox.handleOK("abc", true); // first success clears it
    expect(deleteOutbox).toHaveBeenCalledWith("abc");
  });

  it("handleOK ignores ids it isn't tracking", () => {
    publishOutbox.handleOK("never-recorded", true);
    expect(deleteOutbox).not.toHaveBeenCalled();
  });

  it("replay re-publishes a fresh, non-replaceable row", async () => {
    outboxRows = [{ id: "x", event: ev({ id: "x" }), queuedAt: 1_000_000 }];
    await publishOutbox.replay(1_000_000 + 1000);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("replay drops rows older than 24h instead of re-publishing", async () => {
    outboxRows = [{ id: "old", event: ev({ id: "old" }), queuedAt: 0 }];
    await publishOutbox.replay(25 * 60 * 60 * 1000);
    expect(publish).not.toHaveBeenCalled();
    expect(deleteOutbox).toHaveBeenCalledWith("old");
  });

  // The wrap of a disappearing message, waiting for a relay that was away.
  it.each([
    ["drops", "2000", 2_000_000],
    ["still sends", "2000", 1_999_000],
    ["still sends", "soon", 2_000_000],
  ])("replay %s an event that expires at %s when it is %d ms", async (what, expiration, now) => {
    outboxRows = [{ id: "x", event: ev({ id: "x", kind: 1059, tags: [["expiration", expiration]] }), queuedAt: now - 1000 }];
    await publishOutbox.replay(now);
    expect(publish).toHaveBeenCalledTimes(what === "drops" ? 0 : 1);
    expect(deleteOutbox).toHaveBeenCalledTimes(what === "drops" ? 1 : 0);
  });

  it("replay SKIPS a stale replaceable when the store holds a newer version", async () => {
    const stale = ev({ id: "p-old", kind: 0, pubkey: "ME", created_at: 100 });
    const newer = ev({ id: "p-new", kind: 0, pubkey: "ME", created_at: 200 });
    h.eventsState = { addrIndex: { "0:ME:": "p-new" }, entities: { "p-new": newer }, deletedAddrIds: {} };
    outboxRows = [{ id: "p-old", event: stale, queuedAt: 1_000_000 }];

    await publishOutbox.replay(1_000_000 + 1000);

    expect(publish).not.toHaveBeenCalled(); // would clobber the newer kind:0
    expect(deleteOutbox).toHaveBeenCalledWith("p-old");
  });

  it("replay re-publishes a replaceable that is still the newest", async () => {
    const e = ev({ id: "p1", kind: 0, pubkey: "ME", created_at: 500 });
    outboxRows = [{ id: "p1", event: e, queuedAt: 1_000_000 }];
    await publishOutbox.replay(1_000_000 + 1000);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["drops a release that is private by now", () => void (h.musicState.tracks = { "31683:ME:x": { createdAt: 101 } }), true],
    ["drops a release that was deleted", () => void (h.eventsState.deletedAddrIds = { "31683:ME:x": 100 }), true],
    ["sends a release that was published again after a deletion", () => {
      h.musicState.tracks = { "31683:ME:x": { createdAt: 100 } };
      h.eventsState.deletedAddrIds = { "31683:ME:x": 99 };
    }, false],
  ])("replay after a launch %s", async (_, since, dropped) => {
    since();
    outboxRows = [{ id: "r", event: ev({ id: "r", kind: 31683, pubkey: "ME", created_at: 100, tags: [["d", "x"]] }), queuedAt: 1_000_000 }];
    await publishOutbox.replay(1_000_000 + 1000);
    expect(publish).toHaveBeenCalledTimes(dropped ? 0 : 1);
    expect(deleteOutbox.mock.calls).toEqual(dropped ? [["r"]] : []);
  });

  it("the ack handler for a row's kind runs once it clears, recorded or replayed; other kinds do not", async () => {
    const acked = vi.fn();
    publishOutbox.setAckHandler(1059, acked);

    publishOutbox.record(ev({ id: "w-live", kind: 1059 }), ["wss://app"]);
    publishOutbox.handleOK("w-live", true, "wss://elsewhere"); // not a target: row stays
    expect(acked).not.toHaveBeenCalled();
    publishOutbox.handleOK("w-live", true, "wss://app");
    expect(acked).toHaveBeenCalledWith("w-live");

    // Restored from IndexedDB on a later launch: nothing of the original session survives.
    outboxRows = [{ id: "w-old", event: ev({ id: "w-old", kind: 1059 }), targetRelays: ["wss://app"], queuedAt: 1_000_000 }];
    await publishOutbox.replay(1_000_000 + 1000);
    publishOutbox.handleOK("w-old", true, "wss://app");
    expect(acked).toHaveBeenLastCalledWith("w-old");

    publishOutbox.record(ev({ id: "note", kind: 1 }));
    publishOutbox.handleOK("note", true, "wss://app");
    expect(acked).toHaveBeenCalledTimes(2);

    publishOutbox.handleOK("w-old", true, "wss://app"); // already cleared: no second ack
    expect(acked).toHaveBeenCalledTimes(2);
  });

  it("guards against overlapping replays", async () => {
    let resolveGet: (v: typeof outboxRows) => void = () => {};
    getAllOutbox.mockImplementationOnce(() => new Promise((r) => { resolveGet = r; }));
    const p1 = publishOutbox.replay();
    const p2 = publishOutbox.replay(); // replaying === true → early return
    resolveGet([]);
    await Promise.all([p1, p2]);
    expect(getAllOutbox).toHaveBeenCalledTimes(1);
  });
});

const HOST = "wss://host.example";
const APP = "wss://app.example";

describe("publishOutbox — a relay that refuses", () => {
  const dropped = (id: string) => deleteOutbox.mock.calls.some((c) => c[0] === id);

  it.each(["invalid: too many h tags", "blocked: this account is suspended on this relay"])(
    "gives up on what its relay will always refuse (%s)",
    (reason) => {
      publishOutbox.record(ev({ id: "r1" }), [HOST]);
      noteRefusal("r1", reason, `${HOST}/`);
      expect(dropped("r1")).toBe(true);
    },
  );

  it.each([
    "auth-required: not a member of this group",
    "restricted: not a member of this group",
    "rate-limited: slow down",
    "error: storage",
    "",
  ])("keeps trying after a reason that can change (%s)", (reason) => {
    publishOutbox.record(ev({ id: "r2" }), [HOST]);
    noteRefusal("r2", reason, HOST);
    expect(dropped("r2")).toBe(false);
    publishOutbox.handleOK("r2", true, HOST);
    expect(dropped("r2")).toBe(true);
  });

  it("waits for each relay the event is for", () => {
    publishOutbox.record(ev({ id: "r3" }), [APP, HOST]);
    noteRefusal("r3", "blocked: no", HOST);
    noteRefusal("r3", "blocked: no", "wss://stranger.example"); // not one of them
    expect(dropped("r3")).toBe(false);
    noteRefusal("r3", "blocked: no", APP);
    expect(dropped("r3")).toBe(true);
  });

  it("keeps what any relay may take: one refusal says nothing about the next", () => {
    publishOutbox.record(ev({ id: "r4" }));
    noteRefusal("r4", "blocked: pay first", HOST);
    expect(dropped("r4")).toBe(false);
  });

  it("keeps a gift wrap, whose recipient's relay list may still arrive", () => {
    publishOutbox.record(ev({ id: "r5", kind: 1059 }), [APP]);
    noteRefusal("r5", "blocked: recipient has no DM relay list on this relay", APP);
    expect(dropped("r5")).toBe(false);
  });

  it("takes `duplicate:` for what it is: the relay has the event", () => {
    publishOutbox.record(ev({ id: "r6" }), [HOST]);
    noteRefusal("r6", "duplicate: already have this event", HOST);
    expect(dropped("r6")).toBe(true);
  });
});

describe("publishOutbox — a release nobody has taken", () => {
  const track = (id: string) => ev({ id, kind: 31683, tags: [["d", "x"], ["title", "X"]] });
  /** Let the message load. */
  const loaded = () => vi.dynamicImportSettled();

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("is told once the relays have had time to answer, with the last reason", async () => {
    const event = track("t1");
    publishOutbox.record(event, [HOST]);
    noteRefusal("t1", "auth-required: not a member of this group", HOST);
    vi.advanceTimersByTime(9_000);
    await loaded();
    expect(tell).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    await loaded();
    expect(tell.mock.calls).toEqual([[event, "waiting", "auth-required: not a member of this group"]]);
  });

  it("is told right away when every relay refused it for good", async () => {
    const event = track("t2");
    publishOutbox.record(event, [HOST]);
    noteRefusal("t2", "invalid: too many h tags", HOST);
    await loaded();
    vi.advanceTimersByTime(20_000);
    await loaded();
    expect(tell.mock.calls).toEqual([[event, "refused", "invalid: too many h tags"]]);
  });

  it("isn't when a relay took it, or when it is something else", async () => {
    publishOutbox.record(track("t3"), [APP, HOST]);
    noteRefusal("t3", "blocked: no", HOST);
    publishOutbox.handleOK("t3", true, APP);
    publishOutbox.record(ev({ id: "note1" }), [HOST]);
    noteRefusal("note1", "blocked: no", HOST);
    vi.advanceTimersByTime(20_000);
    await loaded();
    expect(tell).not.toHaveBeenCalled();
  });

  it("holds for one tried again after a relaunch, and for one given up after a day", async () => {
    const [again, old] = [track("t4"), track("t5")];
    outboxRows = [
      { id: "t4", event: again, targetRelays: [HOST], queuedAt: 90_000_000 },
      { id: "t5", event: old, targetRelays: [HOST], queuedAt: 0 },
    ];
    await publishOutbox.replay(90_000_000 + 1000);
    noteRefusal("t4", "blocked: no", HOST);
    await loaded();
    expect(tell.mock.calls).toEqual([
      [old, "expired", undefined],
      [again, "refused", "blocked: no"],
    ]);
    expect(publish).toHaveBeenCalledTimes(1);
  });
});
