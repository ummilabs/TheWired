/**
 * Mute list writes against a fake relay layer (real signatures). The list is
 * shared with other clients, and to them a name missing from the newest copy
 * is an unblock: whatever they saved has to survive a mute made here, and
 * nothing may be published when the list could not be read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { nip04, nip44 } from "nostr-tools";

type Ev = { id: string; pubkey: string; kind: number; tags: string[][]; content: string; created_at: number; sig: string };

const h = vi.hoisted(() => ({
  relayEvents: [] as Ev[],
  published: [] as Ev[],
  publishTargets: [] as (string[] | undefined)[],
  /** Relays send EOSE (false = nobody answers). */
  answer: true,
  /** Relays accept publishes. */
  accept: true,
  relayCfg: {} as Record<string, { delayMs?: number; answer?: boolean; events?: Ev[] }>,
  /** It is known which relays are the person's. */
  relaysKnown: Promise.resolve() as Promise<void>,
  /** The list that was for. */
  knownFor: null as unknown,
  sk: new Uint8Array(32) as Uint8Array,
  pk: "",
  /** What IndexedDB holds, for the account whose keys it uses. */
  kept: {} as Record<string, unknown>,
  keptFor: "",
  /** Runs while the signer is asked, while it opens the encrypted half, and
   *  while the relays are sent the list. */
  whileSigning: null as null | (() => void),
  whileOpening: null as null | (() => void),
  whilePublishing: null as null | (() => void),
  signs: true,
  /** The key the signer signs with, if it is not the account's. */
  otherKey: null as null | Uint8Array,
  /** The signer can decrypt. */
  nip44: true,
  /** The signer can encrypt. */
  seals: true,
  /** How often the relays were asked, and the signer. */
  reads: 0,
  signed: 0,
  decrypted: 0,
  encrypted: 0,
}));

vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("@/lib/nostr/constants", () => ({
  APP_RELAY: "wss://app.test",
  BOOTSTRAP_RELAYS: ["wss://app.test", "wss://default.test"],
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  INDEXER_URL_SET: new Set(["wss://purplepag.es"]),
  relayManager: {
    getAllConnections: () => new Map(),
    subscribe: (opts: {
      relayUrls: string[];
      onEvent: (e: Ev, url: string) => void;
      onEOSE?: (subId: string, url: string) => void;
    }) => {
      h.reads++;
      for (const url of opts.relayUrls) {
        const cfg = h.relayCfg[url] ?? {};
        const deliver = () => {
          if (!(cfg.answer ?? h.answer)) return;
          // What a relay sends is up to the relay, whatever the filter said.
          for (const e of cfg.events ?? h.relayEvents) opts.onEvent(e, url);
          opts.onEOSE?.("sub", url);
        };
        if (cfg.delayMs) setTimeout(deliver, cfg.delayMs);
        else queueMicrotask(deliver);
      }
      return "sub";
    },
    closeSubscription: vi.fn(),
    getWriteRelays: () => [],
    publishWithConfirmation: async (event: Ev, targets?: string[]) => {
      h.published.push(event);
      h.publishTargets.push(targets);
      if (h.accept) h.relayEvents = [event];
      h.whilePublishing?.();
      return (targets ?? []).map((relayUrl) => ({ relayUrl, success: h.accept, message: "" }));
    },
  },
}));
// How they are found: ownListRelays, and its tests.
vi.mock("@/lib/nostr/ownListRelays", () => ({
  ownRelaysKnown: (list: unknown) => {
    h.knownFor = list;
    return h.relaysKnown;
  },
}));
vi.mock("@/lib/nostr/publish", () => ({
  signWithAccount: async (unsigned: Parameters<typeof finalizeEvent>[0]) => {
    h.signed++;
    h.whileSigning?.();
    if (!h.signs) throw new Error("User rejected");
    return finalizeEvent(unsigned, h.otherKey ?? h.sk);
  },
}));
vi.mock("@/lib/nostr/nip44", () => ({
  nip44Decrypt: async (from: string, cipher: string) => {
    h.decrypted++;
    h.whileOpening?.();
    if (!h.nip44) throw new Error("no NIP-44 here");
    return nip44.decrypt(cipher, nip44.getConversationKey(h.sk, from));
  },
  nip44Encrypt: async (to: string, text: string) => {
    h.encrypted++;
    if (!h.seals) throw new Error("bunker: method not allowed");
    return nip44.encrypt(text, nip44.getConversationKey(h.sk, to));
  },
}));
vi.mock("@/lib/db/userStateStore", () => ({
  saveUserState: vi.fn(async (key: string, data: unknown) => {
    h.kept[key] = data;
  }),
  saveUserStateUnless: async (key: string, data: unknown, stays: (stored: unknown) => boolean) => {
    if (!(key in h.kept) || !stays(h.kept[key])) h.kept[key] = data;
  },
  getUserState: vi.fn(async (key: string) => h.kept[key]),
  getActivePubkey: () => h.keptFor,
}));
vi.mock("@/lib/nostr/follow", () => ({ unfollowUser: vi.fn(async () => {}) }));

