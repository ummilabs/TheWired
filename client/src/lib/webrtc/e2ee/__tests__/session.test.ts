/**
 * E2EESession wiring: call sessions derive keys and never send envelopes;
 * channel sessions run the key manager over the gift-wrap sender and the
 * inbox. livekit-client, the worker and the sender are all injected/mocked.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { DMMediaKeyEnvelope } from "@ishtarservices/shared-types";

const h = vi.hoisted(() => {
  const set: Array<{ identity: string; keyIndex: number }> = [];
  class BaseKeyProvider {
    constructor(_o: unknown) {}
    protected onSetEncryptionKey(_key: unknown, identity?: string, keyIndex?: number) {
      set.push({ identity: identity!, keyIndex: keyIndex! });
    }
  }
  return { set, BaseKeyProvider, supported: true, relayBack: null as (() => void) | null };
});
vi.mock("livekit-client", () => ({
  BaseKeyProvider: h.BaseKeyProvider,
  createKeyMaterialFromBuffer: async () => ({}),
}));
// The capability check has its own module (and its own test, against the SDK).
vi.mock("../support", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../support")>()),
  e2eeSupported: () => h.supported,
}));
// The real sender pulls in the gift-wrap + relay stack; sessions under test
// get `send` injected.
vi.mock("../mediaKeySender", () => ({ sendMediaKey: vi.fn() }));
vi.mock("../e2eeWorker", () => ({
  createE2EEWorker: () => {
    throw new Error("real worker must not be created in tests");
  },
}));
// The real one follows the whole store (appRelayGap.test.ts).
vi.mock("../appRelayGap", () => ({
  watchAppRelayGap: (onBack: () => void) => {
    h.relayBack = onBack;
    return () => (h.relayBack = null);
  },
}));

// jsdom's ArrayBuffer is a different realm from Node's webcrypto, so the real
// crypto.subtle.importKey rejects it here; production runs in one realm.
const realCrypto = globalThis.crypto;
vi.stubGlobal("crypto", {
  getRandomValues: (a: Uint8Array<ArrayBuffer>) => realCrypto.getRandomValues(a),
  randomUUID: () => realCrypto.randomUUID(),
  subtle: { importKey: async (_f: string, _b: ArrayBuffer, algo: unknown) => ({ algo }) },
});
import { createE2EESession, E2EEUnsupportedError, e2eeSupported } from "../session";
import { deliverMediaKey, resetMediaKeyInbox } from "../mediaKeyInbox";
import { USE_KEY_DELAY_MS, ROTATE_DEBOUNCE_MS } from "../channelKeys";
import { sendMediaKey } from "../mediaKeySender";

const ME = "f".repeat(64);
const PEER = "a".repeat(64);
const B = "b".repeat(64);
const ROOM = "ab".repeat(32);
const SECRET = "01".repeat(32);

function fakeWorker() {
  return { terminate: vi.fn() } as unknown as Worker & { terminate: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  h.set.length = 0;
  h.supported = true;
  h.relayBack = null;
  resetMediaKeyInbox();
});

describe("support gate", () => {
  it("throws E2EEUnsupportedError (and builds nothing) when the WebView can't", () => {
    h.supported = false;
    expect(e2eeSupported()).toBe(false);
    expect(() => createE2EESession({ kind: "channel", roomName: "r" }, ME, { worker: fakeWorker() })).toThrow(
      E2EEUnsupportedError,
    );
  });
});

describe("call session", () => {
  const ctx = { kind: "call" as const, roomId: ROOM, roomSecretKeyHex: SECRET, peerPubkey: PEER };

  it("installs both derived keys before connect and sends no envelopes", async () => {
    const send = vi.fn();
    const worker = fakeWorker();
    const s = createE2EESession(ctx, ME, { worker, send });
    await s.installInitialKeys();
    expect(h.set).toEqual(expect.arrayContaining([{ identity: ME, keyIndex: 0 }, { identity: PEER, keyIndex: 0 }]));
    await s.start([PEER]);
    await s.onParticipantJoined(PEER);
    s.onCannotDecrypt(PEER);
    s.onParticipantLeft(PEER);
    expect(send).not.toHaveBeenCalled();
    expect(h.relayBack).toBeNull(); // no key of a call goes over a relay
  });

  it("re-asserts the keys on reconnect and terminates the worker once on dispose", async () => {
    const worker = fakeWorker();
    const s = createE2EESession(ctx, ME, { worker });
    await s.installInitialKeys();
    h.set.length = 0;
    await s.onReconnected();
    expect(h.set.map((c) => c.identity).sort()).toEqual([PEER, ME].sort());
    s.dispose();
    s.dispose();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    h.set.length = 0;
    await s.onReconnected();
    expect(h.set).toHaveLength(0);
  });
});

describe("channel session", () => {
  const ctx = { kind: "channel" as const, roomName: "space:chan" };

  it("fans our key out on start, installs inbox keys, rotates on leave, and unhooks on dispose", async () => {
    vi.useFakeTimers();
    try {
      const sends: Array<{ to: string; env: DMMediaKeyEnvelope }> = [];
      const send = vi.fn(async (to: string, env: DMMediaKeyEnvelope) => {
        sends.push({ to, env });
      });
      const worker = fakeWorker();
      const installedFrom: string[] = [];
      const s = createE2EESession(ctx, ME, {
        worker,
        send,
        onRemoteKeyInstalled: (sender) => installedFrom.push(sender),
      });
      await s.installInitialKeys(); // no-op for channels
      expect(h.set).toHaveLength(0);

      // A peer's key that lands while we are still connecting (before start)
      // is installed, not lost.
      const early: DMMediaKeyEnvelope = { v: 1, room: "space:chan", keys: [{ idx: 0, key: "0c".repeat(32) }], ts: Date.now() };
      expect(deliverMediaKey(B, early, "w0")).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.set).toContainEqual({ identity: B, keyIndex: 0 });
      h.set.length = 0;

      await s.start([PEER, B]);
      expect(h.set).toEqual([{ identity: ME, keyIndex: 0 }]);
      expect(sends.map((x) => x.to).sort()).toEqual([PEER, B].sort());

      // An envelope arriving through the pipeline lands in the provider.
      const env: DMMediaKeyEnvelope = { v: 1, room: "space:chan", keys: [{ idx: 2, key: "0a".repeat(32) }], ts: Date.now() };
      expect(deliverMediaKey(PEER, env, "w1")).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.set).toContainEqual({ identity: PEER, keyIndex: 2 });

      // Wrong room: dropped (bound to the session's own room name).
      deliverMediaKey(B, { ...env, room: "other" }, "w2");
      await vi.advanceTimersByTimeAsync(0);
      expect(h.set.find((c) => c.identity === B && c.keyIndex === 2)).toBeUndefined();
      // The room hears about accepted keys only (it retires a stale
      // "could not decrypt" banner on them), never about a dropped one.
      expect(installedFrom).toEqual([B, PEER]);

      // Leave → rotation to the remaining member, then the encoder switch.
      sends.length = 0;
      s.onParticipantLeft(PEER);
      await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
      // Everything in that window goes to B alone, and key 1 reached B
      // (envelope + repeat) before our encoder moved onto it.
      expect([...new Set(sends.map((x) => x.to))]).toEqual([B]);
      expect(sends.filter((x) => x.env.keys.some((k) => k.idx === 1)).length).toBeGreaterThanOrEqual(2);
      expect(h.set[h.set.length - 1]).toEqual({ identity: ME, keyIndex: 1 });

      s.dispose();
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      // After dispose the inbox no longer reaches this session.
      expect(deliverMediaKey(B, { ...env, ts: Date.now() }, "w3")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a channel session in which keys were missed", () => {
  it("hands ours to a member it cannot decrypt, and to everyone when the app relay is back", async () => {
    vi.useFakeTimers();
    try {
      const to: string[] = [];
      const s = createE2EESession({ kind: "channel", roomName: "space:chan" }, ME, {
        worker: fakeWorker(),
        send: async (person) => void to.push(person),
      });
      await s.start([PEER, B]);
      for (const peer of [PEER, B]) {
        const keys = [{ idx: 0, key: "0a".repeat(32) }];
        deliverMediaKey(peer, { v: 1, room: "space:chan", keys, ts: Date.now() }, `w-${peer}`);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      to.length = 0;
      s.onCannotDecrypt(PEER);
      expect(to).toEqual([PEER]);
      h.relayBack!();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(to).toEqual([PEER, PEER, B, PEER, B]);
      s.dispose();
      expect(h.relayBack).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a key that waited for our signer", () => {
  it("is judged by when it arrived: needing no answer then, it gets none a minute later", async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(async () => {});
      const s = createE2EESession({ kind: "channel", roomName: "space:chan" }, ME, { worker: fakeWorker(), send });
      const keyMadeAt = (ts: number) => ({ v: 1 as const, room: "space:chan", keys: [{ idx: 0, key: "0a".repeat(32) }], ts });
      await s.start([PEER]);
      deliverMediaKey(PEER, keyMadeAt(Date.now()), "first");
      await vi.advanceTimersByTimeAsync(10_000);
      const arrivedAt = Date.now();
      await vi.advanceTimersByTimeAsync(60_000);
      send.mockClear();
      deliverMediaKey(PEER, keyMadeAt(arrivedAt), "waited", arrivedAt);
      expect(send).not.toHaveBeenCalled();
      deliverMediaKey(PEER, keyMadeAt(Date.now()), "did not");
      expect(send).toHaveBeenCalledTimes(1);
      s.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a participant's second device", () => {
  it("is reported by its own identity, and our own envelope read back is not reported at all", async () => {
    const installedFrom: string[] = [];
    const s = createE2EESession({ kind: "channel", roomName: "space:chan" }, ME, {
      worker: fakeWorker(),
      send: vi.fn(async () => {}),
      onRemoteKeyInstalled: (identity) => installedFrom.push(identity),
    });
    const env = { room: "space:chan", keys: [{ idx: 0, key: "0a".repeat(32) }], ts: Date.now() };
    deliverMediaKey(PEER, { v: 2, device: "phone", ...env }, "d1");
    deliverMediaKey(ME, { v: 1, ...env }, "d2");
    await vi.waitFor(() => expect(h.set).toEqual([{ identity: `${PEER}:phone`, keyIndex: 0 }]));
    expect(installedFrom).toEqual([`${PEER}:phone`]);
    s.dispose();
  });
});

describe("account binding", () => {
  it("the default sender seals as the session's own account, never whoever is logged in later", async () => {
    vi.mocked(sendMediaKey).mockClear();
    const session = createE2EESession({ kind: "channel", roomName: "s:c" }, ME, {
      worker: fakeWorker(),
      supported: true,
    });
    await session.start([PEER]);
    expect(vi.mocked(sendMediaKey).mock.calls[0]?.[0]).toBe(PEER);
    expect(vi.mocked(sendMediaKey).mock.calls[0]?.[2]).toBe(ME);
    session.dispose();
  });
});

