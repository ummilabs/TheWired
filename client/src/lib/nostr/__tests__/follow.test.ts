/**
 * Follows and unfollows against a fake relay layer (real signatures). The
 * list is shared with every other Nostr app, and a name that is missing from
 * the newest copy is somebody the person no longer follows: whatever others
 * saved in it has to survive a change made here, and nothing may be published
 * when the list could not be read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

type Ev = { id: string; pubkey: string; kind: number; tags: string[][]; content: string; created_at: number; sig: string };

const h = vi.hoisted(() => ({
  /** What every relay holds, unless `relayCfg` says otherwise. */
  relayEvents: [] as Ev[],
  relayCfg: {} as Record<string, { answer?: boolean; events?: Ev[] }>,
  /** Relays accept publishes. */
  accept: true,
  published: [] as Ev[],
  /** The relays each of them went to. */
  sentTo: [] as string[][],
  sk: new Uint8Array(32) as Uint8Array,
  pk: "",
  /** What IndexedDB holds for the account. */
  kept: {} as Record<string, unknown>,
  /** The signer's answer to each request. */
  sign: async (): Promise<boolean> => true,
}));

vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("@/lib/nostr/constants", () => ({
  APP_RELAY: "wss://app.test",
  BOOTSTRAP_RELAYS: ["wss://app.test", "wss://default.test"],
  INDEXER_RELAYS: ["wss://index-1.test", "wss://index-2.test"],
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  INDEXER_URL_SET: new Set(["wss://index-1.test", "wss://index-2.test"]),
  relayManager: {
    getAllConnections: () => new Map(),
    getWriteRelays: () => [],
    closeSubscription: () => {},
    subscribe: (opts: {
      filters: Array<{ kinds?: number[]; authors?: string[] }>;
      relayUrls: string[];
      onEvent: (e: Ev, url: string) => void;
      onEOSE?: (subId: string, url: string) => void;
    }) => {
      const [filter] = opts.filters;
      for (const url of opts.relayUrls) {
        const cfg = h.relayCfg[url] ?? {};
        queueMicrotask(() => {
          if (cfg.answer === false) return;
          for (const e of cfg.events ?? h.relayEvents) {
            if (filter.kinds?.includes(e.kind) && filter.authors?.includes(e.pubkey)) opts.onEvent(e, url);
          }
          opts.onEOSE?.("sub", url);
        });
      }
      return "sub";
    },
    publishWithConfirmation: async (event: Ev, targets: string[] = []) => {
      h.published.push(event);
      h.sentTo.push(targets);
      if (h.accept) h.relayEvents = [event];
      return targets.map((relayUrl) => ({ relayUrl, success: h.accept, message: "" }));
    },
  },
}));
vi.mock("@/lib/nostr/publish", () => ({
  signWithAccount: async (unsigned: Parameters<typeof finalizeEvent>[0]) => {
    const { sk } = h;
    if (!(await h.sign())) throw new Error("User rejected");
    return finalizeEvent(unsigned, sk);
  },
}));
vi.mock("@/lib/db/userStateStore", () => ({
  saveUserState: async (key: string, data: unknown) => {
    h.kept[key] = data;
  },
  getUserState: async (key: string) => h.kept[key],
  getActivePubkey: () => h.pk,
}));

import { store } from "@/store";
import { login, setFollowList, setRelayList } from "@/store/slices/identitySlice";
import { addFriendRequest, applyRemoveWrap, removeFriend } from "@/store/slices/friendRequestSlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { followUser, takeFollowList, unfollowUser } from "../follow";
import "../followListWrite"; // loaded up front, so no test waits for the chunk
import { __forgetOwnListsForTest } from "../ownLists";

const ANA = "a".repeat(64);
const BEN = "b".repeat(64);
const CAT = "c".repeat(64);
const DAN = "d".repeat(64);

function followList(tags: string[][], created_at = 500, content = ""): Ev {
  return finalizeEvent({ kind: 3, created_at, tags, content }, h.sk) as Ev;
}

/** The relays hold `list`, and the login has read it. */
function loggedInWith(list: Ev): void {
  h.relayEvents = [list];
  takeFollowList(list as never, h.pk);
}

