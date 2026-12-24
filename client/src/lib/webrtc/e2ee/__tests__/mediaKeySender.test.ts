/**
 * The media-key seal is signed by whichever signer is active. A session that
 * outlived its account (switch mid-call) used to seal its room key with the
 * NEXT account's key: every room participant learned the two accounts are
 * the same person, and dropped the envelope anyway (sender ≠ identity).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { DMMediaKeyEnvelope } from "@ishtarservices/shared-types";

const h = vi.hoisted(() => ({
  wrap: vi.fn(async (..._a: unknown[]) => ({ wrap: { id: "w" } })),
  publish: vi.fn(),
  connect: vi.fn(),
  /** The relay that took the tracked publish, or null for none. */
  accepted: "wss://app.test" as string | null,
  /** The app relay has not said yes or no (silent, or rate-limited). */
  undecided: false,
  publishTracked: vi.fn(),
  appRelayUp: true,
  inbox: vi.fn(async (): Promise<string[] | undefined> => ["wss://inbox.test", "wss://app.test"]),
}));
vi.mock("@/lib/nostr/giftWrap", () => ({
  buildRumor: vi.fn(async (from: string) => ({ pubkey: from })),
  createGiftWrappedDM: (...a: unknown[]) => h.wrap(...a),
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: {
    publish: (...a: unknown[]) => h.publish(...a),
    connect: (...a: unknown[]) => h.connect(...a),
    isConnected: () => h.appRelayUp,
    publishTracked: (...a: unknown[]) => {
      h.publishTracked(...a);
      return { accepted: h.undecided ? new Promise(() => {}) : Promise.resolve(h.accepted) };
    },
    onReconnect: vi.fn(() => () => {}),
    subscribe: vi.fn(() => "sub"),
    closeSubscription: vi.fn(),
    getWriteRelays: vi.fn(() => []),
  },
}));
vi.mock("@/lib/nostr/dmRelayList", () => ({
  APP_RELAY_URL: "wss://app.test",
  getDMRelaysForPublish: () => h.inbox(),
  fallbackDMRelays: vi.fn(() => ["wss://write.test", "wss://host.test", "wss://app.test/"]),
}));

import { sendMediaKey } from "../mediaKeySender";
import { USE_KEY_DELAY_MS } from "../channelKeys";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { addSpace } from "@/store/slices/spacesSlice";
import type { Space } from "@/types/space";

const A = "a".repeat(64);
const B = "b".repeat(64);
const PEER = "c".repeat(64);
const ENV = { v: 1, room: "space-1:voice" } as unknown as DMMediaKeyEnvelope;

