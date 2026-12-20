import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const subs = vi.hoisted(() => ({ subscribe: vi.fn(), close: vi.fn() }));
const relays = vi.hoisted(() => ({
  subscribe: vi.fn(),
  closeSubscription: vi.fn(),
  getReadRelays: vi.fn((): Array<{ url: string }> => []),
  onReconnect: vi.fn(() => () => {}),
  isSessionDropped: vi.fn((_url: string) => false),
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: relays,
  INDEXER_URL_SET: new Set(["wss://purplepag.es"]),
  isIndexerSafe: () => false,
}));
vi.mock("@/lib/nostr/subscriptionManager", () => ({ subscriptionManager: subs }));
// The list sync has its own tests; here it only needs to start and stop.
const sync = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock("../../subscriptions/subscriptionSync", () => ({
  startSubscriptionSync: (pk: string) => {
    sync.start(pk);
    return sync.stop;
  },
}));
const threadSync = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock("../../subscriptions/threadSubsSync", () => ({
  startThreadSubsSync: (pk: string) => {
    threadSync.start(pk);
    return threadSync.stop;
  },
}));

import { store, resetAll } from "@/store";
import { login, logout } from "@/store/slices/identitySlice";
import { setActivitySeenAt, setSpaceNotifSettings, setThreadFollow, watchPubkey } from "@/store/slices/notificationSlice";
import { setSpaces } from "@/store/slices/spacesSlice";
import { addRelay } from "@/store/slices/relaysSlice";
import {
  activityFilters,
  feedStart,
  primeReleases,
  primedMark,
  startNotificationFeed as startFeed,
  threadFilters,
  unprimedAuthors,
  watchedFilters,
  FIRST_RUN_LOOKBACK_SEC,
  MAX_CATCH_UP_SEC,
  OVERLAP_SEC,
  WATCHED_AUTHORS_PER_FILTER,
} from "../notificationFeed";
import { feedWindowFor } from "../feedWindow";

const ME = "a".repeat(64);

/** Every feed a test starts is stopped after it, so none reacts to the next test's store. */
const running: Array<() => void> = [];
function startNotificationFeed(pubkey: string): () => void {
  const stop = startFeed(pubkey);
  running.push(stop);
  return stop;
}
const NOW = 1_800_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
  let n = 0;
  subs.subscribe.mockReset().mockImplementation(() => `sub-${++n}`);
  subs.close.mockReset();
  sync.start.mockReset();
  sync.stop.mockReset();
  threadSync.start.mockReset();
  threadSync.stop.mockReset();
  let r = 0;
  relays.subscribe.mockReset().mockImplementation(() => `rsub-${++r}`);
  relays.closeSubscription.mockReset();
  relays.getReadRelays.mockReset().mockReturnValue([]);
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
});

afterEach(() => {
  while (running.length) running.pop()!();
  vi.useRealTimers();
});

describe("feedStart", () => {
  it("on a device's first run looks back a little and lists it as read", () => {
    expect(feedStart(0, NOW)).toEqual({ floor: NOW - FIRST_RUN_LOOKBACK_SEC, firstRun: true });
  });

  it("starts just before the account's activity mark", () => {
    expect(feedStart(NOW - 3600, NOW)).toEqual({ floor: NOW - 3600 - OVERLAP_SEC, firstRun: false });
  });

  it("goes back no further than the catch-up limit after a long time away", () => {
    expect(feedStart(NOW - 365 * 86400, NOW).floor).toBe(NOW - MAX_CATCH_UP_SEC);
  });
});

