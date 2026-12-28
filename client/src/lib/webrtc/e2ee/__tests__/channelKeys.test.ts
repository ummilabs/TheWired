/**
 * Channel key rotation state machine (docs/E2EE_CALLS.md §4).
 *
 * Pure deps: no LiveKit, no gift wraps. Fake timers drive the debounce,
 * the use-key delay and the periodic rotation.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { bytesToHex } from "@noble/hashes/utils";
import type { DMMediaKeyEnvelope } from "@ishtarservices/shared-types";
import {
  ChannelKeyManager,
  USE_KEY_DELAY_MS,
  ROTATE_DEBOUNCE_MS,
  PERIODIC_ROTATE_MS,
  RESEND_DELAY_MS,
  ANSWER_AFTER_MS,
  ASK_EVERY_MS,
  FREQUENT_ASKS,
  ASK_LATER_MS,
  GAP_SPREAD_MS,
  KEY_SETTLE_MS,
} from "../channelKeys";

const ME = "f".repeat(64);
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const ROOM = "space:chan";

type SetKeyCall = { identity: string; key: string; idx: number };
type SendCall = { to: string; env: DMMediaKeyEnvelope };

interface HarnessOptions {
  now?: () => number;
  random?: () => number;
  myDevice?: string;
  /** What the sender does after the send was recorded. */
  send?: (to: string) => Promise<void>;
}

function harness(opts: HarnessOptions = {}) {
  const setKeys: SetKeyCall[] = [];
  const sends: SendCall[] = [];
  let counter = 0;
  const random32 = () => {
    const out = new Uint8Array(32);
    out.fill(++counter);
    return out;
  };
  let clock = 1_000_000;
  const now = opts.now ?? (() => clock);
  const warn = vi.fn();
  const mgr = new ChannelKeyManager({
    roomName: ROOM,
    myPubkey: ME,
    myDevice: opts.myDevice,
    sink: {
      async setSenderKey(identity, keyBytes, keyIndex) {
        setKeys.push({ identity, key: bytesToHex(keyBytes), idx: keyIndex });
      },
    },
    send: async (to, env) => {
      sends.push({ to, env });
      await opts.send?.(to);
    },
    random32,
    random: opts.random,
    now,
    warn,
  });
  return {
    mgr,
    setKeys,
    sends,
    warn,
    tick(ms: number) {
      clock += ms;
    },
    myKeyAt: (idx: number) => setKeys.find((c) => c.identity === ME && c.idx === idx)?.key,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("start", () => {
  it("installs key 0 locally and hands it to everyone already present", async () => {
    const h = harness();
    await h.mgr.start([A, B]);
    expect(h.mgr.currentIndex).toBe(0);
    expect(h.setKeys).toEqual([{ identity: ME, key: h.myKeyAt(0), idx: 0 }]);
    expect(h.sends.map((s) => s.to).sort()).toEqual([A, B]);
    for (const s of h.sends) {
      expect(s.env).toEqual({ v: 1, room: ROOM, keys: [{ idx: 0, key: h.myKeyAt(0) }], ts: 1_000_000 });
    }
  });

  it("ignores non-pubkey identities and ourselves", async () => {
    const h = harness();
    await h.mgr.start(["agent-bot", ME, A]);
    expect(h.sends.map((s) => s.to)).toEqual([A]);
    expect(h.mgr.memberCount).toBe(1);
  });
});

describe("join", () => {
  it("sends the current key to the joiner only", async () => {
    const h = harness();
    await h.mgr.start([A]);
    h.sends.length = 0;
    await h.mgr.onParticipantJoined(B);
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0].to).toBe(B);
    expect(h.sends[0].env.keys).toEqual([{ idx: 0, key: h.myKeyAt(0) }]);
    expect(h.mgr.currentIndex).toBe(0); // no rotation on join
  });
});