beforeEach(() => {
  store.dispatch(resetAll());
  h.wrap.mockClear();
  h.publish.mockClear();
  h.connect.mockClear();
  h.publishTracked.mockClear();
  h.inbox.mockClear();
  h.accepted = "wss://app.test";
  h.appRelayUp = true;
  h.undecided = false;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("sendMediaKey", () => {
  it("seals and publishes when the session's account is the logged-in one", async () => {
    store.dispatch(login({ pubkey: A, signerType: "nip07" }));
    await sendMediaKey(PEER, ENV, A);
    expect(h.wrap).toHaveBeenCalledTimes(1);
    expect(h.publishTracked).toHaveBeenCalledTimes(1);
  });

  it("goes to the app relay and the space's host relay, not to the recipient's inbox relays", async () => {
    store.dispatch(login({ pubkey: A, signerType: "nip07" }));
    store.dispatch(addSpace({ id: "space-1", hostRelay: "wss://host.test/", name: "s" } as Space));
    await sendMediaKey(PEER, ENV, A);
    await settle();
    const [wrap, urls, opts] = h.publishTracked.mock.calls[0];
    expect(wrap).toEqual({ id: "w" });
    expect(urls).toEqual(["wss://app.test", "wss://host.test"]);
    // The host relay taking it proves nothing: receivers read the app relay.
    expect(opts.countAs).toEqual(["wss://app.test"]);
    expect(h.connect.mock.calls.map((c) => c[0])).toEqual(urls);
    expect(h.inbox).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
  });

  it("asks the app relay once when it also hosts the space", async () => {
    store.dispatch(login({ pubkey: A, signerType: "nip07" }));
    store.dispatch(addSpace({ id: "space-1", hostRelay: "wss://app.test", name: "s" } as Space));
    await sendMediaKey(PEER, ENV, A);
    expect(h.publishTracked.mock.calls[0][1]).toEqual(["wss://app.test"]);
  });

  it("falls back to the recipient's inbox relays when the app relay did not take the key", async () => {
    h.accepted = null;
    store.dispatch(login({ pubkey: A, signerType: "nip07" }));
    await sendMediaKey(PEER, ENV, A);
    await settle();
    expect(h.publish).toHaveBeenCalledWith({ id: "w" }, ["wss://inbox.test"]);
  });

  it("asks the inbox relays in time for the new key to be used, and at once while the app relay is down", async () => {
    vi.useFakeTimers();
    try {
      h.undecided = true;
      store.dispatch(login({ pubkey: A, signerType: "nip07" }));
      await sendMediaKey(PEER, ENV, A);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.publish).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(USE_KEY_DELAY_MS / 2 - 1_000);
      expect(h.publish).toHaveBeenCalledTimes(1);
      h.appRelayUp = false;
      await sendMediaKey(PEER, ENV, A);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.publish).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the fallback does not end the app relay's own re-sends after a rate limit", async () => {
    store.dispatch(login({ pubkey: A, signerType: "nip07" }));
    await sendMediaKey(PEER, ENV, A);
    // publishTracked re-sends 1.5 s and 4.5 s after the first refusal, and
    // drops what is due after its timeout.
    expect(h.publishTracked.mock.calls[0][2].timeout).toBeGreaterThan(4_500);
  });

  it("does not fall back over the next account's sockets after a switch", async () => {
    h.accepted = null;
    store.dispatch(login({ pubkey: A, signerType: "nip07" }));
    // Switched before the app relay's answer was due.
    await sendMediaKey(PEER, ENV, A);
    store.dispatch(login({ pubkey: B, signerType: "nip07" }));
    await settle();
    expect(h.publish).not.toHaveBeenCalled();
    // Switched while the relay list was being looked up.
    store.dispatch(login({ pubkey: A, signerType: "nip07" }));
    h.inbox.mockImplementationOnce(async () => {
      store.dispatch(login({ pubkey: B, signerType: "nip07" }));
      return ["wss://inbox.test"];
    });
    await sendMediaKey(PEER, ENV, A);
    await settle();
    expect(h.publish).not.toHaveBeenCalled();
  });

  it("asks our write relays for a recipient without a relay list, not the ones already asked", async () => {
    h.accepted = null;
    h.inbox.mockResolvedValueOnce(undefined);
    store.dispatch(login({ pubkey: A, signerType: "nip07" }));
    store.dispatch(addSpace({ id: "space-1", hostRelay: "wss://host.test/", name: "s" } as Space));
    await sendMediaKey(PEER, ENV, A);
    await settle();
    expect(h.publish).toHaveBeenCalledWith({ id: "w" }, ["wss://write.test"]);
  });

  it("a failing lookup does not throw anywhere", async () => {
    h.accepted = null;
    store.dispatch(login({ pubkey: A, signerType: "nip07" }));
    h.inbox.mockRejectedValueOnce(new Error("offline"));
    await sendMediaKey(PEER, ENV, A);
    await settle();
    expect(h.publish).not.toHaveBeenCalled();
  });

  it("refuses to seal for another account's session (account switched mid-call)", async () => {
    store.dispatch(login({ pubkey: B, signerType: "nip07" }));
    await expect(sendMediaKey(PEER, ENV, A)).rejects.toThrow(/Account changed/);
    expect(h.wrap).not.toHaveBeenCalled();
    expect(h.publishTracked).not.toHaveBeenCalled();
  });

  it("refuses when nobody is logged in", async () => {
    await expect(sendMediaKey(PEER, ENV, A)).rejects.toThrow(/Not logged in/);
    expect(h.wrap).not.toHaveBeenCalled();
  });
});