function ownRelays(...urls: string[]): void {
  store.dispatch(setRelayList({ entries: urls.map((url) => ({ url, mode: "read+write" as const })), createdAt: 1 }));
}

/** A signer that asks the person: every request waits here for its answer. */
function askingSigner(): Array<(yes: boolean) => void> {
  const requests: Array<(yes: boolean) => void> = [];
  h.sign = () => new Promise((answer) => requests.push(answer));
  return requests;
}

const shown = () => store.getState().identity.followList;
const told = () => store.getState().notifications.notifications;
const p = (...keys: string[]) => keys.map((key) => ["p", key]);

beforeEach(() => {
  h.sk = generateSecretKey();
  h.pk = getPublicKey(h.sk);
  Object.assign(h, { relayEvents: [], relayCfg: {}, accept: true, published: [], sentTo: [], kept: {}, sign: async () => true });
  __forgetOwnListsForTest();
  store.dispatch({ type: "store/RESET_ALL" });
  store.dispatch(login({ pubkey: h.pk, signerType: "nip07" }));
  // The login looked for a relay list and found none.
  store.dispatch(setRelayList({ entries: [], createdAt: 1 }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a change made here keeps what other apps saved", () => {
  const theirs = [
    ["p", BEN, "wss://hint.example", "ben"],
    ["t", "nostr"],
    ["p", CAT, "", "the cat"],
    ["a", `34550:${DAN}:cooks`, "wss://community.example"],
    ["e", "7".repeat(64)],
  ];
  const content = '{"wss://old.example":{"read":true,"write":true}}';

  it("a follow adds one tag: relay hints, pet names, other tags, the content and the order stay", async () => {
    loggedInWith(followList(theirs, 900, content));
    expect(await followUser(ANA)).toBe(true);
    expect(h.published).toHaveLength(1);
    expect(h.published[0].tags).toEqual([...theirs, ["p", ANA]]);
    expect(h.published[0].content).toBe(content);
    expect(h.published[0].created_at).toBeGreaterThan(900);
    expect(shown()).toEqual([BEN, CAT, ANA]);
  });

  it("an unfollow takes out that person and nothing else", async () => {
    loggedInWith(followList([...theirs, ["p", BEN]], 900, content));
    expect(await unfollowUser(BEN)).toBe(true);
    expect(h.published[0].tags).toEqual(theirs.slice(1));
    expect(h.published[0].content).toBe(content);
  });

  it("a follow made in another app since the login is still there afterwards", async () => {
    loggedInWith(followList(p(BEN), 500));
    h.relayEvents = [followList(p(BEN, CAT), 700)];
    await followUser(ANA);
    expect(h.published[0].tags).toEqual(p(BEN, CAT, ANA));
    expect(shown()).toEqual([BEN, CAT, ANA]);
  });

  it("the newest copy counts, whichever relay has it", async () => {
    ownRelays("wss://one.test", "wss://two.test");
    h.relayCfg["wss://app.test"] = { events: [followList(p(CAT), 100)] };
    h.relayCfg["wss://one.test"] = { events: [] };
    h.relayCfg["wss://two.test"] = { events: [followList(p(CAT, BEN), 900)] };
    await followUser(ANA);
    expect(h.published[0].tags).toEqual(p(CAT, BEN, ANA));
  });

  it("a copy the person did not sign is not built on", async () => {
    const real = followList(p(BEN), 500);
    h.relayEvents = [{ ...real, tags: p(DAN), created_at: 900 }, real];
    await followUser(ANA);
    expect(h.published[0].tags).toEqual(p(BEN, ANA));
  });

  it("the last one can be unfollowed", async () => {
    loggedInWith(followList([["p", BEN], ["t", "nostr"]], 500, content));
    expect(await unfollowUser(BEN)).toBe(true);
    expect(h.published[0].tags).toEqual([["t", "nostr"]]);
    expect(h.published[0].content).toBe(content);
    expect(shown()).toEqual([]);
  });
});

describe("one write at a time", () => {
  it("a refused follow does not come back with the one that waited behind it", async () => {
    loggedInWith(followList(p(BEN)));
    const requests = askingSigner();
    const ana = followUser(ANA);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const cat = followUser(CAT);
    expect(shown()).toEqual([BEN, ANA, CAT]);

    requests[0](false);
    expect(await ana).toBe(false);
    expect(shown()).toEqual([BEN, CAT]);

    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1](true);
    expect(await cat).toBe(true);
    expect(h.published.map((e) => e.tags)).toEqual([p(BEN, CAT)]);
    expect(shown()).toEqual([BEN, CAT]);
  });

  it("what comes in while one is being signed goes out together in the next", async () => {
    loggedInWith(followList(p(BEN)));
    const requests = askingSigner();
    const all = [followUser(ANA)];
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    all.push(followUser(CAT), followUser(DAN), unfollowUser(BEN));
    requests[0](true);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1](true);
    expect(await Promise.all(all)).toEqual([true, true, true, true]);
    expect(h.published.map((e) => e.tags)).toEqual([p(BEN, ANA), p(ANA, CAT, DAN)]);
    expect(shown()).toEqual([ANA, CAT, DAN]);
  });

  it("a refusal takes back its own change only, not one that arrived meanwhile", async () => {
    loggedInWith(followList(p(BEN), 500));
    const requests = askingSigner();
    const ana = followUser(ANA);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    // Another device follows Cat and drops Ben while the signer waits.
    takeFollowList(followList(p(CAT), 700) as never, h.pk);
    expect(shown()).toEqual([CAT, ANA]);
    requests[0](false);
    expect(await ana).toBe(false);
    expect(shown()).toEqual([CAT]);
    expect(h.published).toEqual([]);
  });

  it("a list saved elsewhere while the signer waited is not overwritten", async () => {
    loggedInWith(followList(p(BEN), 500));
    const requests = askingSigner();
    const ana = followUser(ANA);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    h.relayEvents = [followList(p(BEN, CAT), 700)];
    takeFollowList(h.relayEvents[0] as never, h.pk);
    requests[0](true);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    requests[1](true);
    expect(await ana).toBe(true);
    expect(h.published.map((e) => e.tags)).toEqual([p(BEN, CAT, ANA)]);
  });

  it("changing one's mind before the write leaves the list, pet name and all, as it was", async () => {
    loggedInWith(followList([["p", BEN, "wss://hint.example", "ben"]]));
    expect(await Promise.all([unfollowUser(BEN), followUser(BEN)])).toEqual([true, true]);
    expect(h.published).toEqual([]);
    expect(shown()).toEqual([BEN]);
  });

  it("a write that failed does not stop the next one", async () => {
    loggedInWith(followList(p(BEN)));
    h.accept = false;
    expect(await followUser(ANA)).toBe(false);
    h.accept = true;
    expect(await followUser(CAT)).toBe(true);
    expect(h.published[1].tags).toEqual(p(BEN, CAT));
  });
});

