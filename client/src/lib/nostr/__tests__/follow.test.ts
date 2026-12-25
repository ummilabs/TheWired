/**
 * Follows and unfollows against made-up relays (real signatures). The list is
 * shared with every other Nostr app, and a name that is missing from the newest
 * copy is somebody the person no longer follows: whatever others saved in it has
 * to survive a change made here, and nothing may be published when the list
 * could not be read.
 *
 * How any list is read and saved is in ownListRelays.test.ts, and what a change
 * does before it is known where the lists live in relayListSearch.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listWorld, settled, type ListWorld, type TestSigner } from "@/__tests__/helpers/listWorld";
import { pass, person } from "@/__tests__/helpers/relayWorld";
import { getUserState, saveUserState } from "@/lib/db/userStateStore";
import { store } from "@/store";
import { addFriendRequest, applyRemoveWrap, removeFriend } from "@/store/slices/friendRequestSlice";
import { setFollowList } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import type { NostrEvent } from "@/types/nostr";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../constants";
import { adoptFollowList, followUser, unfollowUser } from "../follow";
import { takeOwnList } from "../ownListStore";
import "../ownListWriters"; // loaded up front, so no test waits for the chunk
import { relayManager } from "../relayManager";

const h = vi.hoisted(() => ({ signer: null as TestSigner | null }));

vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("../loginFlow", () => ({
  getSigner: () => h.signer,
  getSignerTimeoutMs: () => 600_000,
  takeRelayList: () => Promise.resolve(),
}));

const ANA = "a".repeat(64);
const BEN = "b".repeat(64);
const CAT = "c".repeat(64);
const DAN = "d".repeat(64);
const OWN = "wss://own.example";
const ALSO_OWN = "wss://also-own.example";
const [, DEFAULT] = BOOTSTRAP_RELAYS as [string, string];
const [INDEXER, OTHER_INDEXER] = INDEXER_RELAYS as [string, string];

/** Somebody without a relay list, unless a test gives them one. */
let w: ListWorld;

const followList = (tags: string[][], created_at = 500, content = "") =>
  w.me.sign({ kind: 3, created_at, tags, content });

/** A copy arrives as at login. */
async function arrives(list: NostrEvent): Promise<void> {
  await settled(takeOwnList(list, w.me.pubkey));
  adoptFollowList(list);
}

/** The relays hold `list`, and the login has read it. */
async function loggedInWith(list: NostrEvent): Promise<void> {
  w.hold(list);
  await arrives(list);
}

const put = (mood: "well" | "silent", ...urls: string[]) => {
  for (const url of urls) w.relay(url).mood = mood;
};
const shown = () => store.getState().identity.followList;
const told = () => store.getState().notifications.notifications;
const p = (...keys: string[]) => keys.map((key) => ["p", key]);
const sent = () => w.sent.map((list) => list.tags);

beforeEach(() => {
  w = listWorld(h);
});
afterEach(() => w.end());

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
    await loggedInWith(followList(theirs, 900, content));
    expect(await settled(followUser(ANA))).toBe(true);
    expect(sent()).toEqual([[...theirs, ["p", ANA]]]);
    expect(w.sent[0].content).toBe(content);
    expect(w.sent[0].created_at).toBeGreaterThan(900);
    expect(shown()).toEqual([BEN, CAT, ANA]);
  });

  it("an unfollow takes out that person and nothing else", async () => {
    await loggedInWith(followList([...theirs, ["p", BEN]], 900, content));
    expect(await settled(unfollowUser(BEN))).toBe(true);
    expect(sent()).toEqual([theirs.slice(1)]);
    expect(w.sent[0].content).toBe(content);
  });

  it("a follow made in another app since the login is still there afterwards", async () => {
    await loggedInWith(followList(p(BEN), 500));
    w.hold(followList(p(BEN, CAT), 700));
    await settled(followUser(ANA));
    expect(sent()).toEqual([p(BEN, CAT, ANA)]);
    expect(shown()).toEqual([BEN, CAT, ANA]);
  });

  it("the last one can be unfollowed", async () => {
    await loggedInWith(followList([["p", BEN], ["t", "nostr"]], 500, content));
    expect(await settled(unfollowUser(BEN))).toBe(true);
    expect(sent()).toEqual([[["t", "nostr"]]]);
    expect(w.sent[0].content).toBe(content);
    expect(shown()).toEqual([]);
  });
});