describe("startNotificationFeed", () => {
  it("asks for what is addressed to the account and what lists quietly separately, from its mark", () => {
    store.dispatch(setActivitySeenAt(NOW - 100));
    startNotificationFeed(ME);

    expect(subs.subscribe).toHaveBeenCalledTimes(1);
    const { filters } = subs.subscribe.mock.calls[0][0];
    expect(filters).toEqual(activityFilters(ME, NOW - 100 - OVERLAP_SEC));
    expect(filters[0]).toMatchObject({ kinds: [1, 9735], "#p": [ME] });
    expect(filters[1]).toMatchObject({ kinds: [6, 7, 16], "#p": [ME] });
    expect(feedWindowFor(ME)).toEqual({ pubkey: ME, floor: NOW - 100 - OVERLAP_SEC, liveFrom: NOW, firstRun: false });
    expect(sync.start).toHaveBeenCalledWith(ME);
  });

  it("moves the activity mark to the session start once relays have sent what they hold", () => {
    startNotificationFeed(ME);
    subs.subscribe.mock.calls[0][0].onEOSE({ reason: "all-eose", sentTo: 2 });

    expect(store.getState().notifications.activitySeenAt).toBe(NOW - 60);
    expect(feedWindowFor(ME)?.caughtUp).toBe(true);
  });

  it("counts a wait that ran out as complete when every relay the request reached answered", () => {
    startNotificationFeed(ME);
    // A third relay was down: it never got the request.
    subs.subscribe.mock.calls[0][0].onEOSE({ reason: "timeout", sentTo: 2, silent: 0 });
    expect(store.getState().notifications.activitySeenAt).toBe(NOW - 60);
    expect(subs.subscribe.mock.calls[0][0].timeoutMs).toBe(20_000);
  });

  it.each([
    [{ reason: "timeout", sentTo: 2 }],
    [{ reason: "timeout", sentTo: 2, silent: 1 }],
    [{ reason: "no-relays", sentTo: 0 }],
    [{ reason: "all-eose", sentTo: 0 }],
  ])("leaves the mark where it was after an incomplete answer (%o)", (info) => {
    store.dispatch(setActivitySeenAt(NOW - 100));
    startNotificationFeed(ME);
    subs.subscribe.mock.calls[0][0].onEOSE(info);

    expect(store.getState().notifications.activitySeenAt).toBe(NOW - 100);
    expect(feedWindowFor(ME)?.caughtUp).toBeFalsy();
  });

  it("with people subscribed to, waits for both subscriptions before moving the mark", () => {
    store.dispatch(watchPubkey({ pubkey: "b".repeat(64), at: NOW - 50 }));
    startNotificationFeed(ME);
    expect(subs.subscribe).toHaveBeenCalledTimes(2);
    const watchedCall = subs.subscribe.mock.calls[1][0];
    expect(watchedCall.filters[0]).toMatchObject({ kinds: [1, 31683, 33123], authors: ["b".repeat(64)] });

    subs.subscribe.mock.calls[0][0].onEOSE({ reason: "all-eose" });
    expect(store.getState().notifications.activitySeenAt).toBe(0);
    watchedCall.onEOSE({ reason: "all-eose" });
    expect(store.getState().notifications.activitySeenAt).toBe(NOW - 60);
  });

  it("asks again when someone is added, and the new subscription's answer still counts", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(NOW * 1000);
    store.dispatch(watchPubkey({ pubkey: "b".repeat(64), at: NOW - 50 }));
    startNotificationFeed(ME);
    store.dispatch(watchPubkey({ pubkey: "c".repeat(64), at: NOW }));
    vi.advanceTimersByTime(1_000);

    expect(subs.close).toHaveBeenCalledWith("sub-2");
    const again = subs.subscribe.mock.calls[2][0];
    expect(again.filters[0].authors).toEqual(["b".repeat(64), "c".repeat(64)]);
    subs.subscribe.mock.calls[0][0].onEOSE({ reason: "all-eose" });
    again.onEOSE({ reason: "all-eose" });
    expect(store.getState().notifications.activitySeenAt).toBe(NOW - 60);
  });

  it("asks for replies in the threads followed, and waits for that answer too", () => {
    const ROOT = "d".repeat(64);
    store.dispatch(setThreadFollow({ rootId: ROOT, on: true, at: NOW - 30 }));
    startNotificationFeed(ME);
    expect(subs.subscribe).toHaveBeenCalledTimes(2); // no people: answered at once
    const threads = subs.subscribe.mock.calls[1][0];
    expect(threads.filters).toEqual([{ kinds: [1], "#e": [ROOT], since: NOW - 30, limit: 200 }]);
    expect(threadSync.start).toHaveBeenCalledWith(ME);

    subs.subscribe.mock.calls[0][0].onEOSE({ reason: "all-eose" });
    expect(store.getState().notifications.activitySeenAt).toBe(0);
    threads.onEOSE({ reason: "all-eose" });
    expect(store.getState().notifications.activitySeenAt).toBe(NOW - 60);
  });

  it("asks again when a thread is unfollowed, and not when nothing followed changed", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(NOW * 1000);
    const ROOT = "d".repeat(64);
    store.dispatch(setThreadFollow({ rootId: ROOT, on: true, at: NOW - 30 }));
    startNotificationFeed(ME);
    // An unfollow of a thread never followed changes no key.
    store.dispatch(setThreadFollow({ rootId: "e".repeat(64), on: false, at: NOW }));
    vi.advanceTimersByTime(1_000);
    expect(subs.subscribe).toHaveBeenCalledTimes(2);

    store.dispatch(setThreadFollow({ rootId: ROOT, on: false, at: NOW }));
    vi.advanceTimersByTime(1_000);
    expect(subs.close).toHaveBeenCalledWith("sub-2");
    expect(subs.subscribe).toHaveBeenCalledTimes(2); // nothing left to ask for
  });

  describe("a relay that connects after the feed started", () => {
    const connect = (...urls: string[]) => {
      relays.getReadRelays.mockReturnValue(urls.map((url) => ({ url })));
      const url = urls[urls.length - 1];
      store.dispatch(addRelay({ url, status: "connected", mode: "read+write", latencyMs: 0, eventCount: 0 }));
    };
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
      vi.setSystemTime(NOW * 1000);
    });

    it("is asked too: a start with no network still catches up once relays connect", () => {
      store.dispatch(setActivitySeenAt(NOW - 100));
      startNotificationFeed(ME);
      subs.subscribe.mock.calls[0][0].onEOSE({ reason: "no-relays", sentTo: 0 });
      expect(store.getState().notifications.activitySeenAt).toBe(NOW - 100);

      connect("wss://one.example");
      connect("wss://one.example", "wss://two.example");
      expect(subs.subscribe).toHaveBeenCalledTimes(1); // waits for relays to settle
      vi.advanceTimersByTime(3_000);

      expect(subs.close).toHaveBeenCalledWith("sub-1");
      expect(subs.subscribe).toHaveBeenCalledTimes(2);
      const again = subs.subscribe.mock.calls[1][0];
      expect(again.filters).toEqual(activityFilters(ME, NOW - 100 - OVERLAP_SEC));
      again.onEOSE({ reason: "all-eose", sentTo: 2 });
      expect(store.getState().notifications.activitySeenAt).toBe(NOW - 60);
    });

    it("opens every standing subscription again, and counts each one's answer once", () => {
      relays.getReadRelays.mockReturnValue([{ url: "wss://one.example" }]);
      store.dispatch(watchPubkey({ pubkey: "b".repeat(64), at: NOW - 50 }));
      store.dispatch({ type: "notifications/markReleasesSeen", payload: [primedMark("b".repeat(64))] });
      startNotificationFeed(ME);
      expect(subs.subscribe).toHaveBeenCalledTimes(2);
      subs.subscribe.mock.calls[0][0].onEOSE({ reason: "all-eose", sentTo: 1 });

      connect("wss://one.example", "wss://late.example");
      vi.advanceTimersByTime(3_000);
      expect(subs.close).toHaveBeenCalledWith("sub-1");
      expect(subs.close).toHaveBeenCalledWith("sub-2");
      expect(subs.subscribe).toHaveBeenCalledTimes(4);

      // The activity answer counted before; a second one does not stand in for the people's.
      subs.subscribe.mock.calls[2][0].onEOSE({ reason: "all-eose", sentTo: 2 });
      expect(store.getState().notifications.activitySeenAt).toBe(0);
      subs.subscribe.mock.calls[3][0].onEOSE({ reason: "all-eose", sentTo: 2 });
      expect(store.getState().notifications.activitySeenAt).toBe(NOW - 60);
    });

    it("asks nothing again for a relay the subscriptions were already sent to, or for an indexer", () => {
      relays.getReadRelays.mockReturnValue([{ url: "wss://one.example" }]);
      startNotificationFeed(ME);
      connect("wss://one.example"); // a reconnect: the relay manager sends it the open subscriptions itself
      connect("wss://one.example", "wss://purplepag.es");
      vi.advanceTimersByTime(3_000);
      expect(subs.subscribe).toHaveBeenCalledTimes(1);
    });

    it("primes people once there is a relay to ask", () => {
      const ADA = "b".repeat(64);
      store.dispatch(watchPubkey({ pubkey: ADA, at: NOW - 50 }));
      startNotificationFeed(ME);
      expect(relays.subscribe).not.toHaveBeenCalled();

      connect("wss://one.example");
      vi.advanceTimersByTime(3_000);
      expect(relays.subscribe).toHaveBeenCalledTimes(1);
      expect(relays.subscribe.mock.calls[0][0].filters).toEqual([{ kinds: [31683, 33123], authors: [ADA], limit: 500 }]);
    });

    it("is not asked once the feed stopped", () => {
      const stop = startNotificationFeed(ME);
      connect("wss://one.example");
      stop();
      vi.advanceTimersByTime(3_000);
      expect(subs.subscribe).toHaveBeenCalledTimes(1);
    });
  });

  it("stops: closes the subscriptions and the window, stops the sync, and ignores a late answer", () => {
    store.dispatch(watchPubkey({ pubkey: "b".repeat(64), at: NOW - 50 }));
    const stop = startNotificationFeed(ME);
    stop();

    expect(subs.close).toHaveBeenCalledWith("sub-1");
    expect(subs.close).toHaveBeenCalledWith("sub-2");
    expect(sync.stop).toHaveBeenCalled();
    expect(threadSync.stop).toHaveBeenCalled();
    expect(feedWindowFor(ME)).toBeNull();
    subs.subscribe.mock.calls[0][0].onEOSE({ reason: "all-eose" });
    subs.subscribe.mock.calls[1][0].onEOSE({ reason: "all-eose" });
    expect(store.getState().notifications.activitySeenAt).toBe(0);
  });

  it("does nothing for an account that is no longer signed in", () => {
    store.dispatch(logout());
    const stop = startNotificationFeed(ME);

    expect(subs.subscribe).not.toHaveBeenCalled();
    expect(feedWindowFor(ME)).toBeNull();
    expect(() => stop()).not.toThrow();
  });
});

