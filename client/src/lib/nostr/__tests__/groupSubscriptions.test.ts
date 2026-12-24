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

// flushEventPipeline is called by loadMore* after an all-eose; stub it out.
vi.mock("../eventPipeline", () => ({ flushEventPipeline: vi.fn() }));

vi.mock("../relayManager", () => ({
  relayManager: {
    onReconnect: (cb: (url: string) => void) => {
      hoisted.reconnectCb = cb;
      return () => {};
    },
    pinRelay: vi.fn(),
    waitForReadRelay: vi.fn(() => Promise.resolve(true)),
  },
}));

import { subscriptionManager } from "../subscriptionManager";
import { relayManager } from "../relayManager";
import {
  startBackgroundChatSubs,
  openBgChatSub,
  closeBgChatSub,
  stopAllBgChatSubs,
  switchSpaceChannel,
  refreshSpaceFeed,
  loadMoreSpaceFeed,
  enterSpace,
  loadMoreFriendsFeed,
  refreshFriendsFeed,
} from "../groupSubscriptions";
import { store, resetAll } from "@/store";
import { setActiveChannel, setChannelSubscription } from "@/store/slices/spacesSlice";
import { clearFeedMeta, trackFeedTimestamp, setLoadMoreError } from "@/store/slices/feedSlice";
import { setFollowList } from "@/store/slices/identitySlice";
import { FRIENDS_FEED_ID } from "@/features/friends/friendsFeedConstants";

const subscribe = vi.mocked(subscriptionManager.subscribe);
const subscribeOnce = vi.mocked(subscriptionManager.subscribeOnce);
const close = vi.mocked(subscriptionManager.close);
const getReconnectSince = vi.mocked(subscriptionManager.getReconnectSince);
const pinRelay = vi.mocked(relayManager.pinRelay);
const waitForReadRelay = vi.mocked(relayManager.waitForReadRelay);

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