describe("nothing is published when the list may be somewhere else", () => {
  it("no relay answers", async () => {
    vi.useFakeTimers();
    store.dispatch(setFollowList({ follows: [BEN], createdAt: 0 })); // from the last session
    for (const url of ["app", "default", "index-1", "index-2"]) h.relayCfg[`wss://${url}.test`] = { answer: false };
    const run = followUser(ANA);
    expect(shown()).toEqual([BEN, ANA]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);
    expect(shown()).toEqual([BEN]);
  });

  it("no list was found, and a relay that may have it did not answer", async () => {
    vi.useFakeTimers();
    for (const url of ["default", "index-1", "index-2"]) h.relayCfg[`wss://${url}.test`] = { answer: false };
    let run = followUser(ANA);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);
    expect(told()[0].body).toBe("No answer from default.test. Try again later, or turn it off in Settings.");

    // Gone for good: the person turns it off, and every relay left says there is none.
    store.dispatch(setDisabledRelays(["wss://default.test"]));
    run = followUser(ANA);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await run).toBe(true);
    expect(h.published[0].tags).toEqual(p(ANA));
  });

  it("an indexer that knows of no list does not stand in for the person's own relay", async () => {
    vi.useFakeTimers();
    ownRelays("wss://mine.test", "wss://silent.test");
    h.relayCfg["wss://silent.test"] = { answer: false };
    const run = followUser(ANA);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);
    expect(told()[0].body).toBe("No answer from silent.test. Try again later, or turn it off in Settings.");
  });

  it("a list that only an indexer has is found there", async () => {
    vi.useFakeTimers();
    h.relayCfg["wss://default.test"] = { answer: false };
    h.relayCfg["wss://index-2.test"] = { events: [followList(p(BEN, CAT))] };
    const run = followUser(ANA);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await run).toBe(true);
    expect(h.published[0].tags).toEqual(p(BEN, CAT, ANA));
  });

  it("whoever an earlier version kept as followed is not lost with the list", async () => {
    vi.useFakeTimers();
    h.kept.follow_list = [BEN, CAT];
    h.relayCfg["wss://default.test"] = { answer: false };
    let run = followUser(ANA);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);

    h.relayCfg = {}; // every relay answers now, and none has a list
    run = followUser(ANA);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await run).toBe(true);
    expect(h.published[0].tags).toEqual(p(BEN, CAT, ANA));
  });
});