import { store } from "@/store";
import { login, logout, setFollowList, setMuteList, setRelayList, type MuteEntry } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { saveUserState } from "@/lib/db/userStateStore";
import { __forgetOwnListsForTest, takeOwnList } from "@/lib/nostr/ownLists";
import { unfollowUser } from "@/lib/nostr/follow";
import { adoptMuteList } from "../adoptMuteList";
import { blockAccount, setMuted } from "../setMuted";

const hex = (c: string) => c.repeat(64);
const ANA = hex("a");
const BEN = hex("b");
const CAT = hex("c");

const seal = (tags: unknown) =>
  nip44.encrypt(JSON.stringify(tags), nip44.getConversationKey(h.sk, h.pk));
const open = (content: string): string[][] =>
  JSON.parse(nip44.decrypt(content, nip44.getConversationKey(h.sk, h.pk)));

function muteList(tags: string[][], content = "", created_at = 500): Ev {
  return finalizeEvent({ kind: 10000, created_at, tags, content }, h.sk) as Ev;
}

function ownRelays(...urls: string[]) {
  store.dispatch(setRelayList({ entries: urls.map((url) => ({ url, mode: "read+write" as const })), createdAt: 1 }));
}

/** The app has just started: the relays are the ones kept on this computer, and
 *  the search for the person's list of them is under way. */
function justStarted(...urls: string[]) {
  store.dispatch(logout());
  store.dispatch(login({ pubkey: h.pk, signerType: "nip07" }));
  store.dispatch(setRelayList({ entries: urls.map((url) => ({ url, mode: "read+write" as const })), createdAt: 0 }));
  let found!: () => void;
  let notFound!: (reason: string) => void;
  h.relaysKnown = new Promise((resolve, reject) => {
    found = resolve;
    notFound = (reason) => reject(Object.assign(new Error(reason), { name: "ListNotSaved" }));
  });
  return { found, notFound };
}

const shown = () => store.getState().identity.muteList;
const values = (list: MuteEntry[]) => list.map((m) => m.value);
const told = () => store.getState().notifications.notifications.map((n) => n.body);

function switchAccount() {
  store.dispatch(logout());
  store.dispatch(login({ pubkey: CAT, signerType: "nip07" }));
}

