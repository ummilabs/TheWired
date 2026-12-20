import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "@/types/nostr";
import type { Space, SpaceChannel } from "@/types/space";

vi.mock("@/features/notifications/osNotify", () => ({ showOsNotification: vi.fn() }));
const profiles = vi.hoisted(() => ({ getCached: vi.fn(() => null) }));
vi.mock("@/lib/nostr/profileCache", () => ({ profileCache: profiles }));
type SubOpts = {
  filters: Array<Record<string, unknown>>;
  relayUrls: string[];
  onEvent: (e: unknown, relay: string) => void;
  onEOSE: (id: string, relay: string) => void;
};
const relays = vi.hoisted(() => {
  let n = 0;
  return {
    subscribe: vi.fn((_opts: unknown) => `rsub-${++n}`),
    closeSubscription: vi.fn(),
    onReconnect: vi.fn(() => () => {}),
    getReadRelays: vi.fn(() => []),
    isSessionDropped: vi.fn(() => false),
  };
});
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: relays,
  INDEXER_URL_SET: new Set<string>(),
  isIndexerSafe: () => false,
}));

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { setSpaces, setChannels } from "@/store/slices/spacesSlice";
import {
  markSpacePostsSeen,
  restoreNotificationState,
  setChannelNotifMode,
  setSpaceMute,
  setSpaceNotifSettings,
} from "@/store/slices/notificationSlice";
import { openFeedWindow, closeFeedWindow } from "../feedWindow";
import { evaluateActivityEvent, resetActivity } from "../activityNotifications";
import { primeSpacePosts, primeSpacesThatListPosts, stopSpacePrimes } from "../spacePrime";

const ME = getPublicKey(generateSecretKey());
const ADA_SK = generateSecretKey();
const ADA = getPublicKey(ADA_SK);
const NOW = 1_800_000_000;
const SPACE = "space-one";
const HOST = "wss://host.example";

const space: Space = {
  id: SPACE,
  name: "Studio",
  hostRelay: HOST,
  mode: "read-write",
  isPrivate: false,
  adminPubkeys: [ADA],
  memberPubkeys: [ME, ADA],
  feedPubkeys: [],
  creatorPubkey: ADA,
  createdAt: 0,
  spaceType: "platform",
};
const music: SpaceChannel = {
  id: "music",
  spaceId: SPACE,
  type: "music",
  label: "#music",
  position: 0,
  isDefault: false,
  adminOnly: false,
  slowModeSeconds: 0,
  feedMode: "all",
};

const track = (d: string, at: number, tags: string[][] = [["h", SPACE]]): NostrEvent =>
  finalizeEvent({ kind: 31683, created_at: at, content: "", tags: [["d", d], ["title", d], ...tags] }, ADA_SK) as unknown as NostrEvent;

const lastSub = () => relays.subscribe.mock.calls[relays.subscribe.mock.calls.length - 1][0] as unknown as SubOpts;
const posts = () => store.getState().notifications.notifications.filter((n) => n.type === "space_post");
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const setMode = (mode: "all" | "mentions") =>
  store.dispatch(
    setSpaceNotifSettings({ spaceId: SPACE, settings: { mode, suppressEveryone: false, suppressRoleMentions: false } }),
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(NOW * 1000);
  relays.subscribe.mockClear();
  relays.closeSubscription.mockClear();
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
  store.dispatch(setSpaces([space]));
  store.dispatch(setChannels({ spaceId: SPACE, channels: [music] }));
  setMode("all");
  stopSpacePrimes();
  resetActivity();
  openFeedWindow({ pubkey: ME, floor: NOW - 3600, liveFrom: NOW - 10, firstRun: false });
});

afterEach(() => {
  stopSpacePrimes();
  closeFeedWindow(ME);
  vi.useRealTimers();
});

const answer = async (events: NostrEvent[] = []) => {
  const sub = lastSub();
  for (const e of events) sub.onEvent(e, HOST);
  sub.onEOSE("x", HOST);
  await flush();
};
const postsOf = (spaceId = SPACE) => store.getState().notifications.spacePostsSeen[spaceId]?.posts ?? {};

