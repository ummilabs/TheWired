/**
 * How long the app relay was away, read from the real store, and the whole way
 * from there: session, key manager and sender, up to the wrap.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const h = vi.hoisted(() => ({ wrap: vi.fn(async (..._a: unknown[]) => ({ wrap: { id: "w" } })) }));
vi.mock("@/lib/nostr/giftWrap", () => ({
  buildRumor: vi.fn(async (from: string) => ({ pubkey: from })),
  createGiftWrappedDM: (...a: unknown[]) => h.wrap(...a),
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: {
    connect: vi.fn(),
    isConnected: () => true,
    publishTracked: vi.fn(() => ({ accepted: Promise.resolve("wss://app.test") })),
    onReconnect: vi.fn(() => () => {}),
  },
}));
vi.mock("@/lib/nostr/dmRelayList", () => ({ APP_RELAY_URL: "wss://app.test" }));
vi.mock("livekit-client", () => ({ BaseKeyProvider: class {} }));
vi.mock("../e2eeWorker", () => ({ createE2EEWorker: vi.fn() }));

import { watchAppRelayGap, APP_RELAY_GAP_MS } from "../appRelayGap";
import { createE2EESession } from "../session";
import { GAP_SPREAD_MS, RESEND_DELAY_MS } from "../channelKeys";
import { deliverMediaKey, resetMediaKeyInbox } from "../mediaKeyInbox";
import type { NostrKeyProvider } from "../NostrKeyProvider";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { addRelay, clearRelayConnections, setRelayStatus } from "@/store/slices/relaysSlice";
import type { RelayStatus } from "@/types/relay";

const APP = "wss://app.test";
const ME = "f".repeat(64);
const PEERS = ["a".repeat(64), "b".repeat(64)];

const add = (url: string, status: RelayStatus) =>
  store.dispatch(addRelay({ url, status, mode: "read+write", latencyMs: 0, eventCount: 0 }));
const appRelay = (status: RelayStatus) => store.dispatch(setRelayStatus({ url: APP, status }));
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  store.dispatch(resetAll());
  resetMediaKeyInbox();
  h.wrap.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("watchAppRelayGap", () => {
  let onBack: ReturnType<typeof vi.fn<() => void>>;
  let stop: () => void;
  const watch = () => {
    onBack = vi.fn<() => void>();
    stop = watchAppRelayGap(onBack);
  };
  afterEach(() => stop());

  it("tells when the app relay is back after more than 30 s, not after less", async () => {
    expect(APP_RELAY_GAP_MS).toBe(30_000);
    add(APP, "connected");
    watch();
    appRelay("disconnected");
    await pass(APP_RELAY_GAP_MS);
    appRelay("connected");
    expect(onBack).not.toHaveBeenCalled();

    // Counted anew, from the loss and through every attempt that fails.
    appRelay("disconnected");
    await pass(10_000);
    appRelay("connecting");
    await pass(10_000);
    appRelay("error");
    appRelay("disconnected");
    await pass(10_001);
    appRelay("connecting");
    expect(onBack).not.toHaveBeenCalled();
    appRelay("connected");
    expect(onBack).toHaveBeenCalledTimes(1);
    await pass(600_000);
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("counts a relay that was away when we joined from then on", async () => {
    watch(); // no row for it yet
    await pass(APP_RELAY_GAP_MS + 1);
    add(APP, "connected");
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("does not care about other relays", async () => {
    add(APP, "connected");
    add("wss://other.test", "disconnected");
    watch();
    await pass(60_000);
    store.dispatch(setRelayStatus({ url: "wss://other.test", status: "connected" }));
    expect(onBack).not.toHaveBeenCalled();
  });

  it("takes a dropped row for a lost connection, and is silent once stopped", async () => {
    add(APP, "connected");
    watch();
    store.dispatch(clearRelayConnections());
    await pass(60_000);
    stop();
    add(APP, "connected");
    expect(onBack).not.toHaveBeenCalled();
  });
});

describe("in a voice channel", () => {
  /** We are in the channel, everyone has everyone's key; then the relay goes. */
  async function joinedAndCutOff() {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    add(APP, "connected");
    const session = createE2EESession({ kind: "channel", roomName: "space:chan" }, ME, {
      supported: true,
      worker: { terminate: vi.fn() } as unknown as Worker,
      provider: { setSenderKey: vi.fn(async () => {}) } as unknown as NostrKeyProvider,
    });
    await session.start(PEERS);
    for (const peer of PEERS) {
      const env = { v: 1 as const, room: "space:chan", keys: [{ idx: 0, key: "0a".repeat(32) }], ts: Date.now() };
      expect(deliverMediaKey(peer, env, `wrap-of-${peer}`)).toBe(true);
    }
    await pass(RESEND_DELAY_MS);
    h.wrap.mockClear();
    appRelay("disconnected");
    return session;
  }
  const wrappedFor = () => h.wrap.mock.calls.map((c) => c[1]);

  it("our key goes to everyone again after a minute, and not after 20 s", async () => {
    const session = await joinedAndCutOff();
    await pass(20_000);
    appRelay("connected");
    await pass(10_000);
    expect(wrappedFor()).toEqual([]);

    appRelay("disconnected");
    await pass(31_000);
    appRelay("connected");
    await pass(GAP_SPREAD_MS);
    expect(wrappedFor()).toEqual(PEERS);
    session.dispose();
  });

  it("nothing is sealed when the account has changed meanwhile, or the session is over", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = await joinedAndCutOff();
    await pass(40_000);
    store.dispatch(login({ pubkey: "e".repeat(64), signerType: "nip07" }));
    appRelay("connected");
    await pass(10_000);
    expect(wrappedFor()).toEqual([]);

    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    appRelay("disconnected");
    await pass(40_000);
    session.dispose();
    appRelay("connected");
    await pass(600_000);
    expect(wrappedFor()).toEqual([]);
  });
});