/** Let the page request's promise chain (relay wait → subscribeOnce → settle) run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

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
  waitForReadRelay.mockReset().mockResolvedValue(true);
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

describe("groupSubscriptions — refresh-feed leak", () => {
  beforeEach(() => {
    store.dispatch(resetAll());
  });

  it("uses the auto-closing subscribeOnce so the refresh sub can't leak", async () => {
    const sp = space("spaceR", "wss://h");
    sp.memberPubkeys = ["pk1"];

    refreshSpaceFeed(sp, "notes");
    await settle();

    // PRE-fix: a manual subscribe()+onEOSE that forgot to close → the sub
    // streamed forever. POST-fix: subscribeOnce guarantees close on every path
    // (EOSE / timeout / no-relays), structurally eliminating the leak class.
    expect(subscribeOnce).toHaveBeenCalledTimes(1);
    expect(subscribe).not.toHaveBeenCalled();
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

describe("groupSubscriptions — loadMore hasMore on timeout vs all-eose (#78)", () => {
  beforeEach(() => {
    store.dispatch(resetAll());
  });

  it("a TIMEOUT must NOT conclude 'no more' — leaves hasMore true", async () => {
    const sp = space("spaceP", "wss://h");
    sp.memberPubkeys = ["pk1"];
    const contextId = "spaceP:notes";
    store.dispatch(trackFeedTimestamp({ contextId, createdAt: 1000 })); // oldestAt=1000
    subscribeOnce.mockResolvedValue({ reason: "timeout" });

    loadMoreSpaceFeed(sp, "notes");
    await settle();

    // PRE-fix: ANY EOSE (incl. the backstop timeout) flipped hasMore off, falsely
    // ending pagination after a slow relay. POST-fix: only all-eose can.
    expect(store.getState().feed.meta[contextId].hasMore).toBe(true);
  });

  it("an ALL-EOSE with no older events concludes hasMore false", async () => {
    const sp = space("spaceQ", "wss://h");
    sp.memberPubkeys = ["pk1"];
    const contextId = "spaceQ:notes";
    store.dispatch(trackFeedTimestamp({ contextId, createdAt: 1000 }));
    subscribeOnce.mockResolvedValue({ reason: "all-eose" });

    loadMoreSpaceFeed(sp, "notes");
    await settle();

    // flushEventPipeline is mocked → oldestAt unchanged → honest end-of-feed.
    expect(store.getState().feed.meta[contextId].hasMore).toBe(false);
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

describe("groupSubscriptions — load more is delivered or says why not", () => {
  const contextId = "spaceL:notes";
  function member(): Space {
    const sp = space("spaceL", "wss://h");
    sp.memberPubkeys = ["pk1"];
    return sp;
  }
  const meta = () => store.getState().feed.meta[contextId];

  beforeEach(() => {
    store.dispatch(resetAll());
    store.dispatch(trackFeedTimestamp({ contextId, createdAt: 1000 })); // oldestAt = 1000
  });

  it("asks as a priority one-shot so a saturated relay cap cannot starve it", async () => {
    loadMoreSpaceFeed(member(), "notes");
    await settle();
    expect(subscribeOnce).toHaveBeenCalledTimes(1);
    const opts = subscribeOnce.mock.calls[0][0];
    expect(opts.priority).toBe("page");
    expect(opts.filters[0]).toMatchObject({ authors: ["pk1"], until: 999 });
  });

  // A refresh (the automatic first fetch of a feed among them) is what is on
  // screen, but it must not be able to crowd a "load more" out.
  it("a refresh ranks like the feed on screen, automatic or manual", async () => {
    refreshSpaceFeed(member(), "notes", true);
    refreshSpaceFeed(member(), "notes", false);
    store.dispatch(setFollowList({ follows: ["f1"], createdAt: 5 }));
    refreshFriendsFeed("notes", true);
    refreshFriendsFeed("notes");
    await settle();
    expect(subscribeOnce).toHaveBeenCalledTimes(4);
    for (const call of subscribeOnce.mock.calls) expect(call[0].priority).toBe("view");
  });

  it("only load more is priority, for space feeds and the friends feed", async () => {
    loadMoreSpaceFeed(member(), "notes");
    store.dispatch(setFollowList({ follows: ["f1"], createdAt: 5 }));
    store.dispatch(trackFeedTimestamp({ contextId: `${FRIENDS_FEED_ID}:notes`, createdAt: 1000 }));
    loadMoreFriendsFeed("notes");
    await settle();
    expect(subscribeOnce.mock.calls.map((c) => c[0].priority)).toEqual(["page", "page"]);
  });

  it("shows the loading state while the request is out and clears it after", async () => {
    let finish!: (v: { reason: "all-eose" }) => void;
    subscribeOnce.mockReturnValue(new Promise((r) => { finish = r; }));
    loadMoreSpaceFeed(member(), "notes");
    await settle();
    expect(meta().isLoadingMore).toBe(true);
    finish({ reason: "all-eose" });
    await settle();
    expect(meta().isLoadingMore).toBe(false);
  });

  it("no relay connected: waits briefly, then reports the request could not be sent", async () => {
    waitForReadRelay.mockResolvedValue(false);
    loadMoreSpaceFeed(member(), "notes");
    await settle();
    expect(subscribeOnce).not.toHaveBeenCalled(); // nothing to send it to
    expect(meta()).toMatchObject({ isLoadingMore: false, hasMore: true, loadMoreError: "unreachable" });
  });

  it("a relay connecting during the wait lets the request go out", async () => {
    let connected!: (ok: boolean) => void;
    waitForReadRelay.mockReturnValue(new Promise((r) => { connected = r; }));
    loadMoreSpaceFeed(member(), "notes");
    await settle();
    expect(subscribeOnce).not.toHaveBeenCalled();
    connected(true);
    await settle();
    expect(subscribeOnce).toHaveBeenCalledTimes(1);
    expect(meta().loadMoreError ?? null).toBeNull();
  });

  it("timed out without ever reaching a relay → unreachable, with hasMore kept", async () => {
    subscribeOnce.mockResolvedValue({ reason: "timeout", sentTo: 0 });
    loadMoreSpaceFeed(member(), "notes");
    await settle();
    expect(meta()).toMatchObject({ isLoadingMore: false, hasMore: true, loadMoreError: "unreachable" });
  });

  it("sent but unanswered → timeout error rather than a silent no-op", async () => {
    subscribeOnce.mockResolvedValue({ reason: "timeout", sentTo: 2 });
    loadMoreSpaceFeed(member(), "notes");
    await settle();
    expect(meta()).toMatchObject({ isLoadingMore: false, hasMore: true, loadMoreError: "timeout" });
  });

  it("a slow relay is not an error when another one delivered older notes", async () => {
    subscribeOnce.mockImplementation(async () => {
      store.dispatch(trackFeedTimestamp({ contextId, createdAt: 500 })); // the page arrived
      return { reason: "timeout", sentTo: 2 };
    });
    loadMoreSpaceFeed(member(), "notes");
    await settle();
    expect(meta().loadMoreError ?? null).toBeNull();
    expect(meta().hasMore).toBe(true);
  });

  it("an honest end of feed is not an error", async () => {
    subscribeOnce.mockResolvedValue({ reason: "all-eose", sentTo: 1 });
    loadMoreSpaceFeed(member(), "notes");
    await settle();
    expect(meta().hasMore).toBe(false);
    expect(meta().loadMoreError ?? null).toBeNull();
  });

  it("retrying clears the previous error as soon as the new attempt starts", async () => {
    store.dispatch(setLoadMoreError({ contextId, value: "unreachable" }));
    let finish!: (v: { reason: "all-eose" }) => void;
    subscribeOnce.mockReturnValue(new Promise((r) => { finish = r; }));
    loadMoreSpaceFeed(member(), "notes");
    await settle();
    expect(meta()).toMatchObject({ isLoadingMore: true, loadMoreError: null });
    finish({ reason: "all-eose" });
    await settle();
  });

  it("the friends feed gets the same treatment", async () => {
    store.dispatch(setFollowList({ follows: ["f1"], createdAt: 5 }));
    const friends = `${FRIENDS_FEED_ID}:notes`;
    store.dispatch(trackFeedTimestamp({ contextId: friends, createdAt: 1000 }));
    subscribeOnce.mockResolvedValue({ reason: "timeout", sentTo: 0 });
    loadMoreFriendsFeed("notes");
    await settle();
    expect(subscribeOnce.mock.calls[0][0].priority).toBe("page");
    expect(store.getState().feed.meta[friends]).toMatchObject({ isLoadingMore: false, loadMoreError: "unreachable" });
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

describe("groupSubscriptions — more authors than one REQ may carry", () => {
  const authors = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(64, "0"));
  const bigSpace = (n: number) => ({ ...space("big", "wss://host"), memberPubkeys: authors(n) });
  /** 128 KiB: our relay closes the socket on a longer frame. */
  const MAX_FRAME = 128 * 1024;
  const frameSize = (filters: unknown[]) => JSON.stringify(["REQ", "x".repeat(64), ...filters]).length;
  const asked = (calls: { filters: { authors?: string[] }[] }[]) =>
    calls.flatMap((c) => c.filters.flatMap((f) => f.authors ?? []));

  beforeEach(() => {
    store.dispatch(resetAll());
    let n = 0;
    subscribe.mockImplementation(() => `live-${++n}`);
    subscribeOnce.mockResolvedValue({ reason: "all-eose", sentTo: 1 });
  });

  it("a space feed opens several subscriptions, covers every member, and closes them all", () => {
    switchSpaceChannel(bigSpace(4_100), "notes");
    const opts = subscribe.mock.calls.map((c) => c[0]);
    expect(opts).toHaveLength(3);
    for (const o of opts) {
      expect(o.priority).toBe("view");
      expect(frameSize(o.filters)).toBeLessThan(MAX_FRAME);
    }
    expect(new Set(asked(opts)).size).toBe(4_100);

    close.mockClear();
    switchSpaceChannel(bigSpace(3), "chat");
    expect(close.mock.calls.map((c) => c[0]).sort()).toEqual(["live-1", "live-2", "live-3"]);
    expect(Object.values(store.getState().spaces.subscriptions)).toEqual(["live-4"]);
  });

  it("a space of ordinary size is asked for exactly as before: one REQ, one filter", () => {
    switchSpaceChannel(bigSpace(1_800), "notes");
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe.mock.calls[0][0].filters).toHaveLength(1);
  });

  it("the friends feed splits a very long follow list the same way", async () => {
    store.dispatch(setFollowList({ follows: authors(4_000), createdAt: 5 }));
    refreshFriendsFeed("notes", true);
    await settle();
    const opts = subscribeOnce.mock.calls.map((c) => c[0]);
    expect(opts).toHaveLength(3);
    for (const o of opts) {
      expect(frameSize(o.filters)).toBeLessThan(MAX_FRAME);
      for (const f of o.filters) expect(f.authors!.length).toBeLessThanOrEqual(500);
    }
    expect(new Set(asked(opts)).size).toBe(4_000);
  });

  it("a page is only the end of the feed when every part of it was", async () => {
    const contextId = "big:notes";
    store.dispatch(trackFeedTimestamp({ contextId, createdAt: 1000 }));
    subscribeOnce.mockResolvedValueOnce({ reason: "all-eose", sentTo: 1 });
    subscribeOnce.mockResolvedValueOnce({ reason: "timeout", sentTo: 1 });
    loadMoreSpaceFeed(bigSpace(3_000), "notes");
    await settle();
    const meta = store.getState().feed.meta[contextId];
    expect(meta.hasMore).not.toBe(false);
    expect(meta.loadMoreError).toBe("timeout");
    expect(meta.isLoadingMore ?? false).toBe(false);
  });
});