describe("priming a space with a music channel set to all", () => {
  it("asks only such spaces, for their music, on their host, once while set so", () => {
    setMode("mentions");
    store.dispatch(setChannels({ spaceId: SPACE, channels: [music, { ...music, id: "general", type: "chat" }] }));
    store.dispatch(setChannelNotifMode({ channelId: `${SPACE}:general`, mode: "all" })); // a chat channel
    primeSpacesThatListPosts();
    expect(relays.subscribe).not.toHaveBeenCalled();

    store.dispatch(setChannelNotifMode({ channelId: `${SPACE}:music`, mode: "all" }));
    primeSpacesThatListPosts();
    primeSpacesThatListPosts();
    expect(relays.subscribe).toHaveBeenCalledTimes(1);
    expect(lastSub().filters).toEqual([{ kinds: [31683, 33123], "#h": [SPACE], limit: 500 }]);
    expect(lastSub().relayUrls).toEqual([HOST]);
  });

  it("a muted space is not asked", () => {
    store.dispatch(setSpaceMute({ spaceId: SPACE, mute: { muted: true } }));
    primeSpacesThatListPosts();
    expect(relays.subscribe).not.toHaveBeenCalled();
  });

  it("remembers what the space held before it started, paging until a page comes back empty", async () => {
    primeSpacePosts(SPACE, HOST);
    const page = Array.from({ length: 300 }, (_, i) => track(`t${i}`, NOW - 1000 - i)); // a relay that caps at 300
    await answer(page);
    expect(lastSub().filters[0]).toMatchObject({ until: NOW - 1000 - 299 - 1 });
    await answer([
      track("oldest", NOW - 9000),
      track("after-start", NOW + 1), // cannot be told from a new post
      track("elsewhere", NOW - 9000, [["h", "other-space"]]),
    ]);
    expect(store.getState().notifications.spacePostsSeen[SPACE]?.primedAt).toBeUndefined();
    await answer([]);

    expect(Object.keys(postsOf())).toHaveLength(301);
    expect(postsOf()).toHaveProperty(`31683:${ADA}:oldest`);
    expect(postsOf()).not.toHaveProperty(`31683:${ADA}:after-start`);
    expect(postsOf()).not.toHaveProperty(`31683:${ADA}:elsewhere`);
    expect(store.getState().notifications.spacePostsSeen[SPACE].primedAt).toBe(NOW);
  });

  it("later, and after being set back to all, it asks only from shortly before its last complete prime", async () => {
    primeSpacePosts(SPACE, HOST);
    await answer([]);
    expect(store.getState().notifications.spacePostsSeen[SPACE].primedAt).toBe(NOW);

    setMode("mentions");
    primeSpacesThatListPosts();
    vi.setSystemTime((NOW + 3600) * 1000);
    setMode("all");
    primeSpacesThatListPosts();
    expect(relays.subscribe).toHaveBeenCalledTimes(2);
    expect(lastSub().filters[0]).toMatchObject({ since: NOW - 600 });
  });

  it("a live post waits for the prime: an edit of a track it knew is not listed, a new track is", async () => {
    primeSpacePosts(SPACE, HOST);
    evaluateActivityEvent(track("old", NOW)); // an edit of an old track, met live
    evaluateActivityEvent(track("fresh", NOW));
    expect(posts()).toHaveLength(0);

    await answer([track("old", NOW - 86_400)]); // the version the host still held
    expect(posts()).toHaveLength(0);
    await answer([]);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toBe("fresh");
  });

  it("a track that carries published_at does not wait for the prime", () => {
    primeSpacePosts(SPACE, HOST);
    evaluateActivityEvent(track("tagged-new", NOW, [["h", SPACE], ["published_at", String(NOW)]]));
    evaluateActivityEvent(track("tagged-edit", NOW, [["h", SPACE], ["published_at", String(NOW - 86_400)]]));
    expect(posts().map((n) => n.body)).toEqual(["tagged-new"]);
  });

  it("a host that does not answer: what came is kept and the waiting posts are judged", async () => {
    primeSpacePosts(SPACE, HOST);
    lastSub().onEvent(track("old", NOW - 86_400), HOST);
    evaluateActivityEvent(track("fresh", NOW));
    vi.advanceTimersByTime(10_000);
    await flush();
    expect(postsOf()).toHaveProperty(`31683:${ADA}:old`);
    expect(store.getState().notifications.spacePostsSeen[SPACE].primedAt).toBeUndefined();
    expect(posts()).toHaveLength(1);
  });

  it("writes what it found oldest first, so the newest tracks are the last to go", async () => {
    primeSpacePosts(SPACE, HOST);
    await answer([track("newest", NOW - 100), track("middle", NOW - 200)]);
    await answer([track("oldest", NOW - 300)]);
    await answer([]);
    expect(Object.keys(postsOf())).toEqual([`31683:${ADA}:oldest`, `31683:${ADA}:middle`, `31683:${ADA}:newest`]);
  });

  it("a prime that runs out of pages still counts, with every page answered", async () => {
    primeSpacePosts(SPACE, HOST);
    for (let page = 0; page < 6; page++) await answer([track(`p${page}`, NOW - 100 - page)]);
    expect(relays.subscribe).toHaveBeenCalledTimes(6);
    expect(store.getState().notifications.spacePostsSeen[SPACE].primedAt).toBe(NOW);
  });

  it("a music post for a space not asked since its mute ran out primes it first, then is judged", async () => {
    primeSpacePosts(SPACE, HOST);
    await answer([]);
    store.dispatch(setSpaceMute({ spaceId: SPACE, mute: { muted: true, muteUntil: (NOW + 60) * 1000 } }));
    primeSpacesThatListPosts(); // muted: forgotten, so it is asked again later
    vi.setSystemTime((NOW + 120) * 1000);

    evaluateActivityEvent(track("old", NOW + 120)); // edited after the mute ran out
    expect(relays.subscribe).toHaveBeenCalledTimes(2);
    expect(lastSub().filters[0]).toMatchObject({ since: NOW - 600 });
    await answer([track("old", NOW + 30)]); // posted while muted
    await answer([]);
    expect(posts()).toHaveLength(0);
  });

  it("stopping (sign-out) drops the waiting posts and remembers nothing more", async () => {
    primeSpacePosts(SPACE, HOST);
    const sub = lastSub();
    evaluateActivityEvent(track("fresh", NOW));
    stopSpacePrimes();
    sub.onEvent(track("old", NOW - 86_400), HOST);
    sub.onEOSE("x", HOST);
    await flush();
    expect(posts()).toHaveLength(0);
    expect(postsOf()).not.toHaveProperty(`31683:${ADA}:old`);
    expect(relays.closeSubscription).toHaveBeenCalled();
  });
});