describe("one write at a time", () => {
  it("two quick follows go to the signer together, and stay on screen while it takes its time", async () => {
    await loggedInWith(followList(p(BEN)));
    const requests = w.askingSigner();
    const both = Promise.all([followUser(ANA), followUser(CAT)]);
    await pass(60_000);
    expect(requests).toHaveLength(1);
    expect(shown()).toEqual([BEN, ANA, CAT]);
    requests[0](true);
    expect(await settled(both)).toEqual([true, true]);
    expect(sent()).toEqual([p(BEN, ANA, CAT)]);
  });

  it("a refused follow does not come back with the one that waited behind it", async () => {
    await loggedInWith(followList(p(BEN)));
    const requests = w.askingSigner();
    const ana = followUser(ANA);
    await pass(1_000);
    expect(requests).toHaveLength(1);
    const cat = followUser(CAT);
    expect(shown()).toEqual([BEN, ANA, CAT]);

    requests[0](false);
    expect(await settled(ana)).toBe(false);
    expect(shown()).toEqual([BEN, CAT]);

    await pass(1_000);
    expect(requests).toHaveLength(2);
    requests[1](true);
    expect(await settled(cat)).toBe(true);
    expect(sent()).toEqual([p(BEN, CAT)]);
    expect(shown()).toEqual([BEN, CAT]);
  });

  it("what comes in while one is being signed goes out together in the next", async () => {
    await loggedInWith(followList(p(BEN)));
    const requests = w.askingSigner();
    const all = [followUser(ANA)];
    await pass(1_000);
    expect(requests).toHaveLength(1);
    all.push(followUser(CAT), followUser(DAN), unfollowUser(BEN));
    requests[0](true);
    await pass(1_000);
    expect(requests).toHaveLength(2);
    requests[1](true);
    expect(await settled(Promise.all(all))).toEqual([true, true, true, true]);
    expect(sent()).toEqual([p(BEN, ANA), p(ANA, CAT, DAN)]);
    expect(shown()).toEqual([ANA, CAT, DAN]);
  });

  it("a refusal takes back its own change only, not one that arrived meanwhile", async () => {
    await loggedInWith(followList(p(BEN), 500));
    const requests = w.askingSigner();
    const ana = followUser(ANA);
    await pass(1_000);
    // Another device follows Cat and drops Ben while the signer waits.
    await arrives(followList(p(CAT), 700));
    expect(shown()).toEqual([CAT, ANA]);
    requests[0](false);
    expect(await settled(ana)).toBe(false);
    expect(shown()).toEqual([CAT]);
    expect(sent()).toEqual([]);
  });

  it("a list saved elsewhere while the signer waited is not overwritten", async () => {
    await loggedInWith(followList(p(BEN), 500));
    const requests = w.askingSigner();
    const ana = followUser(ANA);
    await pass(1_000);
    w.hold(followList(p(BEN, CAT), 700));
    await pass(1_000);
    requests[0](true);
    await pass(1_000);
    expect(requests).toHaveLength(2);
    requests[1](true);
    expect(await settled(ana)).toBe(true);
    expect(sent()).toEqual([p(BEN, CAT, ANA)]);
  });

  it("changing one's mind before the write leaves the list, pet name and all, as it was", async () => {
    await loggedInWith(followList([["p", BEN, "wss://hint.example", "ben"]]));
    expect(await settled(Promise.all([unfollowUser(BEN), followUser(BEN)]))).toEqual([true, true]);
    expect(sent()).toEqual([]);
    expect(shown()).toEqual([BEN]);
  });

  it("a write that failed does not stop the next one", async () => {
    await loggedInWith(followList(p(BEN)));
    w.refuse();
    expect(await settled(followUser(ANA))).toBe(false);
    w.refuse(null);
    expect(await settled(followUser(CAT))).toBe(true);
    expect(sent()).toEqual([p(BEN, ANA), p(BEN, CAT)]);
  });
});