beforeEach(() => {
  h.sk = generateSecretKey();
  h.pk = getPublicKey(h.sk);
  Object.assign(h, {
    relayEvents: [], published: [], publishTargets: [], answer: true, accept: true, relayCfg: {},
    relaysKnown: Promise.resolve(),
    kept: {}, keptFor: h.pk, whileSigning: null, whileOpening: null, whilePublishing: null,
    signs: true, otherKey: null, nip44: true, seals: true, reads: 0, signed: 0, decrypted: 0, encrypted: 0,
  });
  __forgetOwnListsForTest();
  vi.mocked(unfollowUser).mockClear();
  vi.mocked(saveUserState).mockClear();
  store.dispatch({ type: "store/RESET_ALL" });
  store.dispatch(login({ pubkey: h.pk, signerType: "nip07" }));
  // The login looked for a relay list and found none.
  store.dispatch(setRelayList({ entries: [], createdAt: 1 }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a mute made here keeps what other clients saved", () => {
  it("adds one tag to the newest list: private half, unknown tags, hints and order stay", async () => {
    const theirs = [
      ["p", BEN, "wss://hint.example", "ben"],
      ["t", "Spam"],
      ["emoji", "x", "https://img.example/x.png"],
      ["word", "gm"],
      ["e", hex("7"), "wss://thread.example"],
    ];
    const secret = seal([["p", CAT]]);
    h.relayEvents = [muteList(theirs, secret, 900)];
    // This app never saw that list: it must be read, not rebuilt from what is shown.
    expect(shown()).toEqual([]);

    expect(await setMuted("pubkey", ANA, true)).toBe(true);

    expect(h.published).toHaveLength(1);
    expect(h.published[0].tags).toEqual([...theirs, ["p", ANA]]);
    expect(h.published[0].content).toBe(secret);
    expect(h.published[0].created_at).toBeGreaterThan(900);
    expect(values(shown())).toEqual(expect.arrayContaining([ANA, BEN, "spam", "gm", hex("7")]));
    expect(h.kept["own_list:10000"]).toEqual(h.published[0]); // for the next session
  });

  it("an unmute takes out that entry only, however it is written", async () => {
    h.relayEvents = [muteList([["p", ANA], ["word", "GM"], ["p", BEN, "wss://x"], ["word", "gm "]])];
    takeAndShow(h.relayEvents[0]);
    await setMuted("word", "gm", false);
    expect(h.published[0].tags).toEqual([["p", ANA], ["p", BEN, "wss://x"]]);
  });

  it("the newest copy wins, whichever relay holds it", async () => {
    ownRelays("wss://one.test", "wss://two.test");
    h.relayCfg["wss://app.test"] = { events: [muteList([["p", CAT]], "", 100)] };
    h.relayCfg["wss://one.test"] = { events: [muteList([["p", CAT], ["p", BEN]], "", 900)] };
    h.relayCfg["wss://two.test"] = { events: [muteList([["p", CAT]], "", 500)] };
    await setMuted("pubkey", ANA, true);
    expect(h.published[0].tags).toEqual([["p", CAT], ["p", BEN], ["p", ANA]]);
  });

  it("is dated after the copy it replaces, also when that came from a clock that runs ahead", async () => {
    const ahead = Math.floor(Date.now() / 1000) + 300;
    h.relayEvents = [muteList([["p", BEN]], "", ahead)];
    await setMuted("pubkey", ANA, true);
    expect(h.published[0].created_at).toBe(ahead + 1);
  });

  it("is dated from before the relays were read, by which another device knows what it has seen", async () => {
    vi.useFakeTimers();
    const began = Math.floor(Date.now() / 1000);
    h.relayCfg["wss://default.test"] = { delayMs: 5_000 };
    void setMuted("pubkey", ANA, true);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(h.published.map((list) => list.created_at)).toEqual([began]);
  });

  it("two quick mutes both land, and both stay on screen meanwhile", async () => {
    h.relayEvents = [muteList([["p", CAT]])];
    const first = setMuted("pubkey", ANA, true);
    const second = setMuted("word", "airdrop", true);
    expect(values(shown())).toEqual([ANA, "airdrop"]);
    await first;
    expect(values(shown())).toEqual(expect.arrayContaining([CAT, ANA, "airdrop"]));
    await second;
    expect(h.published.map((e) => e.tags)).toEqual([
      [["p", CAT], ["p", ANA]],
      [["p", CAT], ["p", ANA], ["word", "airdrop"]],
    ]);
  });

  it("builds on the copy kept from an earlier session when the relays lost it", async () => {
    h.kept["own_list:10000"] = muteList([["p", BEN], ["x", "y"]], "", 900);
    await setMuted("pubkey", ANA, true);
    expect(h.published[0].tags).toEqual([["p", BEN], ["x", "y"], ["p", ANA]]);
  });

  it("also when a relay that is behind was the first to send its copy", async () => {
    h.kept["own_list:10000"] = muteList([["p", BEN], ["p", CAT]], "", 900);
    h.relayEvents = [muteList([["p", BEN]], "", 500)];
    takeAndShow(h.relayEvents[0]);
    await setMuted("pubkey", ANA, true);
    expect(h.published[0].tags).toEqual([["p", BEN], ["p", CAT], ["p", ANA]]);
  });

  it("starts over when another client saves the list while the signer is asked", async () => {
    h.relayEvents = [muteList([["p", CAT]], "", 500)];
    const newer = muteList([["p", CAT], ["p", BEN]], "", 600);
    h.whileSigning = () => {
      h.whileSigning = null;
      h.relayEvents = [newer];
      takeOwnList(newer as never, h.pk); // arrives on the open subscription
    };
    await setMuted("pubkey", ANA, true);
    expect(h.published).toHaveLength(1);
    expect(h.published[0].tags).toEqual([["p", CAT], ["p", BEN], ["p", ANA]]);
  });

  it("gives up when it changes every time the signer is asked", async () => {
    let at = 500;
    h.whileSigning = () => void takeOwnList(muteList([["p", BEN]], "", ++at) as never, h.pk);
    expect(await setMuted("pubkey", ANA, true)).toBe(false);
    expect(h.signed).toBe(3);
    expect(h.published).toEqual([]);
    expect(told()[0]).toMatch(/keeps changing/);
  });

  it("a mute that is on the list already is adopted, not published", async () => {
    h.relayEvents = [muteList([["p", ANA], ["p", BEN]])];
    expect(await setMuted("pubkey", ANA, true)).toBe(true);
    expect(h.published).toEqual([]);
    expect(values(shown())).toEqual([ANA, BEN]);
    // The app shows it now, so there is nothing to ask for any more.
    expect(await setMuted("pubkey", ANA, true)).toBe(true);
    expect(h.reads).toBe(1);
  });

  it("nor is an unmute of what another client took out", async () => {
    takeAndShow(muteList([["p", ANA], ["p", BEN]], "", 500));
    h.relayEvents = [muteList([["p", BEN]], "", 900)];
    expect(await setMuted("pubkey", ANA, false)).toBe(true);
    expect(h.published).toEqual([]);
    expect(values(shown())).toEqual([BEN]);
    expect(told()).toEqual([]);
  });
});

function takeAndShow(list: Ev) {
  const taken = takeOwnList(list as never, h.pk);
  if (taken) adoptMuteList(taken);
}

describe("a list that could not be read is left alone, and the person is told", () => {
  it("no relay answers", async () => {
    vi.useFakeTimers();
    h.answer = false;
    const run = setMuted("pubkey", ANA, true);
    expect(values(shown())).toEqual([ANA]); // shown at once
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);
    expect(shown()).toEqual([]);
    expect(told()).toEqual(["No relay answered. Try again in a moment."]);
  });

  it("only the app relay answers, and the person has relays of their own", async () => {
    vi.useFakeTimers();
    ownRelays("wss://mine.test");
    h.relayCfg["wss://mine.test"] = { answer: false };
    const run = setMuted("pubkey", ANA, true);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);
    expect(told()[0]).toMatch(/None of your own relays answered/);
  });

  it("nobody says which relays are the person's", async () => {
    const { notFound } = justStarted("wss://old.test");
    const run = setMuted("pubkey", ANA, true);
    notFound("No answer from silent.test about your relay list.");
    expect(await run).toBe(false);
    expect(h.reads).toBe(0);
    expect(h.published).toEqual([]);
    expect(told()).toEqual(["No answer from silent.test about your relay list."]);
  });

  it("relays of their own that the person turned off here are not waited for", async () => {
    ownRelays("wss://mine.test");
    store.dispatch(setDisabledRelays(["wss://mine.test"]));
    expect(await setMuted("pubkey", ANA, true)).toBe(true);
    expect(h.publishTargets).toEqual([["wss://app.test"]]);
  });

  it("without a relay list, the read waits for the app's default relays", async () => {
    vi.useFakeTimers();
    h.relayCfg["wss://default.test"] = { delayMs: 2_000, events: [muteList([["p", BEN]])] };
    const run = setMuted("pubkey", ANA, true);
    await vi.advanceTimersByTimeAsync(3_000);
    await run;
    expect(h.published[0].tags).toEqual([["p", BEN], ["p", ANA]]);
  });

  it("a relay that did not answer is not written to", async () => {
    vi.useFakeTimers();
    ownRelays("wss://mine.test", "wss://silent.test");
    h.relayEvents = [muteList([["p", BEN]])];
    h.relayCfg["wss://silent.test"] = { answer: false };
    const run = setMuted("pubkey", ANA, true);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await run).toBe(true);
    expect(h.published[0].tags).toEqual([["p", BEN], ["p", ANA]]);
    expect(h.publishTargets).toEqual([["wss://app.test", "wss://mine.test"]]);
  });

  it("no list is started over while a relay that may hold one is silent", async () => {
    vi.useFakeTimers();
    ownRelays("wss://mine.test", "wss://silent.test");
    h.relayCfg["wss://silent.test"] = { answer: false };
    const run = setMuted("pubkey", ANA, true);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);
    expect(told()).toEqual(["No answer from silent.test. Try again later, or turn it off in Settings."]);

    // Gone for good: the person turns it off, and every relay left says there is none.
    store.dispatch(setDisabledRelays(["wss://silent.test"]));
    const next = setMuted("pubkey", ANA, true);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await next).toBe(true);
    expect(h.published[0].tags).toEqual([["p", ANA]]);
  });

  it("nor while it is the app relay that is silent", async () => {
    vi.useFakeTimers();
    ownRelays("wss://mine.test", "wss://silent.test");
    h.relayCfg["wss://silent.test"] = h.relayCfg["wss://app.test"] = { answer: false };
    const run = setMuted("pubkey", ANA, true);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await run).toBe(false);
    expect(h.published).toEqual([]);
    expect(told()).toEqual(["No answer from app.test, silent.test. Try again later, or turn them off in Settings."]);
  });

  it("entries an earlier version kept go back on a list that no relay has", async () => {
    h.kept.mute_list = [{ type: "pubkey", value: BEN }, { type: "word", value: "gm" }];
    await setMuted("pubkey", ANA, true);
    expect(h.published[0].tags).toEqual([["p", BEN], ["word", "gm"], ["p", ANA]]);
    expect(h.published[0].content).toBe("");
  });

  it("the private ones among them stay private", async () => {
    h.kept.mute_list = [{ type: "pubkey", value: BEN }, { type: "pubkey", value: CAT, private: true }];
    await setMuted("pubkey", ANA, true);
    expect(h.published[0].tags).toEqual([["p", BEN], ["p", ANA]]);
    expect(open(h.published[0].content)).toEqual([["p", CAT]]);
  });

  it("no relay takes a mute: it goes again", async () => {
    takeAndShow((h.relayEvents = [muteList([["p", BEN]])])[0]);
    h.accept = false;
    expect(await setMuted("pubkey", ANA, true)).toBe(false);
    expect(values(shown())).toEqual([BEN]);
    expect(told()).toHaveLength(1);
  });

  it("no relay takes an unmute: the entry comes back", async () => {
    takeAndShow((h.relayEvents = [muteList([["p", BEN]])])[0]);
    h.accept = false;
    const undo = setMuted("pubkey", BEN, false);
    expect(shown()).toEqual([]);
    expect(await undo).toBe(false);
    expect(values(shown())).toEqual([BEN]);
    expect(told()).toHaveLength(1);
  });

  it("the signer says no", async () => {
    h.signs = false;
    expect(await setMuted("word", "gm", true)).toBe(false);
    expect(h.published).toEqual([]);
    expect(told()).toEqual(["Your signer did not sign the change."]);
  });

  it("the signer answers for another account, whose list this would replace", async () => {
    h.otherKey = generateSecretKey(); // an extension that is on another profile
    expect(await setMuted("word", "gm", true)).toBe(false);
    expect(h.published).toEqual([]);
    expect(told()).toEqual(["Your signer answered for another account."]);
  });

  it("an error the app did not expect is not shown word for word", async () => {
    const list = muteList([], seal([["p", CAT], ["p", BEN]]));
    h.relayEvents = [list];
    takeAndShow(list);
    await vi.waitFor(() => expect(values(shown())).toContain(CAT));
    h.seals = false;
    expect(await setMuted("pubkey", CAT, false)).toBe(false);
    expect(h.published).toEqual([]);
    expect(told()).toEqual(["Try again, or restart the app."]);
  });

  it("a failed change does not hold up the next one", async () => {
    h.accept = false;
    await setMuted("pubkey", ANA, true);
    h.accept = true;
    expect(await setMuted("pubkey", BEN, true)).toBe(true);
    expect(h.published[h.published.length - 1].tags).toEqual([["p", BEN]]);
  });

  it("an account that changed meanwhile is neither written for nor told", async () => {
    vi.useFakeTimers();
    h.relayCfg["wss://app.test"] = { delayMs: 1_000 };
    const run = setMuted("pubkey", ANA, true);
    await vi.advanceTimersByTimeAsync(10);
    switchAccount();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await run).toBe(false);
    expect(h.signed).toBe(0);
    expect(h.published).toEqual([]);
    expect(shown()).toEqual([]);
    expect(told()).toEqual([]);
  });

  it("nor one that changed while the signer was asked", async () => {
    h.whileSigning = switchAccount;
    expect(await setMuted("pubkey", ANA, true)).toBe(false);
    expect(h.signed).toBe(1);
    expect(h.published).toEqual([]);
    expect(shown()).toEqual([]);
    expect(told()).toEqual([]);
  });
});

