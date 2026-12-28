import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NostrEvent, NostrFilter } from "../../../types/nostr";

const signEvent = vi.fn();
vi.mock("../loginFlow", () => ({ getSigner: () => ({ signEvent }) }));
vi.mock("../../../store", () => ({ store: { getState: () => ({ identity: { pubkey: "a".repeat(64) } }), dispatch: () => {} } }));

import { relayManager } from "../relayManager";
import { subscriptionManager } from "../subscriptionManager";
import { APP_RELAY, INDEXER_RELAYS, SEARCH_RELAY } from "../constants";

/** Relays that only somebody else's data names (a profile's write relays, a hint
 *  in a post, a poll's relays, a message inbox) are not told who is reading. */

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  sent: unknown[][] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    sockets.push(this);
  }
  send(data: string) { this.sent.push(JSON.parse(data) as unknown[]); }
  close() { this.readyState = MockWebSocket.CLOSED; }
  open() { this.readyState = MockWebSocket.OPEN; this.onopen?.(); }
  drop() { this.readyState = MockWebSocket.CLOSED; this.onclose?.(); }
  receive(...frame: unknown[]) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  reqs() { return this.sent.filter((f) => f[0] === "REQ").map((f) => f[1]); }
}
let sockets: MockWebSocket[] = [];
const last = (url: string) => sockets.filter((s) => s.url === url).pop()!;
const noop = () => {};
const HINT = "wss://hint.example";
const NOTES: NostrFilter[] = [{ kinds: [1] }];
const read = (url = HINT, filters = NOTES) => relayManager.subscribe({ filters, relayUrls: [url], onEvent: noop });

/** Let the AUTH handler's dynamic imports and the signer settle. */
async function settle() {
  await vi.dynamicImportSettled();
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
/** The relay asks who we are, and keeps the read back until it knows. */
async function refuse(sub: string, url = HINT) {
  last(url).receive("AUTH", "c1");
  last(url).receive("CLOSED", sub, "auth-required: sign in first");
  await settle();
}

beforeEach(() => {
  sockets = [];
  signEvent.mockReset().mockImplementation(async (u: Omit<NostrEvent, "id" | "sig">) => ({ ...u, id: "e".repeat(64), sig: "f".repeat(128) }));
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no nip11")));
  vi.spyOn(console, "warn").mockImplementation(noop);
  relayManager.disconnectAll();
});
afterEach(() => {
  relayManager.disconnectAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a relay that only somebody else's data names", () => {
  it("is not told who is reading, and nobody is asked, now or on the next connection", async () => {
    const sub = read();
    last(HINT).open();
    await refuse(sub);
    const first = last(HINT);
    first.drop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(last(HINT)).not.toBe(first);
    last(HINT).open();
    expect(last(HINT).reqs()).toEqual([sub]); // not held for a sign-in that is not coming
    await refuse(sub);
    relayManager.replayAuth(); // the login is through
    await settle();

    expect(signEvent).not.toHaveBeenCalled();
    expect(sockets.flatMap((s) => s.sent).filter((f) => f[0] === "AUTH")).toEqual([]);
  });

  it.each([["asks when we connect", true], ["asks for nothing", false]])("ends a read that it keeps back at once, and empty (it %s)", async (_how, challenge) => {
    const onEOSE = vi.fn();
    const sub = subscriptionManager.subscribe({ filters: NOTES, relayUrls: [HINT], onEOSE });
    const ws = last(HINT);
    ws.open();
    if (challenge) ws.receive("AUTH", "c1");
    ws.receive("CLOSED", ws.reqs()[0], "auth-required: sign in first");
    await settle();
    expect(onEOSE).toHaveBeenCalledWith(expect.objectContaining({ reason: "all-eose" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ws.reqs()).toHaveLength(1); // and does not ask again
    subscriptionManager.close(sub);
  });

  it.each([
    ["a space of theirs is on it", () => relayManager.pinRelay(HINT)],
    ["it is in their relay list", () => relayManager.reconcileUserRelays([{ url: HINT, mode: "read" }])],
    ["their messages come in there", () => { relayManager.connect(HINT); }],
    ["they want to sign in", () => relayManager.signIn(HINT)],
  ])("is signed in to, once, as soon as %s", async (_when, choose) => {
    const sub = read();
    last(HINT).open();
    await refuse(sub);
    expect(signEvent).not.toHaveBeenCalled();
    choose();
    await settle();
    expect(signEvent).toHaveBeenCalledTimes(1);
    last(HINT).receive("OK", "e".repeat(64), true, "");
    expect(last(HINT).reqs()).toEqual([sub, sub]); // what it kept back is read now
    choose();
    await settle();
    expect(signEvent).toHaveBeenCalledTimes(1);
  });

  it("is signed in to as the host of a space even if it was a message inbox first", async () => {
    relayManager.connectPeer(HINT);
    last(HINT).open();
    last(HINT).receive("AUTH", "c1");
    await settle();
    expect(signEvent).not.toHaveBeenCalled();
    relayManager.pinRelay(HINT);
    await settle();
    expect(relayManager.isPeerOnly(HINT)).toBe(false);
    expect(signEvent).toHaveBeenCalledTimes(1);
  });

  it("that refuses a message is left out for that person, as one dialed for the message is", () => {
    read();
    last(HINT).open();
    relayManager.connectPeer(HINT);
    const bob = "b".repeat(64);
    relayManager.publish({ id: "w1", pubkey: "9".repeat(64), created_at: 1, kind: 1059, tags: [["p", bob]], content: "", sig: "0" }, [HINT]);
    last(HINT).receive("OK", "w1", false, "auth-required: sign in first");
    expect(relayManager.refusesWraps(HINT, bob)).toBe(true);
  });
});

describe("a relay that the app picks itself", () => {
  it.each([
    ["the platform relay", APP_RELAY, NOTES],
    ["a bootstrap relay", "wss://relay.damus.io", NOTES],
    ["an indexer relay", INDEXER_RELAYS[0], [{ kinds: [0] }]],
    ["the search relay", SEARCH_RELAY, NOTES],
  ])("is signed in to, as before: %s", async (_which, url, filters) => {
    const sub = read(url, filters);
    last(url).open();
    await refuse(sub, url);
    expect(signEvent).toHaveBeenCalledTimes(1);
  });
});

describe("the preview of a group to import", () => {
  it("asks nobody and keeps waiting, and signs in once the person joins", async () => {
    relayManager.suppressAuth(HINT);
    relayManager.connect(HINT, "read", { transient: true });
    const onEOSE = vi.fn();
    const sub = relayManager.subscribe({ filters: [{ kinds: [39000] }], relayUrls: [HINT], priority: "view", onEvent: noop, onEOSE });
    last(HINT).open();
    await refuse(sub);
    expect(signEvent).not.toHaveBeenCalled();
    expect(onEOSE).not.toHaveBeenCalled();
    relayManager.connect(HINT, "read+write");
    relayManager.signIn(HINT);
    await settle();
    expect(signEvent).toHaveBeenCalledTimes(1);
  });
});