describe("nothing is published when the list may be somewhere else", () => {
  it("no relay answers", async () => {
    store.dispatch(setFollowList({ follows: [BEN], createdAt: 0 })); // from the last session
    put("silent", ...BOOTSTRAP_RELAYS, ...INDEXER_RELAYS);
    const run = followUser(ANA);
    expect(shown()).toEqual([BEN, ANA]);
    expect(await settled(run)).toBe(false);
    expect(sent()).toEqual([]);
    expect(shown()).toEqual([BEN]);
  });

  it("only the app relay answers, and other apps save the list on the person's own", async () => {
    w.useRelays(OWN);
    w.hold(followList(p(BEN)), APP_RELAY);
    put("silent", OWN);
    expect(await settled(followUser(ANA))).toBe(false);
    expect(sent()).toEqual([]);
    expect(told()[0].body).toMatch(/None of your own relays answered/);
  });

  it("no list was found, and a relay that may have it did not answer", async () => {
    put("silent", DEFAULT, ...INDEXER_RELAYS);
    expect(await settled(followUser(ANA))).toBe(false);
    expect(sent()).toEqual([]);
    expect(told()[0].body).toBe("No answer from relay.damus.io. Try again later, or turn it off in Settings.");

    // Gone for good: the person turns it off, and every relay left says there is none.
    store.dispatch(setDisabledRelays([DEFAULT]));
    expect(await settled(followUser(ANA))).toBe(true);
    expect(sent()).toEqual([p(ANA)]);
  });

  it("an indexer that knows of no list does not stand in for the person's own relay", async () => {
    w.useRelays(OWN, ALSO_OWN);
    put("silent", ALSO_OWN);
    expect(await settled(followUser(ANA))).toBe(false);
    expect(sent()).toEqual([]);
    expect(told()[0].body).toBe("No answer from also-own.example. Try again later, or turn it off in Settings.");
  });

  it("a list that only an indexer has is found there", async () => {
    put("silent", DEFAULT);
    w.hold(followList(p(BEN, CAT)), OTHER_INDEXER);
    expect(await settled(followUser(ANA))).toBe(true);
    expect(sent()).toEqual([p(BEN, CAT, ANA)]);
  });
});

describe("whoever an earlier version kept as followed", () => {
  const kept = () => settled(getUserState<string[]>("follow_list"));

  beforeEach(async () => {
    await settled(saveUserState("follow_list", [BEN, CAT]));
    store.dispatch(setFollowList({ follows: [BEN, CAT], createdAt: 0 }));
  });

  it("is on the first list, once every relay has said that there is none", async () => {
    expect(await settled(followUser(ANA))).toBe(true);
    expect(sent()).toEqual([p(BEN, CAT, ANA)]);
    expect(shown()).toEqual([BEN, CAT, ANA]);
  });

  it.each<[string, () => void]>([
    ["is silent", () => put("silent", DEFAULT)],
    ["cannot be reached", () => w.lose(DEFAULT)],
  ])("was on a list, which a relay that %s may have", async (_what, happens) => {
    happens();
    expect(await settled(followUser(ANA))).toBe(false);
    expect(w.asked).toEqual([]);
    expect(shown()).toEqual([BEN, CAT]);
    expect(told()[0].body).toBe("No answer from relay.damus.io. Try again later, or turn it off in Settings.");

    put("well", DEFAULT);
    w.hold(followList([...p(BEN, CAT, DAN), ["t", "nostr"]]), DEFAULT);
    expect(await settled(followUser(ANA))).toBe(true);
    expect(sent()).toEqual([[...p(BEN, CAT, DAN), ["t", "nostr"], ["p", ANA]]]);
  });

  it("does not come back once they were all unfollowed", async () => {
    expect(await settled(Promise.all([unfollowUser(BEN), unfollowUser(CAT)]))).toEqual([true, true]);
    expect(shown()).toEqual([]);
    expect(await kept()).toEqual([]);
    expect(sent()).toEqual([]); // there was no list, and there is nobody to put on one
  });
});

describe("a new account", () => {
  it("can follow its first person", async () => {
    expect(await settled(followUser(ANA))).toBe(true);
    expect(sent()).toEqual([p(ANA)]);
  });

  it("can do so with a relay down, once an indexer knows of no list either", async () => {
    w.lose(DEFAULT);
    put("silent", INDEXER);
    expect(await settled(followUser(ANA))).toBe(true);
    expect(sent()).toEqual([p(ANA)]);
  });
});