describe("the signer of an account that signed in meanwhile", () => {
  const secret = () => seal([["p", CAT], ["word", "gm"]]);

  it("is not asked to sign the list of the one before it", async () => {
    h.relayEvents = [muteList([["p", BEN]], secret())];
    h.whileOpening = switchAccount;
    expect(await setMuted("pubkey", ANA, true)).toBe(false);
    expect(h.signed).toBe(0);
  });

  it("nor given what that one muted in private", async () => {
    store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: CAT, private: true }], createdAt: 0 }));
    h.relayEvents = [muteList([], secret())];
    h.whileOpening = switchAccount;
    expect(await setMuted("pubkey", CAT, false)).toBe(false);
    expect(h.encrypted).toBe(0);
  });

  it("nor asked to open it", async () => {
    takeAndShow(muteList([], secret()));
    switchAccount(); // before the code that asks has loaded
    await vi.dynamicImportSettled();
    expect(h.decrypted).toBe(0);
  });
});

describe("the list is read from the relays the person uses now", () => {
  /** The person left old.test. The list there is an old one. */
  beforeEach(() => {
    h.relayCfg["wss://old.test"] = { events: [muteList([["p", BEN]], "", 500)] };
    h.relayCfg["wss://new.test"] = { events: [muteList([["p", BEN], ["p", CAT]], "", 900)] };
  });
  const moved = (n = 1) =>
    store.dispatch(setRelayList({ entries: [{ url: `wss://new.test${n > 1 ? `/${n}` : ""}`, mode: "read+write" }], createdAt: 800 + n }));

  function expectOnTheNewList() {
    expect(h.published).toHaveLength(1);
    expect(h.published[0].tags).toEqual([["p", BEN], ["p", CAT], ["p", ANA]]);
    expect(h.publishTargets).toEqual([["wss://app.test", "wss://new.test"]]);
  }

  it("right after the start a change waits until they are known", async () => {
    vi.useFakeTimers();
    const { found } = justStarted("wss://old.test");
    const run = setMuted("pubkey", ANA, true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(h.reads).toBe(0);
    expect(h.knownFor).toMatchObject({ pubkey: h.pk, kind: 10000, protectsPerson: true });
    expect(values(shown())).toEqual([ANA]); // on screen meanwhile
    moved();
    found();
    await vi.advanceTimersByTimeAsync(100);
    expect(await run).toBe(true);
    expectOnTheNewList();
  });

  it("an account that was left meanwhile is no longer asked about, and holds up nobody", async () => {
    vi.useFakeTimers();
    const { notFound } = justStarted("wss://old.test");
    const run = setMuted("pubkey", ANA, true);
    await vi.advanceTimersByTimeAsync(100);
    h.sk = generateSecretKey();
    h.pk = h.keptFor = getPublicKey(h.sk);
    store.dispatch(logout());
    store.dispatch(login({ pubkey: h.pk, signerType: "nip07" }));
    store.dispatch(setRelayList({ entries: [], createdAt: 1 }));
    h.relaysKnown = Promise.resolve();
    notFound("Another account is signed in now.");
    const next = setMuted("word", "gm", true);
    await vi.advanceTimersByTimeAsync(100);
    expect(await run).toBe(false);
    expect(await next).toBe(true);
    expect(h.reads).toBe(1);
    expect(h.published.map((e) => [e.pubkey, e.tags])).toEqual([[h.pk, [["word", "gm"]]]]);
  });

  it("starts over when they change while the list is read, before the signer is asked", async () => {
    vi.useFakeTimers();
    ownRelays("wss://old.test");
    h.relayCfg["wss://old.test"] = { answer: false };
    const run = setMuted("pubkey", ANA, true);
    await vi.advanceTimersByTimeAsync(3_000);
    moved();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await run).toBe(true);
    expectOnTheNewList();
    expect(h.signed).toBe(1);
  });

  it("starts over when they change while the signer is asked", async () => {
    ownRelays("wss://old.test");
    h.whileSigning = () => {
      h.whileSigning = null;
      moved();
    };
    expect(await setMuted("pubkey", ANA, true)).toBe(true);
    expectOnTheNewList();
  });

  it("gives up when they change every time", async () => {
    ownRelays("wss://old.test");
    h.whileSigning = () => moved(h.signed);
    expect(await setMuted("pubkey", ANA, true)).toBe(false);
    expect(h.signed).toBe(3);
    expect(h.published).toEqual([]);
    expect(told()).toEqual(["Your relay list has just changed. Try again."]);
  });
});