describe("belt-and-braces re-send", () => {
  it("repeats the hand-over to a joiner once after RESEND_DELAY_MS with a fresh ts", async () => {
    const h = harness();
    await h.mgr.start([A]);
    h.sends.length = 0;
    await h.mgr.onParticipantJoined(B);
    expect(h.sends.map((s) => s.to)).toEqual([B]);
    h.tick(RESEND_DELAY_MS);
    await vi.advanceTimersByTimeAsync(RESEND_DELAY_MS);
    const toB = h.sends.filter((s) => s.to === B);
    expect(toB).toHaveLength(2);
    expect(toB[1].env.keys).toEqual(toB[0].env.keys);
    expect(toB[1].env.ts).toBeGreaterThan(toB[0].env.ts);
  });

  it("repeats the initial fan-out and the rotation key, but not to members who left", async () => {
    const h = harness();
    await h.mgr.start([A, B]);
    await vi.advanceTimersByTimeAsync(RESEND_DELAY_MS);
    expect(h.sends.map((s) => s.to).sort()).toEqual([A, A, B, B]);
    h.sends.length = 0;
    h.mgr.onParticipantLeft(A);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + RESEND_DELAY_MS);
    // First: the rotation envelope (idx 1). Then the repeat, still BEFORE the
    // encoder switch, so it carries the current key and the pending one —
    // both only to B.
    expect(h.sends.map((s) => s.to)).toEqual([B, B]);
    expect(h.sends[0].env.keys.map((k) => k.idx)).toEqual([1]);
    expect(h.sends[1].env.keys.map((k) => k.idx)).toEqual([0, 1]);
    expect(h.mgr.currentIndex).toBe(0);
  });

  it("gets the repeat out before the encoder switches to the new key", async () => {
    // pre-fix: the switch came 2 s after the first envelope and the repeat
    // 3 s after it, so a receiver that missed the first one (or was still
    // working through its signer queue) dropped every frame until the repeat
    // landed — people going silent for a moment each time someone left.
    expect(RESEND_DELAY_MS).toBeLessThan(USE_KEY_DELAY_MS);
    const h = harness();
    await h.mgr.start([A, B]);
    await vi.advanceTimersByTimeAsync(RESEND_DELAY_MS);
    h.sends.length = 0;
    h.mgr.onParticipantLeft(A);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS - 1);
    // Both hand-overs of key 1 are out and our encoder is still on key 0.
    expect(h.sends.filter((s) => s.env.keys.some((k) => k.idx === 1))).toHaveLength(2);
    expect(h.mgr.currentIndex).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.mgr.currentIndex).toBe(1);
  });

  it("is cancelled by dispose and skips a joiner who already left", async () => {
    const h = harness();
    await h.mgr.start([]);
    await h.mgr.onParticipantJoined(B);
    h.mgr.onParticipantLeft(B);
    h.sends.length = 0;
    await vi.advanceTimersByTimeAsync(RESEND_DELAY_MS);
    expect(h.sends).toHaveLength(0);
    await h.mgr.onParticipantJoined(A);
    h.mgr.dispose();
    h.sends.length = 0;
    await vi.advanceTimersByTimeAsync(RESEND_DELAY_MS);
    expect(h.sends).toHaveLength(0);
  });
});