describe("a change that was not saved", () => {
  it("is taken back and the person is told why; nobody has to catch anything", async () => {
    await loggedInWith(followList(p(BEN)));
    const requests = w.askingSigner();
    const run = unfollowUser(BEN);
    await pass(1_000);
    requests[0](false);
    expect(await settled(run)).toBe(false);
    expect(shown()).toEqual([BEN]);
    expect(told()).toMatchObject([
      { type: "follow", title: "Your follow list was not changed", body: "Your signer did not sign the change." },
    ]);
  });

  it("is told once for changes that were refused together, and again for the next refusal", async () => {
    await loggedInWith(followList(p(BEN)));
    h.signer = { signEvent: () => Promise.reject(new Error("User rejected")) };
    expect(await settled(Promise.all([followUser(ANA), followUser(CAT)]))).toEqual([false, false]);
    expect(shown()).toEqual([BEN]);
    expect(told()).toHaveLength(1);
    expect(await settled(followUser(DAN))).toBe(false);
    expect(told()).toHaveLength(2);
  });

  it("is no news for another account", async () => {
    await loggedInWith(followList(p(BEN)));
    const requests = w.askingSigner();
    const run = followUser(ANA);
    await pass(1_000);
    expect(requests).toHaveLength(1);
    w.leave();
    w.signIn(person());
    store.dispatch(setFollowList({ follows: [CAT], createdAt: 800 }));
    requests[0](true);
    expect(await settled(run)).toBe(false);
    expect(sent()).toEqual([]);
    expect(shown()).toEqual([CAT]);
    expect(told()).toEqual([]);
  });
});

describe("the follow that comes with a new friend, which nobody clicked", () => {
  const EVERY_RELAY = [...BOOTSTRAP_RELAYS, ...INDEXER_RELAYS];
  const AN_HOUR = 60 * 60_000;

  beforeEach(() => {
    put("silent", ...EVERY_RELAY);
    store.dispatch(
      addFriendRequest({ id: "fr", pubkey: ANA, message: "", createdAt: 100, status: "accepted", direction: "outgoing" }),
    );
  });

  it("is tried again when the relays were silent, and nobody hears of it", async () => {
    const run = followUser(ANA, { keepTrying: true });
    await pass(20_000);
    expect(shown()).toEqual([]);
    put("well", ...EVERY_RELAY);
    w.hold(followList(p(BEN)));
    await pass(40_000);
    expect(await run).toBe(true);
    expect(sent()).toEqual([p(BEN, ANA)]);
    expect(shown()).toEqual([BEN, ANA]);
    expect(told()).toEqual([]);
  });

  it("gives up without a word after a few tries", async () => {
    const subscribe = vi.spyOn(relayManager, "subscribe");
    const run = followUser(ANA, { keepTrying: true });
    await pass(AN_HOUR);
    expect(await run).toBe(false);
    expect(subscribe.mock.calls.filter(([{ filters }]) => filters[0].kinds?.includes(3))).toHaveLength(4);
    subscribe.mockRestore();
    expect(sent()).toEqual([]);
    expect(told()).toEqual([]);
  });

  it("asks the signer once", async () => {
    put("well", ...EVERY_RELAY);
    const signEvent = vi.fn(() => Promise.reject(new Error("User rejected")));
    h.signer = { signEvent };
    const run = followUser(ANA, { keepTrying: true });
    await pass(AN_HOUR);
    expect(await run).toBe(false);
    expect(signEvent).toHaveBeenCalledTimes(1);
    expect(told()).toEqual([]);
  });

  it("stops when they are no friend any more", async () => {
    const run = followUser(ANA, { keepTrying: true });
    await pass(20_000);
    store.dispatch(removeFriend(ANA));
    put("well", ...EVERY_RELAY);
    await pass(AN_HOUR);
    expect(await run).toBe(false);
    expect(sent()).toEqual([]);
  });

  it.each([
    ["right away", 0],
    ["between two tries", 20_000],
  ])("is not made by the next account when the person switches %s", async (_name, after) => {
    const run = followUser(ANA, { keepTrying: true });
    if (after) await pass(after);
    // The next account could follow somebody: signer, relays and relay list are there.
    put("well", ...EVERY_RELAY);
    w.leave();
    w.signIn(person());
    await pass(AN_HOUR);
    expect(await run).toBe(false);
    expect(sent()).toEqual([]);
    expect(shown()).toEqual([]);
  });

  it("an older removal does not stop it: they are friends again since", async () => {
    store.dispatch(applyRemoveWrap({ pubkey: ANA, createdAt: 50, wrapId: "removal" }));
    put("well", ...EVERY_RELAY);
    expect(await settled(followUser(ANA, { keepTrying: true }))).toBe(true);
    expect(shown()).toEqual([ANA]);
  });
});