describe("only the person's own signed list counts", () => {
  it("a forged, foreign or far-future copy is neither shown nor signed again", async () => {
    const real = muteList([["p", BEN]], "", 800);
    const forged = { ...muteList([["p", ANA]], "", 900), tags: [["p", CAT]] };
    const future = muteList([["p", CAT]], "", Math.floor(Date.now() / 1000) + 86_400);
    const foreign = finalizeEvent({ kind: 10000, created_at: 950, tags: [["p", CAT]], content: "" }, generateSecretKey());
    for (const copy of [forged, future, foreign]) expect(takeOwnList(copy as never, h.pk)).toBeNull();
    h.relayEvents = [forged, future, real];
    await setMuted("pubkey", ANA, true);
    expect(h.published[0].tags).toEqual([["p", BEN], ["p", ANA]]);
  });

  it("nor is another event of theirs that a relay sends along kept as a list", async () => {
    h.relayEvents = [finalizeEvent({ kind: 1, created_at: 950, tags: [["p", CAT]], content: "hi" }, h.sk) as Ev];
    await setMuted("pubkey", ANA, true);
    expect(h.published[0].tags).toEqual([["p", ANA]]);
    expect(Object.keys(h.kept).sort()).toEqual(["mute_list", "own_list:10000"]);
  });

  it("a copy is neither shown nor kept for another account", () => {
    const list = muteList([["p", BEN]]);
    switchAccount();
    h.keptFor = CAT;
    takeAndShow(list);
    expect(shown()).toEqual([]);
    expect(h.kept).toEqual({});
  });
});