describe("the space-post memory", () => {
  const addresses = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `31683:${ADA}:${prefix}${i}`);

  it("is capped per space, so a big space pushes no other space's posts out", () => {
    store.dispatch(markSpacePostsSeen({ spaceId: "a", addresses: addresses("a", 3000) }));
    store.dispatch(markSpacePostsSeen({ spaceId: "b", addresses: addresses("b", 3500) }));
    expect(Object.keys(postsOf("a"))).toHaveLength(3000);
    expect(Object.keys(postsOf("b"))).toHaveLength(3000);
    expect(postsOf("b")).not.toHaveProperty(`31683:${ADA}:b0`);
  });

  it("a post met again moves to the newest end, so it is the last to go", () => {
    store.dispatch(markSpacePostsSeen({ spaceId: "a", addresses: addresses("a", 3000) }));
    store.dispatch(markSpacePostsSeen({ spaceId: "a", addresses: [`31683:${ADA}:a0`] }));
    store.dispatch(markSpacePostsSeen({ spaceId: "a", addresses: [`31683:${ADA}:new`] }));
    expect(postsOf("a")).toHaveProperty(`31683:${ADA}:a0`);
    expect(postsOf("a")).not.toHaveProperty(`31683:${ADA}:a1`);
  });

  it("restores a saved memory under the live one and drops what is malformed", () => {
    store.dispatch(markSpacePostsSeen({ spaceId: "a", addresses: ["live"], primedAt: 5 }));
    store.dispatch(
      restoreNotificationState({
        spacePostsSeen: {
          a: { posts: { saved: true }, primedAt: 9 },
          b: { posts: { other: true } },
          bad: "nope",
        } as never,
      }),
    );
    expect(Object.keys(postsOf("a"))).toEqual(["saved", "live"]);
    expect(store.getState().notifications.spacePostsSeen.a.primedAt).toBe(9);
    expect(postsOf("b")).toEqual({ other: true });
    expect(store.getState().notifications.spacePostsSeen).not.toHaveProperty("bad");
  });
});