describe("a new account", () => {
  it("can follow its first person", async () => {
    expect(await followUser(ANA)).toBe(true);
    expect(h.published[0].tags).toEqual(p(ANA));
  });

  it("can do so with a relay down, once an indexer knows of no list either", async () => {
    vi.useFakeTimers();
    h.relayCfg["wss://default.test"] = { answer: false };
    h.relayCfg["wss://index-1.test"] = { answer: false };
    const run = followUser(ANA);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await run).toBe(true);
    expect(h.published[0].tags).toEqual(p(ANA));
  });

});

describe("a follow in the first seconds, before the relay list is there", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    store.dispatch({ type: "store/RESET_ALL" });
    store.dispatch(login({ pubkey: h.pk, signerType: "nip07" }));
  });

  it("waits for it", async () => {
    const run = followUser(ANA);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(shown()).toEqual([ANA]);
    expect(h.published).toEqual([]);
    ownRelays("wss://mine.test");
    h.relayCfg["wss://mine.test"] = { events: [followList(p(BEN))] };
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await run).toBe(true);
    expect(h.published[0].tags).toEqual(p(BEN, ANA));
  });

  it("does not take the relays of the last session for it: they may hold an old list", async () => {
    // Kept from the last session. The person has moved to another relay since.
    store.dispatch(setRelayList({ entries: [{ url: "wss://left.test", mode: "read+write" }], createdAt: 0 }));
    store.dispatch(setFollowList({ follows: [BEN], createdAt: 0 }));
    h.relayCfg["wss://left.test"] = { events: [followList(p(BEN), 100)] };
    h.relayCfg["wss://mine.test"] = { events: [followList(p(BEN, CAT), 900)] };

    const run = followUser(ANA);
    await vi.advanceTimersByTimeAsync(5_000);
    ownRelays("wss://mine.test");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await run).toBe(true);
    expect(h.published.map((list) => list.tags)).toEqual([p(BEN, CAT, ANA)]);
    expect(h.sentTo).toEqual([["wss://app.test", "wss://mine.test"]]);
  });

  it("is refused when it does not come", async () => {
    store.dispatch(setRelayList({ entries: [{ url: "wss://left.test", mode: "read+write" }], createdAt: 0 }));
    h.relayCfg["wss://left.test"] = { events: [followList(p(BEN), 100)] };
    const run = followUser(ANA);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);
    expect(told()[0].body).toBe("Your relay list is still loading. Try again in a moment.");
  });
});

describe("what the login reads", () => {
  it("an older copy from a slower relay replaces neither the list on screen nor the kept one", () => {
    takeFollowList(followList(p(BEN, CAT), 900) as never, h.pk);
    takeFollowList(followList(p(DAN), 100) as never, h.pk);
    expect(shown()).toEqual([BEN, CAT]);
    expect(h.kept.follow_list).toEqual([BEN, CAT]);
  });

  it("a copy the person did not sign counts for nothing", () => {
    takeFollowList({ ...followList(p(BEN)), tags: p(DAN) } as never, h.pk);
    expect(shown()).toEqual([]);
    expect(h.kept.follow_list).toBeUndefined();
  });

  it("a copy that arrives after an account switch is not shown or kept for the next account", () => {
    const late = followList(p(BEN));
    store.dispatch(login({ pubkey: DAN, signerType: "nip07" }));
    takeFollowList(late as never, h.pk);
    expect(shown()).toEqual([]);
    expect(h.kept.follow_list).toBeUndefined();
  });
});