describe("watchedFilters", () => {
  it("asks each person from when they were subscribed to, never before the window", () => {
    const watched = { ["b".repeat(64)]: { since: NOW - 10 }, ["c".repeat(64)]: { since: NOW - 5 } };
    expect(watchedFilters(watched, NOW - 100)).toEqual([
      { kinds: [1, 31683, 33123], authors: ["b".repeat(64), "c".repeat(64)], since: NOW - 10, limit: 200 },
    ]);
    expect(watchedFilters({ ["b".repeat(64)]: { since: 0 } }, NOW - 100)[0].since).toBe(NOW - 100);
  });

  it("splits a long list into filters of a bounded size", () => {
    const watched: Record<string, { since: number }> = {};
    for (let i = 0; i < WATCHED_AUTHORS_PER_FILTER + 3; i++) watched[i.toString(16).padStart(64, "0")] = { since: 1 };
    const filters = watchedFilters(watched, 0);
    expect(filters.map((f) => f.authors?.length)).toEqual([WATCHED_AUTHORS_PER_FILTER, 3]);
  });
});

describe("threadFilters", () => {
  it("asks each thread from when it was followed, never before the window, and skips unfollowed ones", () => {
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    expect(threadFilters({ [a]: NOW - 10, [b]: -(NOW - 5) }, NOW - 100)).toEqual([
      { kinds: [1], "#e": [a], since: NOW - 10, limit: 200 },
    ]);
    expect(threadFilters({ [a]: 5 }, NOW - 100)[0].since).toBe(NOW - 100);
    expect(threadFilters({}, 0)).toEqual([]);
  });
});