describe("leave → rotate", () => {
  it("distributes the next key to the remaining members BEFORE switching the encoder", async () => {
    const h = harness();
    await h.mgr.start([A, B]);
    h.sends.length = 0;
    h.mgr.onParticipantLeft(A);
    expect(h.sends).toHaveLength(0); // debounced
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS);
    // Envelope with idx 1 went to B only (A left).
    expect(h.sends.map((s) => s.to)).toEqual([B]);
    expect(h.sends[0].env.keys).toEqual([{ idx: 1, key: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(h.mgr.nextIndex).toBe(1);
    // Encoder still on 0 until the use-key delay elapses.
    expect(h.mgr.currentIndex).toBe(0);
    expect(h.setKeys.filter((c) => c.identity === ME)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(USE_KEY_DELAY_MS);
    expect(h.mgr.currentIndex).toBe(1);
    expect(h.mgr.nextIndex).toBe(-1);
    expect(h.setKeys[h.setKeys.length - 1]).toEqual({ identity: ME, key: h.sends[0].env.keys[0].key, idx: 1 });
  });

  it("collapses a burst of leaves into one rotation", async () => {
    const h = harness();
    await h.mgr.start([A, B, C]);
    await vi.advanceTimersByTimeAsync(RESEND_DELAY_MS); // let the start repeat go
    h.sends.length = 0;
    h.mgr.onParticipantLeft(A);
    await vi.advanceTimersByTimeAsync(100);
    h.mgr.onParticipantLeft(B);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
    // One rotation (its envelope plus the repeat), only to C.
    expect(h.sends.map((s) => s.to)).toEqual([C, C]);
    expect(h.sends.filter((s) => s.env.keys.some((k) => k.idx === 2))).toHaveLength(0);
    expect(h.mgr.currentIndex).toBe(1);
  });

  it("a joiner during a rotation gets both the current and the next key", async () => {
    const h = harness();
    await h.mgr.start([A, B]);
    h.mgr.onParticipantLeft(A);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS);
    h.sends.length = 0;
    await h.mgr.onParticipantJoined(C);
    expect(h.sends[0].to).toBe(C);
    expect(h.sends[0].env.keys.map((k) => k.idx)).toEqual([0, 1]);
  });

  it("a leave during a rotation queues another rotation after the switch", async () => {
    const h = harness();
    await h.mgr.start([A, B, C]);
    h.mgr.onParticipantLeft(A);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS);
    expect(h.mgr.nextIndex).toBe(1);
    h.mgr.onParticipantLeft(B); // B already holds key 1
    await vi.advanceTimersByTimeAsync(USE_KEY_DELAY_MS);
    expect(h.mgr.currentIndex).toBe(1);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
    expect(h.mgr.currentIndex).toBe(2);
    // Only C ever received key 2 (the rotation envelope plus its repeat).
    const k2 = h.sends.filter((s) => s.env.keys.some((k) => k.idx === 2));
    expect([...new Set(k2.map((s) => s.to))]).toEqual([C]);
  });

  it("does not rotate when nobody is left", async () => {
    const h = harness();
    await h.mgr.start([A]);
    h.mgr.onParticipantLeft(A);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
    expect(h.mgr.currentIndex).toBe(0);
  });

  it("wraps the index at 256", async () => {
    const h = harness();
    await h.mgr.start([A]);
    for (let i = 0; i < 256; i++) {
      // Every rotation needs a member present; re-add A each time.
      await h.mgr.onParticipantJoined(A);
      h.mgr.onParticipantLeft(A);
      await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
    }
    expect(h.mgr.currentIndex).toBe(0);
  });

  it("rotates periodically during a long session", async () => {
    const h = harness();
    await h.mgr.start([A]);
    await vi.advanceTimersByTimeAsync(PERIODIC_ROTATE_MS + ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
    expect(h.mgr.currentIndex).toBe(1);
  });
});

describe("remote keys", () => {
  const env = (over: Partial<DMMediaKeyEnvelope> = {}): DMMediaKeyEnvelope => ({
    v: 1,
    room: ROOM,
    keys: [{ idx: 3, key: "0a".repeat(32) }],
    ts: 1_000_000,
    ...over,
  });

  it("installs every key under the sender identity", async () => {
    const h = harness();
    await h.mgr.start([A]);
    expect(h.mgr.onRemoteKey(A, env({ keys: [{ idx: 3, key: "0a".repeat(32) }, { idx: 4, key: "0b".repeat(32) }] }))).toBe("installed");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.setKeys.filter((c) => c.identity === A)).toEqual([
      { identity: A, key: "0a".repeat(32), idx: 3 },
      { identity: A, key: "0b".repeat(32), idx: 4 },
    ]);
  });

  it("accepts keys from a participant we have not seen join yet (envelope raced the roster)", async () => {
    const h = harness();
    await h.mgr.start([]);
    expect(h.mgr.onRemoteKey(C, env())).toBe("installed");
  });

  it("binds envelopes to this room", async () => {
    const h = harness();
    await h.mgr.start([A]);
    expect(h.mgr.onRemoteKey(A, env({ room: "other:room" }))).toBe("wrong_room");
    expect(h.setKeys.filter((c) => c.identity === A)).toHaveLength(0);
  });

  it("drops envelopes outside the clock-skew window", async () => {
    const h = harness();
    await h.mgr.start([A]);
    expect(h.mgr.onRemoteKey(A, env({ ts: 1_000_000 - 121_000 }))).toBe("skew");
    expect(h.mgr.onRemoteKey(A, env({ ts: 1_000_000 + 121_000 }))).toBe("skew");
    expect(h.mgr.onRemoteKey(A, env({ ts: 1_000_000 + 60_000 }))).toBe("installed");
  });

  it("judges that window by when an envelope arrived, however much later our signer opened it", async () => {
    const h = harness();
    await h.mgr.start([A]);
    h.tick(600_000);
    expect(h.mgr.onRemoteKey(A, env(), 1_000_000 + 120_000)).toBe("installed");
    expect(h.mgr.onRemoteKey(A, env(), 1_000_000 - 120_000)).toBe("installed");
    // Served again after its time, the same envelope is refused as before.
    expect(h.mgr.onRemoteKey(A, env(), 1_000_000 + 120_001)).toBe("skew");
    expect(h.mgr.onRemoteKey(A, env())).toBe("skew");
  });

  it("drops one that arrived in time but is opened after a newer one of that device", async () => {
    const h = harness();
    await h.mgr.start([A]);
    const older = env({ ts: 1_000_000, keys: [{ idx: 0, key: "0a".repeat(32) }] });
    const newer = env({ ts: 1_090_000, keys: [{ idx: 0, key: "0b".repeat(32) }] });
    h.tick(200_000);
    expect(h.mgr.onRemoteKey(A, newer, 1_091_000)).toBe("installed");
    expect(h.mgr.onRemoteKey(A, older, 1_001_000)).toBe("stale");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.setKeys.filter((c) => c.identity === A)).toEqual([{ identity: A, key: "0b".repeat(32), idx: 0 }]);
  });

  it("drops an older envelope after a newer one (per sender), keeps equal timestamps", async () => {
    const h = harness();
    await h.mgr.start([A, B]);
    expect(h.mgr.onRemoteKey(A, env({ ts: 1_000_500 }))).toBe("installed");
    expect(h.mgr.onRemoteKey(A, env({ ts: 1_000_400 }))).toBe("stale");
    expect(h.mgr.onRemoteKey(A, env({ ts: 1_000_500 }))).toBe("installed");
    // Independent per sender.
    expect(h.mgr.onRemoteKey(B, env({ ts: 1_000_400 }))).toBe("installed");
  });

  it("never installs over our own key, and rejects non-pubkey senders", async () => {
    const h = harness();
    await h.mgr.start([A]);
    expect(h.mgr.onRemoteKey(ME, env())).toBe("own");
    expect(h.mgr.onRemoteKey("bot", env())).toBe("bad_sender");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.setKeys).toEqual([{ identity: ME, key: h.myKeyAt(0), idx: 0 }]);
  });

  it("forgets the per-sender timestamp when they leave, so a rejoin with a reset clock works", async () => {
    const h = harness();
    await h.mgr.start([A]);
    expect(h.mgr.onRemoteKey(A, env({ ts: 1_000_900 }))).toBe("installed");
    h.mgr.onParticipantLeft(A);
    await h.mgr.onParticipantJoined(A);
    expect(h.mgr.onRemoteKey(A, env({ ts: 1_000_100 }))).toBe("installed");
  });
});

