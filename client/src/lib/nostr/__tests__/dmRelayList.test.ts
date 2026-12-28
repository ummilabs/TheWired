import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "../../../types/nostr";

// --- Mocks (hoisted before dmRelayList imports them) ---

/** kind:10050 lists the mocked bootstrap relays hold, by author. */
const lists = new Map<string, string[]>();
/** Copies a relay sends besides, as they are. */
const madeUp: NostrEvent[] = [];
const PEER_KEY = generateSecretKey();
const signedList = (relays: string[]): NostrEvent => ({
  ...finalizeEvent({ kind: 10050, created_at: 1, tags: relays.map((r) => ["relay", r]), content: "" }, PEER_KEY),
});
/** Relays that refused a wrap earlier in the session. */
const refusing = new Set<string>();
/** Relays that cannot be reached. */
const dead = new Set<string>();
/** Relays that are connected already, and ones that were dead earlier in the session. */
const connected = new Set<string>();
const dropped = new Set<string>();

vi.mock("../relayManager", () => ({
  relayManager: {
    // Answer like a relay: the author's list (if any), then EOSE — async, as
    // fetchDMRelayList reads the returned sub id inside onEOSE.
    subscribe: vi.fn((opts: { filters: { authors: string[] }[]; onEvent: (e: NostrEvent) => void; onEOSE: () => void }) => {
      const author = opts.filters[0].authors[0];
      queueMicrotask(() => {
        const relays = lists.get(author);
        if (relays) opts.onEvent(signedList(relays));
        for (const event of madeUp) opts.onEvent(event);
        opts.onEOSE();
      });
      return "sub_test";
    }),
    closeSubscription: vi.fn(),
    connect: vi.fn(),
    connectPeer: vi.fn(),
    isConnected: vi.fn((url: string) => connected.has(url)),
    isSessionDropped: vi.fn((url: string) => dropped.has(url)),
    refusesWraps: vi.fn((url: string) => refusing.has(url)),
    waitForConnection: vi.fn(async (url: string) => !dead.has(url)),
    getWriteRelays: vi.fn(() => [{ url: "wss://write.example" }]),
  },
}));

/** The signed-in account's own kind-10050 list (identity.dmRelayList). */
let ownList: string[] = [];
vi.mock("../../../store", () => ({
  store: { getState: () => ({ identity: { dmRelayList: ownList } }) },
}));

import { getDMRelaysForPublish, fallbackDMRelays, clearDMRelayCache, selfWrapTargets, recipientTargets as dmRecipientTargets } from "../dmRelayList";
import { relayManager } from "../relayManager";
import { APP_RELAY } from "../constants";
import { normalizeRelayUrl } from "../relayUrl";

const subscribeMock = relayManager.subscribe as unknown as Mock;
const connectMock = relayManager.connect as unknown as Mock;
const connectPeerMock = relayManager.connectPeer as unknown as Mock;

const APP = normalizeRelayUrl(APP_RELAY) ?? APP_RELAY;
const PEER = getPublicKey(PEER_KEY);
const TEN_MINUTES = 10 * 60 * 1000;

/** What dmService / projectKeySender hand to relayManager.publish. */
async function recipientTargets(to: string): Promise<string[]> {
  return (await getDMRelaysForPublish(to)) ?? fallbackDMRelays();
}