describe("a change that was not saved", () => {
  it("is taken back and the person is told why; nobody has to catch anything", async () => {
    loggedInWith(followList(p(BEN)));
    h.sign = async () => false;
    expect(await unfollowUser(BEN)).toBe(false);
    expect(shown()).toEqual([BEN]);
    expect(told()).toMatchObject([
      { type: "follow", title: "Your follow list was not changed", body: "Your signer did not sign the change." },
    ]);
  });

  it("is told once for changes that were refused together, and again for the next refusal", async () => {
    loggedInWith(followList(p(BEN)));
    h.sign = async () => false;
    expect(await Promise.all([followUser(ANA), followUser(CAT)])).toEqual([false, false]);
    expect(shown()).toEqual([BEN]);
    expect(told()).toHaveLength(1);
    await new Promise((next) => setTimeout(next, 2)); // notices are told apart by the clock
    expect(await followUser(DAN)).toBe(false);
    expect(told()).toHaveLength(2);
  });

  it("is no news for another account", async () => {
    loggedInWith(followList(p(BEN)));
    const requests = askingSigner();
    const run = followUser(ANA);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    store.dispatch({ type: "store/RESET_ALL" });
    store.dispatch(login({ pubkey: DAN, signerType: "nip07" }));
    store.dispatch(setFollowList({ follows: [CAT], createdAt: 800 }));
    requests[0](true);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);
    expect(shown()).toEqual([CAT]);
    expect(told()).toEqual([]);
  });
});

describe("the follow that comes with a new friend, which nobody clicked", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const url of ["app", "default", "index-1", "index-2"]) h.relayCfg[`wss://${url}.test`] = { answer: false };
    store.dispatch(
      addFriendRequest({ id: "fr", pubkey: ANA, message: "", createdAt: 100, status: "accepted", direction: "outgoing" }),
    );
  });

  it("is tried again when the relays were silent, and nobody hears of it", async () => {
    const run = followUser(ANA, { keepTrying: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(shown()).toEqual([]);
    h.relayCfg = {};
    h.relayEvents = [followList(p(BEN))];
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await run).toBe(true);
    expect(h.published.map((list) => list.tags)).toEqual([p(BEN, ANA)]);
    expect(shown()).toEqual([BEN, ANA]);
    expect(told()).toEqual([]);
  });

  it("gives up without a word after a few tries", async () => {
    let reads = 0;
    h.relayCfg["wss://app.test"] = { get answer() { reads++; return false; } };
    const run = followUser(ANA, { keepTrying: true });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(await run).toBe(false);
    expect(reads).toBe(4);
    expect(h.published).toEqual([]);
    expect(told()).toEqual([]);
  });

  it("asks the signer once", async () => {
    h.relayCfg = {};
    h.sign = vi.fn(async () => false);
    const run = followUser(ANA, { keepTrying: true });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(await run).toBe(false);
    expect(h.sign).toHaveBeenCalledTimes(1);
    expect(told()).toEqual([]);
  });

  it("stops when they are no friend any more", async () => {
    const run = followUser(ANA, { keepTrying: true });
    await vi.advanceTimersByTimeAsync(20_000);
    store.dispatch(removeFriend(ANA));
    h.relayCfg = {};
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);
  });

  it.each([
    ["right away", 0],
    ["between two tries", 20_000],
  ])("is not made by the next account when the person switches %s", async (_name, after) => {
    const run = followUser(ANA, { keepTrying: true });
    if (after) await vi.advanceTimersByTimeAsync(after);
    // The next account could follow somebody: signer, relays and relay list are there.
    h.relayCfg = {};
    h.sk = generateSecretKey();
    h.pk = getPublicKey(h.sk);
    store.dispatch(login({ pubkey: h.pk, signerType: "nip07" }));
    store.dispatch(setRelayList({ entries: [], createdAt: 1 }));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);
    expect(shown()).toEqual([]);
  });

  it("an older removal does not stop it: they are friends again since", async () => {
    store.dispatch(applyRemoveWrap({ pubkey: ANA, createdAt: 50 }));
    h.relayCfg = {};
    const run = followUser(ANA, { keepTrying: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await run).toBe(true);
    expect(shown()).toEqual([ANA]);
  });
});