describe("a person with more than one device", () => {
  const A_PHONE = `${A}:phone`;
  const MY_PHONE = `${ME}:phone`;
  const key = (fill: string) => fill.repeat(32);
  const from = (device: string | undefined, fill: string, ts = 1_000_000): DMMediaKeyEnvelope => ({
    ...(device ? { v: 2, device } : { v: 1 }),
    room: ROOM,
    keys: [{ idx: 0, key: key(fill) }],
    ts,
  });

  it("gets one envelope, which all their devices read", async () => {
    const h = harness();
    await h.mgr.start([A, A_PHONE, B]);
    expect(h.mgr.memberCount).toBe(3);
    expect(h.sends.map((s) => s.to).sort()).toEqual([A, B]);
  });

  it("gets our key again when a second device joins: it was not here for the first", async () => {
    const h = harness();
    await h.mgr.start([A]);
    h.sends.length = 0;
    await h.mgr.onParticipantJoined(A_PHONE);
    expect(h.sends.map((s) => s.to)).toEqual([A]);
  });

  it("has a key per device, neither replacing or outdating the other", async () => {
    const h = harness();
    await h.mgr.start([A, A_PHONE]);
    expect(h.mgr.onRemoteKey(A, from(undefined, "0a", 1_000_900))).toBe("installed");
    expect(h.mgr.onRemoteKey(A, from("phone", "0b", 1_000_100))).toBe("installed");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.setKeys.filter((c) => c.identity !== ME)).toEqual([
      { identity: A, key: key("0a"), idx: 0 },
      { identity: A_PHONE, key: key("0b"), idx: 0 },
    ]);
  });

  it("is shut out by a new key when the last device leaves, not the first", async () => {
    const h = harness();
    await h.mgr.start([A, A_PHONE, B]);
    h.mgr.onParticipantLeft(A);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
    expect(h.mgr.currentIndex).toBe(0);
    h.sends.length = 0;
    h.mgr.onParticipantLeft(A_PHONE);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
    expect(h.mgr.currentIndex).toBe(1);
    expect([...new Set(h.sends.map((s) => s.to))]).toEqual([B]);
  });

  it("may be ourselves: our phone gets our key, we get its key, and its leaving changes nothing", async () => {
    const h = harness();
    await h.mgr.start([B]);
    h.sends.length = 0;
    await h.mgr.onParticipantJoined(MY_PHONE);
    expect(h.sends.map((s) => s.to)).toEqual([ME]);
    // What we sent comes back to us as well; what the phone sent is new.
    expect(h.mgr.onRemoteKey(ME, h.sends[0].env)).toBe("own");
    expect(h.mgr.onRemoteKey(ME, from("phone", "0c"))).toBe("installed");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.setKeys.filter((c) => c.identity !== ME)).toEqual([{ identity: MY_PHONE, key: key("0c"), idx: 0 }]);
    h.mgr.onParticipantLeft(MY_PHONE);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
    expect(h.mgr.currentIndex).toBe(0);
  });

  it("everyone in the room ends up with the key of every device in it", async () => {
    // Three apps joined by what a relay does: a wrap reaches every device of the
    // person it names, and nobody else.
    const apps = [
      { person: ME, device: undefined, keys: new Map<string, string>() },
      { person: ME, device: "phone", keys: new Map<string, string>() },
      { person: A, device: "phone", keys: new Map<string, string>() },
    ].map((app) => ({ ...app, identity: app.device ? `${app.person}:${app.device}` : app.person }));
    const managers = apps.map(
      (app) =>
        new ChannelKeyManager({
          roomName: ROOM,
          myPubkey: app.person,
          myDevice: app.device,
          sink: {
            async setSenderKey(identity, bytes, idx) {
              app.keys.set(`${identity}#${idx}`, bytesToHex(bytes));
            },
          },
          send: async (to, envelope) => {
            apps.forEach((other, i) => {
              if (other.person === to) managers[i].onRemoteKey(app.person, envelope);
            });
          },
        }),
    );
    for (const [i, app] of apps.entries()) {
      await managers[i].start(apps.slice(0, i).map((a) => a.identity));
      for (let j = 0; j < i; j++) await managers[j].onParticipantJoined(app.identity);
    }
    await vi.advanceTimersByTimeAsync(0);
    for (const app of apps) {
      expect([...app.keys.keys()].sort(), app.identity).toEqual(apps.map((a) => `${a.identity}#0`).sort());
      for (const other of apps) {
        expect(app.keys.get(`${other.identity}#0`)).toBe(other.keys.get(`${other.identity}#0`));
      }
    }
    managers.forEach((m) => m.dispose());
  });

  it("names our device in the envelope only if we joined with one", async () => {
    const h = harness({ myDevice: "desktop" });
    await h.mgr.start([A]);
    expect(h.setKeys).toEqual([{ identity: `${ME}:desktop`, key: expect.any(String), idx: 0 }]);
    expect(h.sends[0].env).toMatchObject({ v: 2, device: "desktop", room: ROOM });
    // The other tests here pin the envelope of a bare identity, `device` absent.
  });
});