describe("getDMRelaysForPublish — recipient wraps always reach the platform relay", () => {
  beforeEach(() => {
    lists.clear();
    madeUp.length = 0;
    refusing.clear();
    dead.clear();
    connected.clear();
    dropped.clear();
    clearDMRelayCache();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("follows only a list the recipient signed", async () => {
    lists.set(PEER, ["wss://inbox.example"]);
    const elsewhere = signedList(["wss://elsewhere.example"]);
    madeUp.push({ ...elsewhere, created_at: 2 }, { ...elsewhere, created_at: 3, sig: "0".repeat(128) });
    expect(await recipientTargets(PEER)).toEqual(["wss://inbox.example", APP]);
    expect(connectPeerMock).not.toHaveBeenCalledWith("wss://elsewhere.example");
  });

  it("leaves out an inbox relay that refuses wraps, and does not dial it", async () => {
    lists.set(PEER, ["wss://inbox.example", "wss://wants-auth.example"]);
    refusing.add("wss://wants-auth.example");
    expect(await recipientTargets(PEER)).toEqual(["wss://inbox.example", APP]);
    expect(connectPeerMock).not.toHaveBeenCalledWith("wss://wants-auth.example");
  });

  it("asks a refusing relay again when the rest of the recipient's list cannot be reached", async () => {
    lists.set(PEER, ["wss://busy.example", "wss://dead.example"]);
    refusing.add("wss://busy.example");
    dead.add("wss://dead.example");
    // The platform relay being up does not count: their list does not name it.
    expect(await recipientTargets(PEER)).toEqual(["wss://dead.example", "wss://busy.example", APP]);
    expect(connectPeerMock).toHaveBeenCalledWith("wss://busy.example");
    expect(relayManager.waitForConnection).toHaveBeenCalledWith("wss://busy.example", 3000);
  });

  it("dials six relays at most, whatever the recipient's list names", async () => {
    const inbox = Array.from({ length: 40 }, (_, i) => `wss://r${i}.example`);
    lists.set(PEER, [...inbox, "wss://r0.example/"]);
    connected.add("wss://r30.example");
    dropped.add("wss://r0.example");
    refusing.add("wss://r1.example");
    expect(await recipientTargets(PEER)).toEqual([...[30, 2, 3, 4, 5, 6].map((i) => inbox[i]), APP]);
    expect(connectPeerMock).toHaveBeenCalledTimes(6);

    // Those turn out dead: the next message goes to others.
    for (const i of [2, 3, 4, 5, 6]) dropped.add(inbox[i]);
    expect(await recipientTargets(PEER)).toEqual([...[30, 7, 8, 9, 10, 11].map((i) => inbox[i]), APP]);
    expect(subscribeMock).toHaveBeenCalledTimes(1); // from the same list
  });

  it("never leaves out the platform relay", async () => {
    lists.set(PEER, ["wss://inbox.example", APP]);
    refusing.add(APP);
    expect(await recipientTargets(PEER)).toContain(APP);
  });

  it("keeps the recipient's relays when every one of them refuses, so the send can fail visibly", async () => {
    lists.set(PEER, ["wss://wants-auth.example"]);
    refusing.add("wss://wants-auth.example");
    expect(await recipientTargets(PEER)).toEqual(["wss://wants-auth.example", APP]);
  });

  it("adds APP_RELAY when the recipient's kind:10050 omits it", async () => {
    lists.set(PEER, ["wss://inbox.example", "wss://inbox2.example"]);
    const targets = await recipientTargets(PEER);
    expect(targets).toEqual(["wss://inbox.example", "wss://inbox2.example", APP]);
    // Their own inbox relays are still dialed before publishing — and so is
    // the platform relay, so its copy is not lost mid-reconnect.
    // Recipient-chosen relays are dialed peer-only (no AUTH as the user);
    // the platform relay is ours and AUTHs as usual.
    expect(connectPeerMock).toHaveBeenCalledWith("wss://inbox.example");
    expect(connectPeerMock).toHaveBeenCalledWith("wss://inbox2.example");
    expect(connectMock).toHaveBeenCalledWith(APP);
    expect(connectMock).not.toHaveBeenCalledWith("wss://inbox.example");
    expect(relayManager.waitForConnection).toHaveBeenCalledWith(APP, 3000);
  });

  it("does not duplicate APP_RELAY when the list already names it (any trailing-slash form)", async () => {
    lists.set(PEER, ["wss://inbox.example", APP + "/"]);
    const targets = await recipientTargets(PEER);
    expect(targets.filter((u) => u === APP)).toHaveLength(1);
    expect(targets).toHaveLength(2);
  });

  it("leaves the no-list fallback unchanged (write relays + APP_RELAY)", async () => {
    expect(await getDMRelaysForPublish(PEER)).toBeUndefined();
    expect(await recipientTargets(PEER)).toEqual(["wss://write.example", APP_RELAY]);
  });

  it("re-fetches a cached list after 10 minutes, not before", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T00:00:00Z"));
    lists.set(PEER, ["wss://old.example"]);
    expect(await recipientTargets(PEER)).toContain("wss://old.example");

    lists.set(PEER, ["wss://new.example"]);
    vi.setSystemTime(Date.now() + TEN_MINUTES - 1000);
    expect(await recipientTargets(PEER)).toContain("wss://old.example");
    expect(subscribeMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 2000);
    const targets = await recipientTargets(PEER);
    expect(subscribeMock).toHaveBeenCalledTimes(2);
    expect(targets).toEqual(["wss://new.example", APP]);
  });
});

describe("selfWrapTargets / recipientTargets — the DM send sets", () => {
  beforeEach(() => {
    ownList = [];
    lists.clear();
    clearDMRelayCache();
  });

  it("self-wrap: own list plus the platform relay, deduped by normalized URL (trailing slash)", () => {
    ownList = ["wss://own.example", APP + "/"];
    const t = selfWrapTargets();
    expect(t.map((u) => normalizeRelayUrl(u) ?? u)).toEqual(["wss://own.example", APP]);
    expect(t).toHaveLength(2);
  });

  it("self-wrap without an own list: the fallback set (write relays + platform relay), no duplicate", () => {
    const t = selfWrapTargets();
    expect(t.map((u) => normalizeRelayUrl(u) ?? u)).toEqual(["wss://write.example", APP]);
  });

  it("recipient with a list: every inbox relay counts; without one: only the platform relay counts", async () => {
    lists.set(PEER, ["wss://inbox.example"]);
    const withList = await dmRecipientTargets(PEER);
    expect(withList.targets).toEqual(["wss://inbox.example", APP]);
    expect(withList.countAs).toEqual(withList.targets);
    const noList = await dmRecipientTargets("c".repeat(64));
    expect(noList.targets.map((u) => normalizeRelayUrl(u) ?? u)).toEqual(["wss://write.example", APP]);
    expect(noList.countAs).toEqual([APP]);
  });
});