describe("the private half", () => {
  it("is honoured, and marked as private", async () => {
    takeAndShow(muteList([["p", BEN]], seal([["p", CAT], ["word", "Secret"], ["x", "y"]])));
    expect(values(shown())).toEqual([BEN]);
    await vi.waitFor(() =>
      expect(shown()).toEqual([
        { type: "pubkey", value: BEN },
        { type: "pubkey", value: CAT, private: true },
        { type: "word", value: "secret", private: true },
      ]),
    );
  });

  it("what is in both halves is shown once, as public", async () => {
    takeAndShow(muteList([["p", CAT]], seal([["p", CAT], ["p", BEN]])));
    await vi.waitFor(() => expect(values(shown())).toContain(BEN));
    expect(shown()).toEqual([{ type: "pubkey", value: CAT }, { type: "pubkey", value: BEN, private: true }]);
  });

  it("what was known of it holds until the half of a newer list is open", async () => {
    takeAndShow(muteList([], seal([["p", CAT]]), 500));
    await vi.waitFor(() => expect(values(shown())).toEqual([CAT]));
    takeAndShow(muteList([["p", ANA]], seal([["p", BEN]]), 600));
    expect(values(shown())).toEqual([ANA, CAT]);
    await vi.waitFor(() => expect(values(shown())).toEqual([ANA, BEN]));
  });

  it("a list that is no longer the newest does not come back once its half is open", async () => {
    const older = muteList([], seal([["p", CAT]]), 500);
    takeAndShow(older);
    takeAndShow(muteList([["p", BEN]], "", 600));
    await vi.waitFor(() => expect(h.decrypted).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(values(shown())).toEqual([BEN]);
    expect(h.kept.mute_list).toEqual([{ type: "pubkey", value: BEN }]);
  });

  it("what is muted in private is never made public", async () => {
    h.relayEvents = [muteList([], seal([["p", CAT]]))];
    expect(await setMuted("pubkey", CAT, true)).toBe(true);
    expect(h.published).toEqual([]);
    await setMuted("pubkey", ANA, true);
    expect(h.published[0].tags).toEqual([["p", ANA]]);
  });

  it("an unmute takes the entry out of it and keeps the rest private", async () => {
    const list = muteList([["p", BEN]], seal([["p", CAT], ["word", "Secret"], ["x", "y"]]));
    h.relayEvents = [list];
    takeAndShow(list);
    await vi.waitFor(() => expect(values(shown())).toContain(CAT));
    await setMuted("pubkey", CAT, false);
    expect(h.published[0].tags).toEqual([["p", BEN]]);
    expect(open(h.published[0].content)).toEqual([["word", "Secret"], ["x", "y"]]);
    await vi.waitFor(() => expect(values(shown())).toEqual([BEN, "secret"]));
  });

  it("nothing is left of it after its last entry", async () => {
    const list = muteList([["p", BEN]], seal([["p", CAT]]));
    h.relayEvents = [list];
    takeAndShow(list);
    await vi.waitFor(() => expect(values(shown())).toContain(CAT));
    await setMuted("pubkey", CAT, false);
    expect(h.published[0]).toMatchObject({ tags: [["p", BEN]], content: "" });
  });

  it("a half this app cannot open stays as it is", async () => {
    h.nip44 = false;
    const secret = seal([["p", CAT]]);
    h.relayEvents = [muteList([["p", BEN]], secret)];
    takeAndShow(h.relayEvents[0]);
    await setMuted("pubkey", BEN, false);
    expect(h.published[0]).toMatchObject({ tags: [], content: secret });
    expect(h.kept.mute_list).toEqual([]);
  });

  it.each([[{ a: 1 }], [[["p", 5]]], [["p"]], [null]])("nor is one that holds no tags touched: %j", async (inside) => {
    const secret = seal(inside);
    h.relayEvents = [muteList([["p", BEN]], secret)];
    takeAndShow(h.relayEvents[0]);
    expect(await setMuted("pubkey", ANA, true)).toBe(true);
    expect(h.published[0]).toMatchObject({ tags: [["p", BEN], ["p", ANA]], content: secret });
  });

  it("the signer is asked again after it could not open it", async () => {
    const list = muteList([["p", BEN]], seal([["p", CAT]]));
    h.relayEvents = [list];
    h.nip44 = false;
    takeAndShow(list);
    await vi.waitFor(() => expect(h.decrypted).toBe(1));
    h.nip44 = true;
    await setMuted("pubkey", CAT, true);
    expect(h.published).toEqual([]); // found there
    await vi.waitFor(() => expect(shown()).toContainEqual({ type: "pubkey", value: CAT, private: true }));
  });

  it("nor is the older NIP-04 form sent to the signer or dropped", async () => {
    const old = nip04.encrypt(h.sk, h.pk, JSON.stringify([["p", CAT]]));
    h.relayEvents = [muteList([], old)];
    await setMuted("pubkey", ANA, true);
    expect(h.decrypted).toBe(0);
    expect(h.published[0]).toMatchObject({ tags: [["p", ANA]], content: old });
  });

  it("an entry known to be in a half that no longer opens cannot be unmuted, and says so", async () => {
    const list = muteList([], seal([["p", CAT]]));
    store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: CAT, private: true }], createdAt: 0 }));
    h.relayEvents = [list];
    h.nip44 = false;
    expect(await setMuted("pubkey", CAT, false)).toBe(false);
    expect(h.published).toEqual([]);
    expect(shown()).toEqual([{ type: "pubkey", value: CAT, private: true }]);
    expect(told()[0]).toMatch(/private part/);
    // Also at the next start, when the signer may still be unable to open it.
    expect(h.kept.mute_list).toEqual([{ type: "pubkey", value: CAT, private: true }]);
  });

  it("one that was unmuted is gone there too, also if the signer opens nothing any more", async () => {
    const list = muteList([["p", BEN]], seal([["p", CAT], ["word", "gm"]]));
    h.relayEvents = [list];
    takeAndShow(list);
    await vi.waitFor(() => expect(values(shown())).toContain(CAT));
    h.whileSigning = () => void (h.nip44 = false);
    expect(await setMuted("pubkey", CAT, false)).toBe(true);
    await vi.waitFor(() =>
      expect(h.kept.mute_list).toEqual([{ type: "pubkey", value: BEN }, { type: "word", value: "gm", private: true }]),
    );
    expect(values(shown())).toEqual([BEN, "gm"]);
  });

  it("what was opened for one account is not handed to another one that copied it", async () => {
    const secret = seal([["p", CAT]]);
    takeAndShow(muteList([], secret));
    await vi.waitFor(() => expect(values(shown())).toEqual([CAT]));

    h.sk = generateSecretKey();
    h.pk = h.keptFor = getPublicKey(h.sk);
    store.dispatch(logout());
    store.dispatch(login({ pubkey: h.pk, signerType: "nip07" }));
    takeAndShow(muteList([["p", BEN]], secret));
    await vi.waitFor(() => expect(h.decrypted).toBe(2)); // by its own signer, which cannot open it
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(values(shown())).toEqual([BEN]);
  });

  it("asks the signer once per list, not once per relay or change", async () => {
    const list = muteList([["p", BEN]], seal([["p", CAT]]));
    for (let i = 0; i < 4; i++) takeAndShow({ ...list });
    await vi.waitFor(() => expect(values(shown())).toContain(CAT));
    // Shown twice: when it arrived, and when its private half was open.
    expect(vi.mocked(saveUserState).mock.calls.filter(([key]) => key === "mute_list")).toHaveLength(2);
    h.relayEvents = [list];
    await setMuted("pubkey", ANA, true);
    expect(h.decrypted).toBe(1);
  });
});

describe("blockAccount", () => {
  it("stops following only once the block is saved", async () => {
    store.dispatch(setFollowList({ follows: [ANA, BEN], createdAt: 5 }));
    h.accept = false;
    await blockAccount(ANA);
    expect(unfollowUser).not.toHaveBeenCalled();
    h.accept = true;
    await blockAccount(ANA);
    expect(unfollowUser).toHaveBeenCalledWith(ANA);
  });

  it("leaves the follows of an account that signed in meanwhile alone", async () => {
    store.dispatch(setFollowList({ follows: [ANA], createdAt: 5 }));
    h.whilePublishing = () => {
      switchAccount();
      store.dispatch(setFollowList({ follows: [ANA], createdAt: 5 }));
    };
    await blockAccount(ANA);
    expect(h.published).toHaveLength(1);
    expect(unfollowUser).not.toHaveBeenCalled();
  });
});
