import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Space } from "@/types/space";

// Capture the reconnect callback registered at module load (hoisted so the
// vi.mock factory can assign into it).
const hoisted = vi.hoisted(() => ({
  reconnectCb: undefined as ((url: string) => void) | undefined,
}));

vi.mock("../subscriptionManager", () => ({
  subscriptionManager: {
    subscribe: vi.fn(),
    subscribeOnce: vi.fn(),
    close: vi.fn(),
    getReconnectSince: vi.fn(),
  },
}));

// The feeds have their own tests, with relays: feedPaging.test.ts.
vi.mock("../feedPager", () => ({ openFeed: vi.fn(), forgetFeeds: vi.fn() }));

vi.mock("../relayManager", () => ({
  relayManager: {
    onReconnect: (cb: (url: string) => void) => {
      hoisted.reconnectCb = cb;
      return () => {};
    },
    pinRelay: vi.fn(),
  },
}));

import { subscriptionManager } from "../subscriptionManager";
import { relayManager } from "../relayManager";
import { forgetFeeds, openFeed } from "../feedPager";
import {
  startBackgroundChatSubs,
  openBgChatSub,
  closeBgChatSub,
  stopAllBgChatSubs,
  switchSpaceChannel,
  enterSpace,
  enterFriendsFeed,
} from "../groupSubscriptions";
import { store, resetAll } from "@/store";
import { setActiveChannel, setChannelSubscription } from "@/store/slices/spacesSlice";
import { setFollowList } from "@/store/slices/identitySlice";
import { FRIENDS_FEED_ID } from "@/features/friends/friendsFeedConstants";

const subscribe = vi.mocked(subscriptionManager.subscribe);
const subscribeOnce = vi.mocked(subscriptionManager.subscribeOnce);
const close = vi.mocked(subscriptionManager.close);
const getReconnectSince = vi.mocked(subscriptionManager.getReconnectSince);
const pinRelay = vi.mocked(relayManager.pinRelay);
const openedFeed = vi.mocked(openFeed);

function space(id: string, hostRelay: string): Space {
  return {
    id,
    hostRelay,
    name: id,
    isPrivate: false,
    adminPubkeys: [],
    memberPubkeys: [],
    feedPubkeys: [],
    mode: "read-write",
    creatorPubkey: "pk",
    createdAt: 0,
  };
}

/** Extract the filter object passed to a given subscribe() call. */
function filterOf(callIndex: number) {
  return (subscribe.mock.calls[callIndex][0] as {
    filters: { kinds: number[]; "#h": string[]; since: number }[];
    relayUrls: string[];
  });
}

beforeEach(() => {
  stopAllBgChatSubs(); // clear module state carried over from a prior test
  subscribe.mockReset();
  subscribeOnce.mockReset();
  close.mockReset();
  getReconnectSince.mockReset();
  let n = 0;
  subscribe.mockImplementation(() => `sub-${++n}`);
  subscribeOnce.mockResolvedValue({ reason: "all-eose" });
  pinRelay.mockClear();
  vi.mocked(forgetFeeds).mockClear();
  let feedSubs = 0;
  openedFeed.mockReset().mockImplementation((_key, questions) => questions.map(() => `feed-${++feedSubs}`));
});