describe("priming the releases of people subscribed to", () => {
  const ADA = "b".repeat(64);
  const BO = "c".repeat(64);
  type Opts = { filters: Array<Record<string, unknown>>; onEvent: (e: unknown, r: string) => void; onEOSE: (id: string, r: string) => void };
  const lastPrime = () => relays.subscribe.mock.calls[relays.subscribe.mock.calls.length - 1][0] as Opts;
  const release = (pubkey: string, kind: number, d: string, created_at = 1) => ({
    id: `${d}-${created_at}`,
    pubkey,
    kind,
    created_at,
    tags: [["d", d]],
    content: "",
    sig: "",
  });
  const seen = () => store.getState().notifications.releasesSeen;
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  beforeEach(() => {
    store.dispatch(watchPubkey({ pubkey: ADA, at: 100 }));
    store.dispatch(watchPubkey({ pubkey: BO, at: 100 }));
  });

  it("asks only for people never fully primed", () => {
    expect(unprimedAuthors([ADA, BO], { [primedMark(ADA)]: true, [`31683:${BO}:x`]: true })).toEqual([BO]);
  });

  it("remembers what came from before the subscription once every relay answered, announcing nothing", async () => {
    relays.getReadRelays.mockReturnValue([{ url: "wss://one.example" }, { url: "wss://two.example/" }]);
    primeReleases([ADA]);
    const opts = lastPrime();
    expect(opts.filters).toEqual([{ kinds: [31683, 33123], authors: [ADA], limit: 500 }]);
    opts.onEvent(release(ADA, 31683, "s1"), "wss://one.example");
    opts.onEvent(release(ADA, 31683, "edited-since", 150), "wss://one.example");
    opts.onEvent(release(BO, 31683, "not-asked"), "wss://one.example");
    opts.onEOSE("x", "wss://one.example");
    await flush();
    expect(seen()).toEqual({});
    opts.onEvent(release(ADA, 33123, "lp"), "wss://two.example");
    opts.onEOSE("x", "wss://two.example");
    await flush();
    expect(relays.closeSubscription).toHaveBeenCalledWith("rsub-1");
    // Done only once a page comes back empty: a relay may cap pages short.
    expect(seen()).toEqual({});
    const next = lastPrime();
    expect(next.filters[0]).toMatchObject({ until: 0 });
    next.onEOSE("x", "wss://one.example");
    next.onEOSE("x", "wss://two.example");
    await flush();

    expect(seen()).toEqual({ [`31683:${ADA}:s1`]: true, [`33123:${ADA}:lp`]: true, [primedMark(ADA)]: true });
    expect(store.getState().notifications.notifications).toHaveLength(0);
  });

  it("pages through a large catalogue", async () => {
    relays.getReadRelays.mockReturnValue([{ url: "wss://one.example" }]);
    primeReleases([ADA]);
    const first = lastPrime();
    for (let i = 0; i < 500; i++) first.onEvent(release(ADA, 31683, `t${i}`, 50 + (i % 40)), "wss://one.example");
    first.onEOSE("x", "wss://one.example");
    await flush();
    const second = lastPrime();
    expect(second.filters[0]).toMatchObject({ until: 49 });
    second.onEvent(release(ADA, 31683, "oldest", 10), "wss://one.example");
    second.onEOSE("x", "wss://one.example");
    await flush();
    lastPrime().onEOSE("x", "wss://one.example"); // the empty page that ends it
    await flush();
    expect(Object.keys(seen())).toHaveLength(502);
    expect(seen()[primedMark(ADA)]).toBe(true);
  });

  it("waits only on relays that are sent the request: not an indexer, not one given up on this session", async () => {
    relays.isSessionDropped.mockImplementation((url) => url === "wss://dropped.example");
    relays.getReadRelays.mockReturnValue([
      { url: "wss://one.example" },
      { url: "wss://purplepag.es" },
      { url: "wss://dropped.example" },
    ]);
    primeReleases([ADA]);
    const first = lastPrime() as Opts & { relayUrls: string[] };
    expect(first.relayUrls).toEqual(["wss://one.example"]);
    first.onEvent(release(ADA, 31683, "s1"), "wss://one.example");
    first.onEOSE("x", "wss://one.example");
    await flush();
    lastPrime().onEOSE("x", "wss://one.example"); // the empty page that ends it
    await flush();
    expect(seen()).toEqual({ [`31683:${ADA}:s1`]: true, [primedMark(ADA)]: true });
    relays.isSessionDropped.mockImplementation(() => false);
  });

  it("with no relay that would be asked, asks nothing and counts nobody as primed", async () => {
    relays.getReadRelays.mockReturnValue([{ url: "wss://purplepag.es" }]);
    const before = relays.subscribe.mock.calls.length;
    primeReleases([ADA]);
    await flush();
    expect(relays.subscribe.mock.calls.length).toBe(before);
    expect(seen()).toEqual({});
  });

  it("remembers the newest releases last, so the memory lets go of the oldest first", async () => {
    relays.getReadRelays.mockReturnValue([{ url: "wss://one.example" }]);
    primeReleases([ADA]);
    const first = lastPrime();
    first.onEvent(release(ADA, 31683, "newest", 90), "wss://one.example");
    first.onEvent(release(ADA, 31683, "middle", 50), "wss://one.example");
    first.onEvent(release(ADA, 31683, "oldest", 10), "wss://one.example");
    first.onEOSE("x", "wss://one.example");
    await flush();
    lastPrime().onEOSE("x", "wss://one.example");
    await flush();
    expect(Object.keys(seen())).toEqual([
      `31683:${ADA}:oldest`,
      `31683:${ADA}:middle`,
      `31683:${ADA}:newest`,
      primedMark(ADA),
    ]);
  });

  it("keeps what came when a relay stays silent but does not count the person as primed; writes nothing once stopped", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    relays.getReadRelays.mockReturnValue([{ url: "wss://one.example" }, { url: "wss://silent.example" }]);
    primeReleases([ADA]);
    lastPrime().onEvent(release(ADA, 31683, "s1"), "wss://one.example");
    lastPrime().onEOSE("x", "wss://one.example");
    vi.advanceTimersByTime(10_000);
    await flush();
    expect(Object.keys(seen())).toEqual([`31683:${ADA}:s1`]);

    const stop = primeReleases([BO]);
    lastPrime().onEvent(release(BO, 31683, "s2"), "wss://one.example");
    stop();
    vi.advanceTimersByTime(10_000);
    await flush();
    expect(Object.keys(seen())).toEqual([`31683:${ADA}:s1`]);
  });

  it("the feed primes people at the start and when someone is added", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(NOW * 1000);
    store.dispatch({ type: "notifications/unwatchPubkey", payload: { pubkey: BO, at: 200 } });
    relays.getReadRelays.mockReturnValue([{ url: "wss://one.example" }]);
    startNotificationFeed(ME);
    expect(relays.subscribe).toHaveBeenCalledTimes(1);
    expect(lastPrime().filters).toEqual([{ kinds: [31683, 33123], authors: [ADA], limit: 500 }]);

    store.dispatch(watchPubkey({ pubkey: BO, at: NOW }));
    vi.advanceTimersByTime(1_000);
    expect(relays.subscribe).toHaveBeenCalledTimes(2);
    expect(lastPrime().filters).toEqual([{ kinds: [31683, 33123], authors: [BO], limit: 500 }]);
  });
});