// Music and articles can be posted for the space only. Those are on the space's
// relays, which need not be among the account's read relays.
describe("groupSubscriptions — what is posted for the space only", () => {
  const contextId = "sp:shelf";
  const sp = (): Space => ({
    ...space("sp", "wss://host.example"),
    memberPubkeys: ["m1", "m2"],
    relayUrls: ["wss://mirror.example"],
  });
  const meta = () => store.getState().feed.meta[contextId];
  /** The question about the space itself / about its members, among `calls`. */
  const aboutSpace = <T extends { filters: object[] }>(calls: T[]) => calls.filter((c) => "#h" in c.filters[0]);
  const aboutMembers = <T extends { filters: object[] }>(calls: T[]) => calls.filter((c) => "authors" in c.filters[0]);
  const opened = () => subscribe.mock.calls.map((c) => c[0]);
  const asked = () => subscribeOnce.mock.calls.map((c) => c[0]);

  beforeEach(() => {
    store.dispatch(resetAll());
  });

  it.each([
    ["music", [31683, 33123], 30],
    ["articles", [30023], 10],
  ])("%s: the space's own relays are asked by its h tag, next to the members' posts", (type, kinds, limit) => {
    switchSpaceChannel(sp(), type, "shelf");
    expect(opened()).toHaveLength(2);
    const [space] = aboutSpace(opened());
    expect(space.filters).toEqual([{ kinds, "#h": ["sp"], limit }]);
    expect(space.relayUrls).toEqual(["wss://host.example", "wss://mirror.example"]);
    for (const url of space.relayUrls!) expect(pinRelay).toHaveBeenCalledWith(url);
    const [members] = aboutMembers(opened());
    expect(members.filters).toEqual([{ kinds, authors: ["m1", "m2"], limit }]);
    expect(members.relayUrls).toBeUndefined();
  });

  it("closes both when the channel is left", () => {
    switchSpaceChannel(sp(), "music", "shelf");
    close.mockClear();
    switchSpaceChannel(sp(), "notes", "n");
    expect(close.mock.calls.map((c) => c[0]).sort()).toEqual(["sub-1", "sub-2"]);
  });

  it.each(["notes", "media"])("%s: asked of the members only, as before", (type) => {
    switchSpaceChannel(sp(), type, "x");
    expect(opened()).toHaveLength(1);
    expect(aboutMembers(opened())).toHaveLength(1);
  });

  it("a refresh asks both", async () => {
    refreshSpaceFeed(sp(), "music", true, "shelf");
    await settle();
    expect(asked()).toHaveLength(2);
    expect(aboutSpace(asked())[0].relayUrls).toEqual(["wss://host.example", "wss://mirror.example"]);
    expect(meta().isRefreshing).toBe(false);
  });

  // Five releases for the space over three years, and more public ones by its
  // members than fit a page: the space's question reaches 2021 while the
  // members' is still in last week.
  it("each question goes on from where it got to, so nothing in between is skipped", async () => {
    switchSpaceChannel(sp(), "music", "shelf");
    aboutMembers(opened())[0].onEOSE?.({ reason: "all-eose", reached: 9_000 });
    aboutSpace(opened())[0].onEOSE?.({ reason: "all-eose", reached: 100 });
    store.dispatch(trackFeedTimestamp({ contextId, createdAt: 9_000 }));
    store.dispatch(trackFeedTimestamp({ contextId, createdAt: 100 }));

    subscribeOnce.mockImplementation(async ({ filters }) =>
      "authors" in filters[0] ? { reason: "all-eose", reached: 7_000 } : { reason: "all-eose" },
    );
    loadMoreSpaceFeed(sp(), "music", "shelf");
    await settle();
    expect(aboutMembers(asked())[0].filters[0].until).toBe(8_999);
    expect(aboutSpace(asked())[0].filters[0].until).toBe(99);
    expect(aboutSpace(asked())[0].relayUrls).toEqual(["wss://host.example", "wss://mirror.example"]);
    // Older posts came, though none older than the feed's oldest row.
    expect(meta().hasMore).toBe(true);

    subscribeOnce.mockReset().mockResolvedValue({ reason: "all-eose" });
    loadMoreSpaceFeed(sp(), "music", "shelf");
    await settle();
    expect(aboutMembers(asked())[0].filters[0].until).toBe(6_999);
    // Both have nothing older now: that is the end.
    expect(meta().hasMore).toBe(false);
  });

  it("a relay that ignores the page and repeats itself doesn't keep the feed going", async () => {
    switchSpaceChannel(sp(), "music", "shelf");
    for (const sub of opened()) sub.onEOSE?.({ reason: "all-eose", reached: 500 });
    store.dispatch(trackFeedTimestamp({ contextId, createdAt: 500 }));
    subscribeOnce.mockResolvedValue({ reason: "all-eose", reached: 500 });
    loadMoreSpaceFeed(sp(), "music", "shelf");
    await settle();
    expect(meta().hasMore).toBe(false);
  });

  it("says so when the space's relay couldn't be reached and nothing came", async () => {
    store.dispatch(trackFeedTimestamp({ contextId, createdAt: 500 }));
    subscribeOnce.mockImplementation(async ({ filters }) =>
      "authors" in filters[0] ? { reason: "all-eose", sentTo: 1 } : { reason: "timeout", sentTo: 0 },
    );
    loadMoreSpaceFeed(sp(), "music", "shelf");
    await settle();
    expect(meta()).toMatchObject({ hasMore: true, loadMoreError: "unreachable" });
  });

  it("forgets how far it got together with the feed", () => {
    switchSpaceChannel(sp(), "music", "shelf");
    for (const sub of opened()) sub.onEOSE?.({ reason: "all-eose", reached: 500 });
    expect(meta().reached).toEqual({ 0: 500, 1: 500 });
    store.dispatch(clearFeedMeta(contextId));
    expect(meta()).toBeUndefined();
  });
});