describe("groupSubscriptions — bg chat sub collapse", () => {
  it("opens one sub per host relay carrying all that host's space ids in #h", () => {
    startBackgroundChatSubs([
      space("A", "wss://host1"),
      space("B", "wss://host1"),
      space("C", "wss://host2"),
    ]);
    expect(subscribe).toHaveBeenCalledTimes(2);

    const byHost = subscribe.mock.calls.map((c) => c[0] as ReturnType<typeof filterOf>);
    const h1 = byHost.find((o) => o.relayUrls[0] === "wss://host1")!;
    const h2 = byHost.find((o) => o.relayUrls[0] === "wss://host2")!;

    expect([...h1.filters[0]["#h"]].sort()).toEqual(["A", "B"]);
    expect(h2.filters[0]["#h"]).toEqual(["C"]);
    // kind:7 rides along so chat reactions are delivered (mobile wire contract).
    expect(h1.filters[0].kinds).toEqual([7, 9, 1068, 5, 9005]);
    // The backend's space-config-changed nudge is d-tagged, so it
    // rides a second filter on the same sub, over the same ids.
    const nudge = h1.filters[1] as unknown as { kinds: number[]; "#d": string[] };
    expect(nudge.kinds).toEqual([20900]);
    expect([...nudge["#d"]].sort()).toEqual(["A", "B"]);
  });

  it("collapses many spaces on one host into a single subscription", () => {
    const spaces = Array.from({ length: 27 }, (_, i) => space(`s${i}`, "wss://host"));
    startBackgroundChatSubs(spaces);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(filterOf(0).filters[0]["#h"]).toHaveLength(27);
  });

  it("skips spaces with no hostRelay", () => {
    startBackgroundChatSubs([space("A", ""), space("B", "wss://host")]);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(filterOf(0).filters[0]["#h"]).toEqual(["B"]);
  });

  it("adds a joined space to its host sub (close + reopen with the new id)", () => {
    startBackgroundChatSubs([space("A", "wss://host1")]);
    subscribe.mockClear();
    close.mockClear();

    openBgChatSub(space("B", "wss://host1"));

    expect(close).toHaveBeenCalledTimes(1); // old host sub closed
    expect(subscribe).toHaveBeenCalledTimes(1); // reopened
    expect([...filterOf(0).filters[0]["#h"]].sort()).toEqual(["A", "B"]);
  });

  it("is idempotent — re-adding the same space does nothing", () => {
    startBackgroundChatSubs([space("A", "wss://host1")]);
    subscribe.mockClear();
    close.mockClear();

    openBgChatSub(space("A", "wss://host1"));

    expect(subscribe).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("removing a space reopens its host sub without that id", () => {
    startBackgroundChatSubs([space("A", "wss://h"), space("B", "wss://h")]);
    subscribe.mockClear();
    close.mockClear();

    closeBgChatSub("A");

    expect(close).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(filterOf(0).filters[0]["#h"]).toEqual(["B"]);
  });

  it("removing the last space on a host closes the sub entirely", () => {
    startBackgroundChatSubs([space("A", "wss://h")]);
    subscribe.mockClear();
    close.mockClear();

    closeBgChatSub("A");

    expect(close).toHaveBeenCalledTimes(1);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("stopAll closes every host sub", () => {
    startBackgroundChatSubs([space("A", "wss://h1"), space("B", "wss://h2")]);
    close.mockClear();
    stopAllBgChatSubs();
    expect(close).toHaveBeenCalledTimes(2);
  });
});

describe("groupSubscriptions — reconnect since freshness", () => {
  it("rebuilds a host sub with a fresh since on reconnect", async () => {
    startBackgroundChatSubs([space("A", "wss://h")]);
    subscribe.mockClear();
    close.mockClear();
    getReconnectSince.mockReturnValue(1234);

    hoisted.reconnectCb?.("wss://h"); // rebuild is deferred to a microtask
    await Promise.resolve();

    expect(close).toHaveBeenCalledTimes(1); // stale sub closed
    expect(subscribe).toHaveBeenCalledTimes(1); // reopened fresh
    expect(filterOf(0).filters[0].since).toBe(1234);
    expect(filterOf(0).filters[0]["#h"]).toEqual(["A"]);
  });

  it("a reconnect for a host with no bg sub is a no-op", async () => {
    hoisted.reconnectCb?.("wss://unknown");
    await Promise.resolve();
    expect(subscribe).not.toHaveBeenCalled();
  });
});

// ── Subscription leak fixes (Phase 3a, Part A) ──────────────────────────────
describe("groupSubscriptions — channel-switch leak (#38)", () => {
  beforeEach(() => {
    store.dispatch(resetAll());
    let n = 0;
    subscribe.mockImplementation(() => `sub-${++n}`);
  });

  it("closes the previous channel's sub on switch, and never the bg chat sub", () => {
    // A prior channel sub for spaceA lives in Redux; a bg chat sub lives in the
    // module map (hostRelaySubs), NOT Redux.
    store.dispatch(setChannelSubscription({ channelId: "spaceA:chan1", subId: "old-sub" }));
    startBackgroundChatSubs([space("spaceA", "wss://h")]); // bg sub → "sub-1"
    // The caller overwrites activeChannelId to the NEW channel BEFORE switching —
    // this is exactly the condition that made the old sub unrecoverable (#38).
    store.dispatch(setActiveChannel("spaceA:chan2"));

    const sp = space("spaceA", "wss://h");
    sp.memberPubkeys = ["pk1"];
    switchSpaceChannel(sp, "notes", "chan2");

    // PRE-fix: the fn read the already-overwritten activeChannelId, so "old-sub"
    // was never closed (the leak). POST-fix it prefix-closes the space's subs.
    expect(close).toHaveBeenCalledWith("old-sub");
    expect(store.getState().spaces.subscriptions["spaceA:chan1"]).toBeUndefined();
    // The always-on bg chat sub is in hostRelaySubs, not Redux, so it survives.
    expect(close).not.toHaveBeenCalledWith("sub-1");
  });
});

describe("groupSubscriptions — a refresh is the open feed opened again", () => {
  it("closes the feed's subscriptions first, so that none of them leaks", () => {
    store.dispatch(resetAll());
    const sp = space("spaceR", "wss://h");
    sp.memberPubkeys = ["pk1"];
    switchSpaceChannel(sp, "notes", "chan1");
    expect(store.getState().spaces.subscriptions).toEqual({ "spaceR:chan1": "feed-1" });

    switchSpaceChannel(sp, "notes", "chan1");
    expect(close.mock.calls).toEqual([["feed-1"]]);
    expect(store.getState().spaces.subscriptions).toEqual({ "spaceR:chan1": "feed-2" });
    // Channels of one type share the feed.
    expect(openedFeed.mock.calls.map(([key]) => key)).toEqual(["spaceR:notes", "spaceR:notes"]);
  });

  it("logging out forgets how far every feed was loaded", () => {
    stopAllBgChatSubs();
    expect(forgetFeeds).toHaveBeenCalledWith();
  });
});

describe("groupSubscriptions — stale *MetaSubs after account switch (A4)", () => {
  beforeEach(() => {
    store.dispatch(resetAll());
    let n = 0;
    subscribe.mockImplementation(() => `sub-${++n}`);
  });

  it("re-subscribes space metadata for a new account after teardown", () => {
    enterSpace("grp", "wss://h");
    expect(subscribe).toHaveBeenCalledTimes(2); // metadata + layout

    // Same session, no teardown → idempotent early-return (correct).
    subscribe.mockClear();
    enterSpace("grp", "wss://h");
    expect(subscribe).not.toHaveBeenCalled();

    // Teardown (logout / account switch). PRE-fix this left spaceMetaSubs/
    // spaceLayoutSubs populated, so the next enterSpace early-returned and
    // metadata silently never re-subscribed for the new account.
    stopAllBgChatSubs();
    subscribe.mockClear();
    enterSpace("grp", "wss://h");
    expect(subscribe).toHaveBeenCalledTimes(2);
  });
});

describe("groupSubscriptions — space-only music backfill", () => {
  type OnceArg = { filters: { kinds: number[]; "#h": string[]; limit: number }[]; relayUrls: string[] };
  const onceCall = (i: number) => subscribeOnce.mock.calls[i][0] as unknown as OnceArg;
  /** Let the sequential subscribeOnce chain (one await per REQ) run out. */
  const settle = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const spaceRelease = (id: string, spaceId: string) =>
    ({
      addressableId: `33123:author:${id}`,
      pubkey: "author",
      title: id,
      visibility: "space",
      spaceIds: [spaceId],
      artistPubkeys: [],
      featuredArtists: [],
      collaborators: [],
      hashtags: [],
      trackRefs: [],
      createdAt: 1,
    }) as never;

  beforeEach(() => {
    store.dispatch(resetAll());
  });

  it("asks each host once, with one small filter per space, and never as a standing sub", async () => {
    startBackgroundChatSubs([space("A", "wss://h1"), space("B", "wss://h1"), space("C", "wss://h2")]);
    await settle();

    expect(subscribeOnce).toHaveBeenCalledTimes(2);
    const h1 = onceCall(0);
    expect(h1.relayUrls).toEqual(["wss://h1"]);
    expect(h1.filters).toEqual([
      { kinds: [31683, 33123], "#h": ["A"], limit: 12 },
      { kinds: [31683, 33123], "#h": ["B"], limit: 12 },
    ]);
    expect(onceCall(1).relayUrls).toEqual(["wss://h2"]);
    // Only the always-on bg chat subs go through subscribe(): one per host.
    expect(subscribe).toHaveBeenCalledTimes(2);
  });

  it("carries live space-only music and articles on the existing bg sub instead of a new one", () => {
    startBackgroundChatSubs([space("A", "wss://h")]);
    const live = filterOf(0).filters[2];
    expect(live.kinds).toEqual([31683, 33123, 30023]);
    expect(live["#h"]).toEqual(["A"]);
    expect(typeof live.since).toBe("number");
  });

  it("stays under the relay's filter cap by chunking many spaces", async () => {
    startBackgroundChatSubs(Array.from({ length: 20 }, (_, i) => space(`s${i}`, "wss://h")));
    await settle();
    expect(subscribeOnce.mock.calls.map((_, i) => onceCall(i).filters.length)).toEqual([8, 8, 4]);
  });

  it("fetches a newly joined space alone, not the ones already fetched", async () => {
    startBackgroundChatSubs([space("A", "wss://h")]);
    await settle();
    openBgChatSub(space("B", "wss://h"));
    await settle();
    expect(subscribeOnce).toHaveBeenCalledTimes(2);
    expect(onceCall(1).filters.map((f) => f["#h"][0])).toEqual(["B"]);
  });

  it("fetches again after leaving and rejoining", async () => {
    startBackgroundChatSubs([space("A", "wss://h")]);
    await settle();
    closeBgChatSub("A");
    openBgChatSub(space("A", "wss://h"));
    await settle();
    expect(subscribeOnce).toHaveBeenCalledTimes(2);
  });

  it("asks an empty space once more (a REQ that beat AUTH returns nothing), then stops", async () => {
    vi.useFakeTimers();
    try {
      startBackgroundChatSubs([space("A", "wss://h"), space("B", "wss://h")]);
      await settle();
      // A's music arrived; B came back empty.
      store.dispatch({ type: "music/addAlbums", payload: [spaceRelease("ep", "A")] });

      await vi.advanceTimersByTimeAsync(6_000);
      await settle();
      expect(subscribeOnce).toHaveBeenCalledTimes(2);
      expect(onceCall(1).filters.map((f) => f["#h"][0])).toEqual(["B"]);

      await vi.advanceTimersByTimeAsync(30_000);
      await settle();
      expect(subscribeOnce).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the pending retry on logout", async () => {
    vi.useFakeTimers();
    try {
      startBackgroundChatSubs([space("A", "wss://h")]);
      await settle();
      stopAllBgChatSubs();
      await vi.advanceTimersByTimeAsync(10_000);
      await settle();
      expect(subscribeOnce).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("groupSubscriptions — space hosts are pinned (never dropped as dead fan-out)", () => {
  it("pins the host of the background chat sub", () => {
    startBackgroundChatSubs([space("s1", "wss://relay-a"), space("s2", "wss://relay-b")]);
    expect(pinRelay).toHaveBeenCalledWith("wss://relay-a");
    expect(pinRelay).toHaveBeenCalledWith("wss://relay-b");
  });

  it("pins the relay a native space's metadata is read from", () => {
    enterSpace("native-1", "wss://groups.example");
    expect(pinRelay).toHaveBeenCalledWith("wss://groups.example");
  });

  it("pins the relays of the open chat channel", () => {
    store.dispatch(resetAll());
    switchSpaceChannel(space("s3", "wss://relay-c"), "chat");
    expect(pinRelay).toHaveBeenCalledWith("wss://relay-c");
  });
});

describe("groupSubscriptions — what a feed asks", () => {
  const authors = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(64, "0"));
  const bigSpace = (n: number) => ({ ...space("big", "wss://host"), memberPubkeys: authors(n) });
  /** 128 KiB: our relay closes the socket on a longer frame. */
  const MAX_FRAME = 128 * 1024;
  const frameSize = (filters: unknown[]) => JSON.stringify(["REQ", "x".repeat(64), ...filters]).length;
  const asked = (questions: { filters: { authors?: string[] }[] }[]) =>
    questions.flatMap((q) => q.filters.flatMap((f) => f.authors ?? []));

  beforeEach(() => {
    store.dispatch(resetAll());
  });

  it("a space feed with many members asks for all of them in several REQs, and closes them all", () => {
    switchSpaceChannel(bigSpace(4_100), "notes");
    const [key, questions] = openedFeed.mock.calls[0];
    expect(key).toBe("big:notes");
    expect(questions).toHaveLength(3);
    for (const q of questions) {
      expect(q.relayUrls).toBeUndefined(); // all of the person's read relays
      expect(frameSize(q.filters)).toBeLessThan(MAX_FRAME);
    }
    expect(new Set(asked(questions)).size).toBe(4_100);

    switchSpaceChannel(bigSpace(3), "chat");
    expect(close.mock.calls.map((c) => c[0]).sort()).toEqual(["feed-1", "feed-2", "feed-3"]);
    expect(Object.values(store.getState().spaces.subscriptions)).toEqual(["sub-1"]);
    expect(subscribe.mock.calls[0][0].priority).toBe("view");
  });

  it("a space of ordinary size needs one REQ with one filter", () => {
    switchSpaceChannel(bigSpace(1_800), "notes");
    const [, questions] = openedFeed.mock.calls[0];
    expect(questions).toHaveLength(1);
    expect(questions[0].filters).toHaveLength(1);
  });

  it("the friends feed splits a very long follow list the same way", () => {
    store.dispatch(setFollowList({ follows: authors(4_000), createdAt: 5 }));
    enterFriendsFeed("notes");
    const [key, questions] = openedFeed.mock.calls[0];
    expect(key).toBe(`${FRIENDS_FEED_ID}:notes`);
    expect(questions).toHaveLength(3);
    for (const q of questions) {
      expect(frameSize(q.filters)).toBeLessThan(MAX_FRAME);
      for (const f of q.filters) expect(f.authors!.length).toBeLessThanOrEqual(500);
    }
    expect(new Set(asked(questions)).size).toBe(4_000);
  });

  it("the media feed asks for media posts and for notes, which may have some attached, in one filter", () => {
    switchSpaceChannel(bigSpace(3), "media");
    const [, questions] = openedFeed.mock.calls[0];
    expect(questions[0].filters).toEqual([{ kinds: [20, 21, 22, 34235, 34236, 1], authors: authors(3), limit: 100 }]);
  });

  it("nothing is asked while nobody is known", () => {
    switchSpaceChannel(bigSpace(0), "notes");
    enterFriendsFeed("notes");
    expect(openedFeed).not.toHaveBeenCalled();
  });
});

// Music and articles can be posted for the space only. Those are on the space's
// relays, which need not be among the account's read relays.
describe("groupSubscriptions — what is posted for the space only", () => {
  const sp = (): Space => ({
    ...space("sp", "wss://host.example"),
    memberPubkeys: ["m1", "m2"],
    relayUrls: ["wss://mirror.example"],
  });

  beforeEach(() => {
    store.dispatch(resetAll());
  });

  it.each([
    ["music", [31683, 33123], 30],
    ["articles", [30023], 10],
  ])("%s: the space's own relays are asked by its h tag, next to the members' posts", (type, kinds, limit) => {
    switchSpaceChannel(sp(), type, "shelf");
    const relayUrls = ["wss://host.example", "wss://mirror.example"];
    expect(openedFeed.mock.calls).toEqual([
      [
        `sp:${type}`,
        [
          { filters: [{ kinds, authors: ["m1", "m2"], limit }] },
          { filters: [{ kinds, "#h": ["sp"], limit }], relayUrls },
        ],
      ],
    ]);
    for (const url of relayUrls) expect(pinRelay).toHaveBeenCalledWith(url);
  });

  it("closes both when the channel is left", () => {
    switchSpaceChannel(sp(), "music", "shelf");
    close.mockClear();
    switchSpaceChannel(sp(), "notes", "n");
    expect(close.mock.calls.map((c) => c[0]).sort()).toEqual(["feed-1", "feed-2"]);
  });

  it.each(["notes", "media"])("%s: asked of the members only", (type) => {
    switchSpaceChannel(sp(), type, "x");
    const [, questions] = openedFeed.mock.calls[0];
    expect(questions).toHaveLength(1);
    expect(questions[0].filters[0].authors).toEqual(["m1", "m2"]);
  });
});