/** The rules for whoever was cut off from the app relay (channelKeysRoom.test.ts
 *  has whole rooms). Here the manager's clock is that of the fake timers. */
describe("keys that were missed", () => {
  const A_PHONE = `${A}:phone`;
  const keyFrom = (device?: string): DMMediaKeyEnvelope => ({
    ...(device ? { v: 2, device } : { v: 1 }),
    room: ROOM,
    keys: [{ idx: 0, key: "0a".repeat(32) }],
    ts: Date.now(),
  });
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const newHarness = (opts: HarnessOptions = {}) => harness({ now: () => Date.now(), ...opts });

  /** Everyone has everyone's key, and we last handed out ours a minute ago. */
  async function settledWith(members: string[], opts?: HarnessOptions) {
    const h = newHarness(opts);
    await h.mgr.start(members);
    for (const m of members) h.mgr.onRemoteKey(m.slice(0, 64), keyFrom(m.split(":")[1]));
    await pass(60_000);
    h.sends.length = 0;
    return { ...h, sentTo: () => h.sends.map((s) => s.to) };
  }

  it("go by the times in the contract: the other apps in the room rely on them", () => {
    expect(ANSWER_AFTER_MS).toBe(40_000);
    expect([ASK_EVERY_MS, FREQUENT_ASKS, ASK_LATER_MS]).toEqual([45_000, 5, 5 * 60_000]);
    expect(GAP_SPREAD_MS).toBe(2000);
  });

  describe("a key is answered with ours", () => {
    it("once and without a repeat, if we handed it to them more than 40 s ago", async () => {
      const h = await settledWith([A, B]);
      expect(h.mgr.onRemoteKey(A, keyFrom())).toBe("installed");
      expect(h.mgr.onRemoteKey(A, keyFrom())).toBe("installed");
      expect(h.sentTo()).toEqual([A]);
      expect(h.sends[0].env.keys).toEqual([{ idx: 0, key: h.myKeyAt(0) }]);
      await pass(ANSWER_AFTER_MS - 1);
      h.mgr.onRemoteKey(A, keyFrom());
      expect(h.sentTo()).toEqual([A]);
      await pass(1);
      h.mgr.onRemoteKey(A, keyFrom());
      expect(h.sentTo()).toEqual([A, A]);
    });

    it("the 40 s end when theirs arrived, however much later our signer had opened it", async () => {
      const h = await settledWith([A]);
      h.mgr.onRemoteKey(A, keyFrom());
      expect(h.sentTo()).toEqual([A]);
      const handedOut = Date.now();
      await pass(600_000);
      const arrived = (at: number) => h.mgr.onRemoteKey(A, { ...keyFrom(), ts: at }, at);
      expect(arrived(handedOut + ANSWER_AFTER_MS - 1)).toBe("installed");
      expect(h.sentTo()).toEqual([A]);
      expect(arrived(handedOut + ANSWER_AFTER_MS)).toBe("installed");
      expect(h.sentTo()).toEqual([A, A]);
    });

    it("not for one we drop", async () => {
      const h = await settledWith([A]);
      h.mgr.onRemoteKey(A, { ...keyFrom(), room: "other:room" });
      h.mgr.onRemoteKey(A, { ...keyFrom(), ts: Date.now() - 121_000 });
      h.mgr.onRemoteKey(A, { ...keyFrom(), ts: Date.now() - 90_000 }); // older than their last
      expect(h.sends).toEqual([]);
    });

    it("not to somebody who only writes, nor for a device that is not in the room", async () => {
      const h = await settledWith([A]);
      expect(h.mgr.onRemoteKey(C, keyFrom())).toBe("installed");
      expect(h.mgr.onRemoteKey(A, keyFrom("phone"))).toBe("installed");
      await pass(600_000);
      expect(h.sends).toEqual([]);
    });

    it("not to somebody who has just left, also before the new key is made", async () => {
      const h = await settledWith([A, B]);
      h.mgr.onParticipantLeft(A);
      expect(h.mgr.onRemoteKey(A, keyFrom())).toBe("installed");
      expect(h.sends).toEqual([]);
      await pass(60_000);
      expect(h.sentTo()).toEqual([B, B]);
    });

    it("not before start(), which hands it to everyone", async () => {
      const h = newHarness();
      await h.mgr.onParticipantJoined(A);
      h.mgr.onRemoteKey(A, keyFrom());
      expect(h.sends).toEqual([]);
      await h.mgr.start([A]);
      expect(h.sends.map((s) => s.to)).toEqual([A]);
    });

    it("not while a new key of ours is due: they get that one a moment later", async () => {
      const h = await settledWith([A, B]);
      h.mgr.onParticipantLeft(B);
      h.mgr.onRemoteKey(A, keyFrom());
      expect(h.sends).toEqual([]);
      await pass(ROTATE_DEBOUNCE_MS);
      expect(h.sends.map((s) => [s.to, s.env.keys[0].idx])).toEqual([[A, 1]]);
    });

    it("per person: their other device reads the same one", async () => {
      const h = await settledWith([A, A_PHONE]);
      h.mgr.onRemoteKey(A, keyFrom());
      h.mgr.onRemoteKey(A, keyFrom("phone"));
      expect(h.sentTo()).toEqual([A]);
    });

    it("no sooner when our signer refused: it is not asked again for every key that comes", async () => {
      const send = vi.fn(async () => {});
      const h = await settledWith([A], { send });
      send.mockRejectedValue(new Error("refused"));
      for (let s = 0; s < 40; s++) {
        h.mgr.onRemoteKey(A, keyFrom());
        await pass(1000);
      }
      expect(h.sends).toHaveLength(1);
      h.mgr.onRemoteKey(A, keyFrom());
      expect(h.sends).toHaveLength(2);
    });

    it("not while the last one still waits for our signer, and 40 s from when it was done", async () => {
      const send = vi.fn(async () => {});
      const h = await settledWith([A], { send });
      send.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 100_000)));
      h.mgr.onRemoteKey(A, keyFrom());
      await pass(99_999);
      h.mgr.onRemoteKey(A, keyFrom());
      expect(h.sends).toHaveLength(1);
      await pass(ANSWER_AFTER_MS);
      h.mgr.onRemoteKey(A, keyFrom());
      expect(h.sends).toHaveLength(1);
      await pass(1);
      h.mgr.onRemoteKey(A, keyFrom());
      expect(h.sends).toHaveLength(2);
    });
  });

  describe("the app relay is back after a long time", () => {
    it("hands our key to everyone after a random wait of up to 2 s, and repeats it", async () => {
      const h = await settledWith([A, A_PHONE, B], { random: () => 0.75 });
      h.mgr.onRelayBack();
      await pass(0.75 * GAP_SPREAD_MS - 1);
      expect(h.sends).toEqual([]);
      await pass(1);
      expect(h.sentTo()).toEqual([A, B]);
      await pass(60_000);
      expect(h.sentTo()).toEqual([A, B, A, B]);
    });

    it("answers nobody during that wait: they get it with everyone", async () => {
      const h = await settledWith([A, B], { random: () => 1 });
      h.mgr.onRelayBack();
      h.mgr.onRemoteKey(A, keyFrom());
      h.mgr.onRelayBack();
      expect(h.sends).toEqual([]);
      await pass(60_000);
      expect(h.sentTo()).toEqual([A, B, A, B]);
    });

    it("adds nothing to start(), which hands it to everyone, and nothing after dispose()", async () => {
      const h = newHarness({ random: () => 1 });
      h.mgr.onRelayBack();
      await h.mgr.start([A]);
      h.mgr.onRemoteKey(A, keyFrom());
      await pass(60_000);
      expect(h.sends).toHaveLength(2);

      h.mgr.onRelayBack();
      h.mgr.dispose();
      await pass(60_000);
      expect(h.sends).toHaveLength(2);
    });
  });

  describe("a member we cannot decrypt is handed our key, which they answer", () => {
    it("at once if they have not had it for a while, then every 45 s, and after five times every 5 minutes", async () => {
      const h = await settledWith([A, B]);
      const askedAt: number[] = [];
      const start = Date.now();
      for (let s = 0; s <= 1000; s++) {
        h.mgr.onCannotDecrypt(A);
        if (h.sends.length > askedAt.length) askedAt.push((Date.now() - start) / 1000);
        await pass(1000);
      }
      expect(askedAt).toEqual([0, 45, 90, 135, 180, 480, 780]);
      expect(new Set(h.sentTo())).toEqual(new Set([A]));
    });

    it("after one report too: the cryptor says it a few times and is then quiet", async () => {
      const h = await settledWith([A]);
      h.mgr.onCannotDecrypt(A);
      await pass(4 * ASK_EVERY_MS);
      expect(h.sends).toHaveLength(FREQUENT_ASKS);
      await pass(ASK_LATER_MS);
      expect(h.sends).toHaveLength(FREQUENT_ASKS + 1);
    });

    it("until their key comes, and from the start if that one does not work either", async () => {
      const h = await settledWith([A]);
      h.mgr.onCannotDecrypt(A);
      await pass(600_000);
      h.mgr.onRemoteKey(A, keyFrom()); // answered: the last we handed them is old
      h.sends.length = 0;
      await pass(2 * ASK_LATER_MS);
      expect(h.sends).toEqual([]);
      h.mgr.onCannotDecrypt(A);
      await pass(4 * ASK_EVERY_MS);
      expect(h.sends).toHaveLength(FREQUENT_ASKS);
    });

    it("afresh for another device of theirs, however often we have asked for the first", async () => {
      const h = await settledWith([A, A_PHONE]);
      h.mgr.onCannotDecrypt(A);
      await pass(5 * ASK_EVERY_MS);
      expect(h.sends).toHaveLength(FREQUENT_ASKS);
      h.mgr.onCannotDecrypt(A_PHONE);
      expect(h.sends).toHaveLength(FREQUENT_ASKS + 1);
    });

    it.each([
      ["has just come", 0],
      ["we have just opened, a minute after it came", 60_000],
    ])("not for errors about frames from before a key that %s", async (_, waited) => {
      const h = await settledWith([A]);
      const theirs = keyFrom();
      const arrivedAt = Date.now();
      await pass(waited);
      h.mgr.onRemoteKey(A, theirs, arrivedAt);
      h.sends.length = 0;
      await pass(KEY_SETTLE_MS - 1);
      h.mgr.onCannotDecrypt(A);
      await pass(600_000);
      expect(h.sends).toEqual([]);
    });

    it("no sooner than 45 s after they last got it, whatever for", async () => {
      const h = await settledWith([A], { random: () => 0 });
      h.mgr.onCannotDecrypt(A);
      expect(h.sends).toHaveLength(1);
      await pass(30_000);
      h.mgr.onRelayBack(); // hands it out, and again 3 s later
      await pass(RESEND_DELAY_MS);
      expect(h.sends).toHaveLength(3);
      await pass(ASK_EVERY_MS - 1);
      expect(h.sends).toHaveLength(3);
      await pass(1);
      expect(h.sends).toHaveLength(4);
    });

    it("not while the last one still waits for our signer, and 45 s from when it was done", async () => {
      const send = vi.fn(async () => {});
      const h = await settledWith([A], { send });
      send.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 100_000)));
      h.mgr.onCannotDecrypt(A);
      await pass(100_000 + ASK_EVERY_MS - 1);
      expect(h.sends).toHaveLength(1);
      await pass(1);
      expect(h.sends).toHaveLength(2);
    });

    it("not if they are not in the room, have left, or are ourselves", async () => {
      const h = await settledWith([A, B]);
      h.mgr.onCannotDecrypt(C);
      h.mgr.onCannotDecrypt(ME);
      expect(h.sends).toEqual([]);
      h.mgr.onCannotDecrypt(A);
      h.mgr.onParticipantLeft(A);
      h.sends.length = 0;
      await pass(600_000);
      expect(h.sentTo()).toEqual([B, B]); // the new key
    });
  });

  describe("a member whose key has not come since they joined is asked for it too", () => {
    it("45 s after they got ours, and not at all if it came", async () => {
      const h = newHarness();
      await h.mgr.start([A]);
      await h.mgr.onParticipantJoined(B);
      h.mgr.onRemoteKey(B, keyFrom());
      await pass(RESEND_DELAY_MS);
      h.sends.length = 0;
      await pass(ASK_EVERY_MS - 1);
      expect(h.sends).toEqual([]);
      await pass(1);
      expect(h.sends.map((s) => s.to)).toEqual([A]);
      await pass(4 * ASK_EVERY_MS + ASK_LATER_MS);
      expect(h.sends.map((s) => s.to)).toEqual(new Array(FREQUENT_ASKS + 1).fill(A));
    });

    it("no sooner when handing them ours failed: the repeat is there for that", async () => {
      const h = newHarness({
        send: async () => {
          throw new Error("refused");
        },
      });
      await h.mgr.start([A]);
      expect(h.sends).toHaveLength(1);
      await pass(RESEND_DELAY_MS);
      expect(h.sends).toHaveLength(2);
      await pass(ASK_EVERY_MS - 1);
      expect(h.sends).toHaveLength(2);
      await pass(1 + 4 * ASK_EVERY_MS);
      expect(h.sends).toHaveLength(2 + FREQUENT_ASKS);
    });

    it("one that came before LiveKit announced them counts", async () => {
      const h = newHarness();
      await h.mgr.start([]);
      h.mgr.onRemoteKey(A, keyFrom());
      await h.mgr.onParticipantJoined(A);
      await pass(600_000);
      expect(h.sends).toHaveLength(2);
    });

    it("one from before they left does not", async () => {
      const h = await settledWith([A]);
      h.mgr.onParticipantLeft(A);
      await h.mgr.onParticipantJoined(A);
      await pass(RESEND_DELAY_MS);
      h.sends.length = 0;
      await pass(ASK_EVERY_MS);
      expect(h.sends.map((s) => s.to)).toEqual([A]);
    });

    it("once for all their devices, until the key of each has come", async () => {
      const h = newHarness();
      await h.mgr.start([A, A_PHONE]);
      await pass(RESEND_DELAY_MS + ASK_EVERY_MS);
      expect(h.sends).toHaveLength(3);
      h.mgr.onRemoteKey(A, keyFrom());
      await pass(ASK_EVERY_MS);
      expect(h.sends).toHaveLength(4);
      h.mgr.onRemoteKey(A, keyFrom("phone"));
      await pass(600_000);
      expect(h.sends).toHaveLength(4);
    });
  });

  it("leaves no timer behind, wherever it is disposed", async () => {
    const h = await settledWith([A, B, C]);
    h.mgr.onCannotDecrypt(A);
    h.mgr.onRelayBack();
    h.mgr.onParticipantLeft(C);
    await h.mgr.onParticipantJoined(C);
    h.mgr.dispose();
    expect(vi.getTimerCount()).toBe(0);

    let signed!: () => void;
    const slow = newHarness({ send: () => new Promise((resolve) => (signed = resolve)) });
    const started = slow.mgr.start([A]);
    await pass(0);
    slow.mgr.dispose();
    signed();
    await started;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("reconnect and dispose", () => {
  it("re-asserts the local key at the current index and re-shares it", async () => {
    const h = harness();
    await h.mgr.start([A]);
    h.mgr.onParticipantLeft(A);
    await h.mgr.onParticipantJoined(B);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
    h.setKeys.length = 0;
    h.sends.length = 0;
    await h.mgr.onReconnected();
    expect(h.setKeys).toEqual([{ identity: ME, key: h.sends[0].env.keys[0].key, idx: 1 }]);
    expect(h.sends.map((s) => s.to)).toEqual([B]);
  });

  it("dispose stops timers and rejects further input", async () => {
    const h = harness();
    await h.mgr.start([A, B]);
    h.mgr.onParticipantLeft(A);
    h.mgr.dispose();
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS + PERIODIC_ROTATE_MS);
    expect(h.sends.filter((s) => s.env.keys.some((k) => k.idx > 0))).toHaveLength(0);
    expect(h.mgr.onRemoteKey(A, { v: 1, room: ROOM, keys: [{ idx: 0, key: "0a".repeat(32) }], ts: 1_000_000 })).toBe("disposed");
    expect(h.mgr.currentIndex).toBe(-1);
  });

  it("keeps the installed key if the encoder switch fails, and warns instead of rejecting", async () => {
    let failNext = false;
    const setKeys: SetKeyCall[] = [];
    const warn = vi.fn();
    const mgr = new ChannelKeyManager({
      roomName: ROOM,
      myPubkey: ME,
      sink: {
        async setSenderKey(identity, keyBytes, keyIndex) {
          if (failNext && keyIndex === 1) throw new Error("worker gone");
          setKeys.push({ identity, key: bytesToHex(keyBytes), idx: keyIndex });
        },
      },
      send: async () => {},
      warn,
    });
    await mgr.start([A, B]);
    failNext = true;
    mgr.onParticipantLeft(A);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
    expect(mgr.currentIndex).toBe(0); // still the key the encoder really has
    expect(mgr.nextIndex).toBe(-1);
    expect(warn).toHaveBeenCalledWith("encoder key switch failed", expect.any(Error));
    // A later rotation starts clean and succeeds.
    failNext = false;
    mgr.onParticipantLeft(B);
    await mgr.onParticipantJoined(A);
    await vi.advanceTimersByTimeAsync(ROTATE_DEBOUNCE_MS + USE_KEY_DELAY_MS);
    expect(mgr.currentIndex).toBe(1);
  });

  it("warns (does not throw) when a send fails", async () => {
    const setKeys: SetKeyCall[] = [];
    const warn = vi.fn();
    const mgr = new ChannelKeyManager({
      roomName: ROOM,
      myPubkey: ME,
      sink: { async setSenderKey(identity, keyBytes, keyIndex) { setKeys.push({ identity, key: bytesToHex(keyBytes), idx: keyIndex }); } },
      send: async (to) => { if (to === A) throw new Error("relay down"); },
      warn,
    });
    await expect(mgr.start([A, B])).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/send to aaaaaaaa failed/), expect.any(Error));
  });
});