describe("priming spaces set to all", () => {
  const SPACE_A = "space-a";
  const SPACE_B = "space-b";
  const spaceOf = (id: string) => ({
    id,
    name: id,
    hostRelay: `wss://${id}.example`,
    mode: "read-write" as const,
    isPrivate: false,
    adminPubkeys: [],
    memberPubkeys: [ME],
    feedPubkeys: [],
    creatorPubkey: ME,
    createdAt: 0,
    spaceType: "platform" as const,
  });
  const allMode = (spaceId: string) =>
    setSpaceNotifSettings({ spaceId, settings: { mode: "all", suppressEveryone: false, suppressRoleMentions: false } });
  const primedHosts = () =>
    relays.subscribe.mock.calls
      .map((c) => c[0] as { filters: Array<Record<string, unknown>>; relayUrls?: string[] })
      .filter((o) => o.filters.some((f) => Array.isArray(f["#h"])))
      .map((o) => o.relayUrls?.[0]);

  it("primes the spaces set to all at the start, and one set to all later", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW * 1000);
    store.dispatch(setSpaces([spaceOf(SPACE_A), spaceOf(SPACE_B)]));
    store.dispatch(allMode(SPACE_A));
    startNotificationFeed(ME);
    expect(primedHosts()).toEqual(["wss://space-a.example"]);

    store.dispatch(allMode(SPACE_B));
    vi.advanceTimersByTime(1_000);
    expect(primedHosts()).toEqual(["wss://space-a.example", "wss://space-b.example"]);
  });
});
