/**
 * 1:1 call lifecycle on the SFU-first transport.
 *
 * pre-fix behaviors these pin down (P2P era):
 *  - the caller only joined media after a `connect` signal → 15–30s of
 *    "Connecting…" when ICE failed; now the caller is in the room before
 *    the callee even picks up.
 *  - a caller hanging up while ringing never reached the callee (they were
 *    not subscribed to signals yet) → the callee rang for 60s.
 *  - #37 decline ordering, #43 stale ring-timer scoping, C4 "controls drive
 *    real media" are preserved from the old suite.
 *
 * E2EE (docs/E2EE_CALLS.md): every call is encrypted. The invite advertises
 * `caps.e2ee`, the room is joined with the derived-key context, a legacy
 * invite is declined instead of answered, an unsupported WebView refuses to
 * call, and a partner publishing plaintext ends the call.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DM_EXPIRATION_SECONDS } from "@ishtarservices/shared-types";

/** Just past the caller ring timeout, which tracks the wire TTL. */
const PAST_RING_TIMEOUT_MS = DM_EXPIRATION_SECONDS.call * 1000 + 1_000;
/** Just past the callee's separate "caller never arrived" timeout (30s). */
const PAST_CONNECT_TIMEOUT_MS = 31_000;

const h = vi.hoisted(() => {
  type Listener = {
    onParticipantConnected?(identity: string): void;
    onParticipantDisconnected?(identity: string): void;
    onDisconnected?(reason: unknown, clientInitiated: boolean): void;
    onParticipantEncryption?(identity: string, encrypted: boolean): void;
  };
  return {
    listeners: [] as Listener[],
    remoteParticipants: new Map<string, unknown>(),
    connectRoom: vi.fn(async (_url: string, _token: string, _opts?: unknown) => ({})),
    e2eeSupported: true,
    disconnectRoom: vi.fn(async () => {}),
    micEnabled: vi.fn(async (_e: boolean) => {}),
    camEnabled: vi.fn(async (_e: boolean) => {}),
    screenEnabled: vi.fn(async (_e: boolean) => {}),
    fetchToken: vi.fn(async (_partner: string, _roomId: string) => ({ token: "t", url: "wss://x", roomName: "r" })),
    giftWrap: vi.fn(async (..._a: unknown[]) => ({ wrap: { id: "w" } })),
    selfWrap: vi.fn(async (..._a: unknown[]) => ({ wrap: { id: "s" } })),
    unwrap: vi.fn(),
    publish: vi.fn(),
  };
});

vi.mock("@/lib/webrtc/e2ee/support", () => ({
  e2eeSupported: () => h.e2eeSupported,
  E2EEUnsupportedError: class E2EEUnsupportedError extends Error {
    constructor() {
      super("End-to-end encrypted calls aren't supported on this device");
      this.name = "E2EEUnsupportedError";
    }
  },
}));
vi.mock("@/lib/webrtc/livekit", () => ({
  connectToRoom: (...a: [string, string, unknown]) => h.connectRoom(...a),
  disconnectFromRoom: () => h.disconnectRoom(),
  setMicrophoneEnabled: (e: boolean) => h.micEnabled(e),
  setCameraEnabled: (e: boolean) => h.camEnabled(e),
  setScreenShareEnabled: (e: boolean) => h.screenEnabled(e),
  addRoomListener: (l: (typeof h.listeners)[number]) => {
    h.listeners.push(l);
    return () => {};
  },
  getLivekitRoom: () => ({ remoteParticipants: h.remoteParticipants }),
}));
vi.mock("@/lib/api/voice", () => ({
  fetchDMVoiceToken: (p: string, r: string) => h.fetchToken(p, r),
}));
vi.mock("@/lib/nostr/giftWrap", () => ({
  createGiftWrappedDM: (...a: unknown[]) => h.giftWrap(...a),
  createSelfWrap: (...a: unknown[]) => h.selfWrap(...a),
  unwrapGiftWrap: (...a: unknown[]) => h.unwrap(...a),
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: {
    publish: (...a: unknown[]) => h.publish(...a),
    onReconnect: vi.fn(() => () => {}),
    subscribe: vi.fn(() => "sub"),
    closeSubscription: vi.fn(),
    getWriteRelays: vi.fn(() => []),
  },
}));
vi.mock("@/lib/nostr/dmRelayList", () => ({
  getDMRelaysForPublish: vi.fn(async () => []),
  getOwnDMRelays: vi.fn(async () => []),
}));

import {
  initiateCall,
  answerCall,
  rejectCall,
  hangupCall,
  setCallMuted,
  setCallVideoEnabled,
  declineLegacyInvite,
} from "../callService";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { setIncomingCall, acceptCall } from "@/store/slices/callSlice";
import { MediaEngineLoadError, MEDIA_ENGINE_LOAD_MESSAGE } from "@/lib/webrtc/loadError";
import { processIncomingEvent } from "@/lib/nostr/eventPipeline";

const ME = "f".repeat(64);
const PARTNER = "a".repeat(64);
const PARTNER_B = "b".repeat(64);
const STRANGER = "e".repeat(64);
const SECRET = "01".repeat(32);

const listener = () => h.listeners[h.listeners.length - 1];
const call = () => store.getState().call.activeCall;

/** Gift wraps sent with a given type tag. */
const wrapsOfType = (type: string) =>
  h.giftWrap.mock.calls.filter((c) => (c[2] as string[][])?.some((t) => t[0] === "type" && t[1] === type));

function seedIncoming(callType: "audio" | "video" = "audio", caps: { e2ee?: boolean } = { e2ee: true }) {
  store.dispatch(
    setIncomingCall({
      callerPubkey: PARTNER,
      roomSecretKey: SECRET,
      callType,
      callerName: "partner",
      timestamp: Date.now(),
      transport: "sfu",
      caps,
    }),
  );
}

const E2EE_CTX = (roomId: string) => ({
  e2ee: { kind: "call", roomId, roomSecretKeyHex: expect.stringMatching(/^[0-9a-f]{64}$/), peerPubkey: PARTNER },
  // Ties the join to the account that started it (account switch mid-join).
  epoch: expect.any(Number),
});

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  h.remoteParticipants.clear();
  h.e2eeSupported = true;
  for (const fn of [h.connectRoom, h.disconnectRoom, h.micEnabled, h.camEnabled, h.screenEnabled, h.fetchToken, h.giftWrap, h.selfWrap, h.publish]) {
    fn.mockClear();
  }
});

afterEach(async () => {
  await hangupCall({ notifyPeer: false }).catch(() => {});
  vi.useRealTimers();
});

describe("outgoing call", () => {
  it("sends an SFU invite and joins the room before the callee answers", async () => {
    await initiateCall(PARTNER, "video");

    const c = call()!;
    expect(c.state).toBe("ringing");
    expect(c.direction).toBe("outgoing");

    const invite = wrapsOfType("call_invite");
    expect(invite).toHaveLength(1);
    const payload = JSON.parse(invite[0][0] as string);
    expect(payload.transport).toBe("sfu");
    expect(payload.roomSecretKey).toHaveLength(64);
    expect(payload.callType).toBe("video");
    expect(payload.caps).toEqual({ e2ee: true });
    expect(c.e2ee).toBe(true);

    expect(h.fetchToken).toHaveBeenCalledWith(PARTNER, c.roomId);
    expect(h.connectRoom).toHaveBeenCalledWith("wss://x", "t", E2EE_CTX(c.roomId));
    expect((h.connectRoom.mock.calls[0][2] as { e2ee: { roomSecretKeyHex: string } }).e2ee.roomSecretKeyHex).toBe(
      c.roomSecretKey,
    );
    expect(h.micEnabled).toHaveBeenCalledWith(true);
    expect(h.camEnabled).toHaveBeenCalledWith(true);
  });

  it("goes active (and stamps connectedAt) when the partner joins the room", async () => {
    await initiateCall(PARTNER, "audio");
    listener().onParticipantConnected?.(STRANGER);
    expect(call()!.state).toBe("ringing");

    listener().onParticipantConnected?.(PARTNER);
    expect(call()!.state).toBe("active");
    expect(call()!.connectedAt).toBeTypeOf("number");
  });

  // Call tokens only ever carry the bare pubkey. The rule for reading an
  // identity has no exceptions all the same (docs/VOICE_CONTRACT.md).
  it("knows the partner by the person in the identity, whatever device it names", async () => {
    await initiateCall(PARTNER, "audio");
    listener().onParticipantConnected?.(`${STRANGER}:phone`);
    expect(call()!.state).toBe("ringing");
    listener().onParticipantConnected?.(`${PARTNER}:phone`);
    expect(call()!.state).toBe("active");

    listener().onParticipantEncryption?.(`${PARTNER}:phone`, false);
    await vi.waitFor(() => expect(call()).toBeNull());
    expect(store.getState().call.notice).toMatchObject({ kind: "peer_outdated", pubkey: PARTNER });
  });

  it("refuses to start a second call while one is active", async () => {
    await initiateCall(PARTNER, "audio");
    await expect(initiateCall(PARTNER_B, "audio")).rejects.toThrow(/already/i);
    expect(call()!.partnerPubkey).toBe(PARTNER);
  });

  it("cancels the already-published invite if the room cannot be joined", async () => {
    vi.useFakeTimers();
    h.fetchToken.mockRejectedValueOnce(new Error("no livekit"));
    await expect(initiateCall(PARTNER, "audio")).rejects.toThrow();
    expect(call()).toBeNull();
    expect(store.getState().call.callHistory[0].outcome).toBe("failed");
    // The invite went out BEFORE the join, so the callee is ringing on it.
    // Failing silently left them ringing for the full expiration against a
    // caller that had already given up.
    expect(wrapsOfType("call_missed")).toHaveLength(1);
    // ...and exactly once: the ring timer must not fire a second cancel.
    await vi.advanceTimersByTimeAsync(PAST_RING_TIMEOUT_MS);
    expect(wrapsOfType("call_missed")).toHaveLength(1);
  });

  it("a room that fails to connect still cancels the invite and says why", async () => {
    vi.useFakeTimers();
    // What the SDK does when a connect fails: the room reports a drop first,
    // and only then does the connect reject.
    h.connectRoom.mockImplementationOnce(async () => {
      listener().onDisconnected?.(0, false);
      throw new Error("could not establish signal connection");
    });
    await expect(initiateCall(PARTNER, "audio")).rejects.toThrow(/signal connection/);

    expect(call()).toBeNull();
    expect(store.getState().call.callHistory[0].outcome).toBe("failed");
    // The callee is ringing on the invite; the drop report must not make the
    // join think the call had already ended some other way.
    expect(wrapsOfType("call_missed")).toHaveLength(1);
    expect(store.getState().voice.mediaError).not.toBeNull();
    await vi.advanceTimersByTimeAsync(PAST_RING_TIMEOUT_MS);
    expect(wrapsOfType("call_missed")).toHaveLength(1);
  });

  it("a drop reported for a room that is still connecting leaves a later call alone", async () => {
    // Call A is hung up while its connect is in flight; call B is placed and
    // is fetching its token when A's connect fails and reports a drop.
    let failA!: () => void;
    h.connectRoom.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failA = () => {
            listener().onDisconnected?.(0, false);
            reject(new Error("could not establish signal connection"));
          };
        }),
    );
    const placingA = initiateCall(PARTNER, "audio");
    await vi.waitFor(() => expect(failA).toBeTypeOf("function"));
    await hangupCall();

    let releaseB!: () => void;
    h.fetchToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseB = () => resolve({ token: "t", url: "wss://x", roomName: "r" });
        }),
    );
    const placingB = initiateCall(PARTNER_B, "audio");
    await vi.waitFor(() => expect(releaseB).toBeTypeOf("function"));
    const roomB = call()!.roomId;

    failA();
    await expect(placingA).resolves.toBeUndefined();
    expect(call()?.roomId).toBe(roomB);
    expect(call()!.state).toBe("ringing");

    releaseB();
    await placingB;
    expect(call()?.roomId).toBe(roomB);
  });

  it("clears the call if the invite itself cannot be built or sent", async () => {
    h.giftWrap.mockRejectedValueOnce(new Error("no signer"));
    await expect(initiateCall(PARTNER, "audio")).rejects.toThrow();
    // `startOutgoingCall` is dispatched before the wraps are built, so a throw
    // here used to strand the UI on "Ringing..." forever with nothing sent.
    expect(call()).toBeNull();
    expect(store.getState().call.callHistory[0].outcome).toBe("failed");
    // Nothing was published, so there is nothing to cancel.
    expect(wrapsOfType("call_missed")).toHaveLength(0);
  });
});

describe("hangup semantics", () => {
  it("cancelling while ringing tells the callee (call_missed) and leaves the room", async () => {
    await initiateCall(PARTNER, "audio");
    await hangupCall();
    expect(wrapsOfType("call_missed")).toHaveLength(1);
    expect(h.disconnectRoom).toHaveBeenCalled();
    expect(call()).toBeNull();
  });

  it("a missed call is built to reach the callee's phone: a week's lifetime and the call type (contract 1.8.0)", async () => {
    await initiateCall(PARTNER, "video");
    await hangupCall();
    const [content, to, , , opts] = wrapsOfType("call_missed")[0] as [string, string, unknown, unknown, { ttl: number }];
    expect(to).toBe(PARTNER);
    expect(JSON.parse(content)).toEqual({ callType: "video" });
    expect(opts.ttl).toBe(7 * 24 * 3600);
    // A decline stays a 45-s signal: the caller is looking at the call.
    seedIncoming();
    await rejectCall();
    const decline = wrapsOfType("call_decline")[0] as [string, string, unknown, unknown, { ttl: number }];
    expect(decline[4].ttl).toBe(45);
  });

  it("hanging up an active call only leaves the room — no gift wrap", async () => {
    await initiateCall(PARTNER, "audio");
    listener().onParticipantConnected?.(PARTNER);
    h.giftWrap.mockClear();
    await hangupCall();
    expect(h.giftWrap).not.toHaveBeenCalled();
    expect(h.disconnectRoom).toHaveBeenCalled();
    expect(store.getState().call.callHistory[0].outcome).toBe("completed");
  });

  it("the partner leaving the room ends the call without echoing anything", async () => {
    await initiateCall(PARTNER, "audio");
    listener().onParticipantConnected?.(PARTNER);
    h.giftWrap.mockClear();
    h.disconnectRoom.mockClear();

    listener().onParticipantDisconnected?.(STRANGER);
    expect(call()).not.toBeNull();

    listener().onParticipantDisconnected?.(PARTNER);
    await Promise.resolve();
    await Promise.resolve();
    expect(call()).toBeNull();
    expect(h.giftWrap).not.toHaveBeenCalled();
    expect(h.disconnectRoom).toHaveBeenCalled();
  });

  it("a non-client room drop mid-call ends the call as failed; our own disconnect does not", async () => {
    await initiateCall(PARTNER, "audio");
    listener().onParticipantConnected?.(PARTNER);

    listener().onDisconnected?.(1, true);
    expect(call()).not.toBeNull();

    listener().onDisconnected?.(3, false);
    expect(call()).toBeNull();
    expect(store.getState().call.callHistory[0].outcome).toBe("failed");
  });
});

/**
 * The callee ends the call from their side. The caller joined the room while
 * ringing, so every one of these has to leave it: before, a decline only
 * ended the call in the store, and the caller stayed in the room with the
 * mic published and nothing on screen to hang up with. The ring timer that
 * might have cleaned up found no call and did nothing.
 */
describe("the callee ends it from their side", () => {
  let wrapSeq = 0;
  /** A `call_decline` gift wrap from `sender`, through the real pipeline,
   *  settled once the pipeline has recorded it. */
  async function decline(sender = PARTNER): Promise<void> {
    const id = (0xd000 + ++wrapSeq).toString(16).padStart(64, "0");
    const nowSec = Math.floor(Date.now() / 1000);
    h.unwrap.mockResolvedValueOnce({
      sender,
      content: "",
      tags: [["p", ME], ["type", "call_decline"]],
      createdAt: nowSec - 2,
      wrapId: id,
      rumorId: (0xe000 + wrapSeq).toString(16).padStart(64, "0"),
      kind: 14,
    });
    await processIncomingEvent(
      { id, pubkey: "c".repeat(64), created_at: nowSec - 5, kind: 1059, tags: [["p", ME]], content: "x", sig: "0".repeat(128) },
      "wss://relay.example",
    );
    await vi.waitFor(() => expect(store.getState().call.processedWrapIds).toContain(id));
  }
  /** A token fetch that waits until the test lets it go. */
  function holdTokenFetch() {
    const held: { release: () => void; fail: (err: Error) => void } = { release: () => {}, fail: () => {} };
    h.fetchToken.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          held.release = () => resolve({ token: "t", url: "wss://x", roomName: "r" });
          held.fail = reject;
        }),
    );
    return held;
  }

  it("a decline while ringing leaves the room (so the mic stops) and ends the call as declined", async () => {
    vi.useFakeTimers();
    await initiateCall(PARTNER, "audio");
    expect(h.connectRoom).toHaveBeenCalledTimes(1);
    expect(h.micEnabled).toHaveBeenCalledWith(true);
    h.giftWrap.mockClear();
    h.disconnectRoom.mockClear();

    await decline();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.disconnectRoom).toHaveBeenCalledTimes(1);
    expect(call()).toBeNull();
    expect(store.getState().call.callHistory[0].outcome).toBe("declined");
    // The callee said no, so nothing of theirs is ringing: nothing to cancel.
    expect(h.giftWrap).not.toHaveBeenCalled();

    // The ring timer ended with the call: nothing fires later.
    await vi.advanceTimersByTimeAsync(PAST_RING_TIMEOUT_MS);
    expect(h.giftWrap).not.toHaveBeenCalled();
    expect(h.disconnectRoom).toHaveBeenCalledTimes(1);
  });

  it("a decline that lands while the room is still connecting leaves it once connected, before any mic goes out", async () => {
    const held = holdTokenFetch();
    const placing = initiateCall(PARTNER, "audio");
    await vi.waitFor(() => expect(h.fetchToken).toHaveBeenCalledTimes(1));

    await decline();
    await vi.waitFor(() => expect(call()).toBeNull());
    held.release();
    await placing;

    expect(h.connectRoom).toHaveBeenCalledTimes(1);
    const lastLeave = Math.max(0, ...h.disconnectRoom.mock.invocationCallOrder);
    expect(lastLeave).toBeGreaterThan(h.connectRoom.mock.invocationCallOrder[0]);
    expect(h.micEnabled).not.toHaveBeenCalled();
    expect(store.getState().call.callHistory[0].outcome).toBe("declined");
    expect(store.getState().voice.mediaError).toBeNull();
  });

  it("a decline from someone else, or after the callee is in the room, leaves the call alone", async () => {
    await initiateCall(PARTNER, "audio");
    await decline(STRANGER);
    expect(call()!.state).toBe("ringing");

    listener().onParticipantConnected?.(PARTNER);
    h.disconnectRoom.mockClear();
    // One of their devices said no while another answered. Leaving the room
    // is how a callee who is in it hangs up.
    await decline(PARTNER);
    expect(call()!.state).toBe("active");
    expect(h.disconnectRoom).not.toHaveBeenCalled();
  });

  it("the ring timeout that fires while the room is still connecting leaves it once connected", async () => {
    vi.useFakeTimers();
    const held = holdTokenFetch();
    const placing = initiateCall(PARTNER, "audio");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchToken).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PAST_RING_TIMEOUT_MS);
    expect(call()).toBeNull();
    held.release();
    await placing;

    const lastLeave = Math.max(0, ...h.disconnectRoom.mock.invocationCallOrder);
    expect(lastLeave).toBeGreaterThan(h.connectRoom.mock.invocationCallOrder[0]);
    expect(h.micEnabled).not.toHaveBeenCalled();
    expect(store.getState().call.callHistory[0].outcome).toBe("missed");
  });

  it("a join that fails after the callee declined leaves the next call alone", async () => {
    vi.useFakeTimers();
    const held = holdTokenFetch();
    const placing = initiateCall(PARTNER, "audio");
    await vi.advanceTimersByTimeAsync(0);
    await decline();
    await vi.advanceTimersByTimeAsync(0);
    expect(call()).toBeNull();

    await initiateCall(PARTNER_B, "audio");
    const roomB = call()!.roomId;
    h.giftWrap.mockClear();
    h.disconnectRoom.mockClear();

    held.fail(new Error("token service down"));
    // The first call is already over; its late failure is not an error.
    await expect(placing).resolves.toBeUndefined();

    expect(call()?.roomId).toBe(roomB);
    expect(call()!.state).toBe("ringing");
    expect(wrapsOfType("call_missed")).toHaveLength(0);
    expect(h.disconnectRoom).not.toHaveBeenCalled();
    expect(store.getState().voice.mediaError).toBeNull();

    // Its ring timer survived too: the second call still times out on its own.
    await vi.advanceTimersByTimeAsync(PAST_RING_TIMEOUT_MS);
    expect(call()).toBeNull();
    expect(store.getState().call.callHistory[0]).toMatchObject({ partnerPubkey: PARTNER_B, outcome: "missed" });
  });

  it("an answer whose join fails after the call ended leaves the next call alone", async () => {
    vi.useFakeTimers();
    const held = holdTokenFetch();
    seedIncoming("audio");
    store.dispatch(acceptCall());
    const answering = answerCall();
    await vi.advanceTimersByTimeAsync(0);
    await hangupCall();

    await initiateCall(PARTNER_B, "audio");
    const roomB = call()!.roomId;
    h.disconnectRoom.mockClear();

    held.fail(new Error("token service down"));
    await expect(answering).resolves.toBeUndefined();

    expect(call()?.roomId).toBe(roomB);
    expect(call()!.state).toBe("ringing");
    expect(h.disconnectRoom).not.toHaveBeenCalled();
    expect(store.getState().voice.mediaError).toBeNull();
  });

  it("a hang-up still signing its cancel when the decline lands does not end the next call", async () => {
    await initiateCall(PARTNER, "audio");
    // A remote signer waiting for approval of the `call_missed`.
    let signed!: () => void;
    h.giftWrap.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          signed = () => resolve({ wrap: { id: "w" } });
        }),
    );
    const hangingUp = hangupCall();
    await vi.waitFor(() => expect(signed).toBeTypeOf("function"));

    await decline();
    await vi.waitFor(() => expect(call()).toBeNull());
    expect(store.getState().call.callHistory[0].outcome).toBe("declined");

    await initiateCall(PARTNER_B, "audio");
    const roomB = call()!.roomId;
    h.disconnectRoom.mockClear();

    signed();
    await hangingUp;

    expect(call()?.roomId).toBe(roomB);
    expect(h.disconnectRoom).not.toHaveBeenCalled();
  });
});

describe("#37 — decline ordering", () => {
  it("rejectCall sends call_decline AND clears the invite (capture before dispatch)", async () => {
    seedIncoming();
    await rejectCall();
    expect(wrapsOfType("call_decline")).toHaveLength(1);
    expect(store.getState().call.incomingCall).toBeNull();
    expect(store.getState().call.callHistory[0].outcome).toBe("declined");
  });

  it("rejectCall is a no-op when there is no invite", async () => {
    await rejectCall();
    expect(h.giftWrap).not.toHaveBeenCalled();
  });
});

describe("answering", () => {
  it("joins the caller's room and is active immediately when the caller is already there", async () => {
    seedIncoming("audio");
    store.dispatch(acceptCall());
    h.remoteParticipants.set(PARTNER, {});
    await answerCall();

    const c = call()!;
    expect(c.roomId).toHaveLength(64);
    expect(h.fetchToken).toHaveBeenCalledWith(PARTNER, c.roomId);
    expect(c.state).toBe("active");
  });

  it("finds the caller there from another device too, and ends when they leave", async () => {
    seedIncoming("audio");
    store.dispatch(acceptCall());
    h.remoteParticipants.set(`${PARTNER}:desktop`, {});
    await answerCall();
    expect(call()!.state).toBe("active");
    listener().onParticipantDisconnected?.(`${PARTNER}:desktop`);
    await vi.waitFor(() => expect(call()).toBeNull());
  });

  it("waits in connecting until the caller appears", async () => {
    seedIncoming("audio");
    store.dispatch(acceptCall());
    await answerCall();
    expect(call()!.state).toBe("connecting");
    listener().onParticipantConnected?.(PARTNER);
    expect(call()!.state).toBe("active");
  });

  it("gives up as failed if the caller never joins", async () => {
    vi.useFakeTimers();
    seedIncoming("audio");
    store.dispatch(acceptCall());
    await answerCall();
    await vi.advanceTimersByTimeAsync(PAST_CONNECT_TIMEOUT_MS);
    expect(call()).toBeNull();
    expect(store.getState().call.callHistory[0].outcome).toBe("failed");
  });

  it("an answer whose room fails to connect ends as failed and says why", async () => {
    h.connectRoom.mockImplementationOnce(async () => {
      listener().onDisconnected?.(0, false);
      throw new Error("could not establish signal connection");
    });
    seedIncoming("audio");
    store.dispatch(acceptCall());
    await expect(answerCall()).rejects.toThrow(/signal connection/);

    expect(call()).toBeNull();
    expect(store.getState().call.callHistory[0].outcome).toBe("failed");
    expect(store.getState().voice.mediaError).not.toBeNull();
  });
});

describe("when the call code cannot be downloaded", () => {
  const loadFailure = () =>
    new MediaEngineLoadError(new TypeError("Failed to fetch dynamically imported module: https://app.example/assets/livekitClient-abc.js"));

  it("an outgoing call fails with the plain message, not a camera or microphone error", async () => {
    h.connectRoom.mockRejectedValueOnce(loadFailure());

    await expect(initiateCall(PARTNER, "audio")).rejects.toThrow();

    const shown = store.getState().voice.mediaError;
    expect(shown).toBe(MEDIA_ENGINE_LOAD_MESSAGE);
    expect(shown).not.toMatch(/camera|microphone|module/i);
    expect(call()).toBeNull();
    expect(store.getState().call.callHistory[0].outcome).toBe("failed");
  });

  it("answering fails with the same message", async () => {
    seedIncoming("audio");
    store.dispatch(acceptCall());
    h.connectRoom.mockRejectedValueOnce(new TypeError("Importing a module script failed."));

    await expect(answerCall()).rejects.toThrow();

    expect(store.getState().voice.mediaError).toBe(MEDIA_ENGINE_LOAD_MESSAGE);
    expect(call()).toBeNull();
  });

  it("calling again after the failure connects", async () => {
    h.connectRoom.mockRejectedValueOnce(loadFailure());
    await expect(initiateCall(PARTNER, "audio")).rejects.toThrow();
    h.connectRoom.mockClear();

    await initiateCall(PARTNER, "audio");

    expect(h.connectRoom).toHaveBeenCalledTimes(1);
    expect(call()!.state).toBe("ringing");
  });
});

describe("#43 — ring timer scoping", () => {
  it("a stale ring timer from call A cannot kill a later call B", async () => {
    vi.useFakeTimers();
    await initiateCall(PARTNER, "audio");
    await hangupCall();
    await initiateCall(PARTNER_B, "audio");
    const roomB = call()!.roomId;

    await vi.advanceTimersByTimeAsync(PAST_RING_TIMEOUT_MS);
    // Call B's own ring timer fires too — but only for B, as "missed" of B.
    // The point: A's timer (cleared on hangup) never touched B before that.
    expect(store.getState().call.callHistory[0].partnerPubkey).toBe(PARTNER_B);
    expect(roomB).not.toBe("");
  });

  it("hangup clears the ring timer — no call_missed fires afterwards", async () => {
    vi.useFakeTimers();
    await initiateCall(PARTNER, "audio");
    listener().onParticipantConnected?.(PARTNER); // answered
    await hangupCall();
    h.giftWrap.mockClear();
    await vi.advanceTimersByTimeAsync(PAST_RING_TIMEOUT_MS);
    expect(wrapsOfType("call_missed")).toHaveLength(0);
  });

  it("an unanswered outgoing call still times out to missed", async () => {
    vi.useFakeTimers();
    await initiateCall(PARTNER, "audio");
    await vi.advanceTimersByTimeAsync(PAST_RING_TIMEOUT_MS);
    expect(call()).toBeNull();
    expect(store.getState().call.callHistory[0].outcome).toBe("missed");
    expect(wrapsOfType("call_missed")).toHaveLength(1);
    expect(h.disconnectRoom).toHaveBeenCalled();
  });
});

describe("C4 — call controls drive real media", () => {
  it("mute routes through LiveKit setMicrophoneEnabled", async () => {
    await initiateCall(PARTNER, "audio");
    h.micEnabled.mockClear();
    await setCallMuted(true);
    expect(h.micEnabled).toHaveBeenCalledWith(false);
    await setCallMuted(false);
    expect(h.micEnabled).toHaveBeenCalledWith(true);
  });

  it("camera-off routes through LiveKit setCameraEnabled (privacy)", async () => {
    await initiateCall(PARTNER, "video");
    h.camEnabled.mockClear();
    await setCallVideoEnabled(false);
    expect(h.camEnabled).toHaveBeenCalledWith(false);
  });

  it("controls are no-ops with no active call", async () => {
    await setCallMuted(true);
    expect(h.micEnabled).not.toHaveBeenCalled();
  });
});

describe("E2EE", () => {
  it("answering joins the room with the derived-key context from the invite secret", async () => {
    seedIncoming("audio");
    store.dispatch(acceptCall());
    expect(call()!.e2ee).toBe(true);
    await answerCall();
    const roomId = call()!.roomId;
    expect(h.connectRoom).toHaveBeenCalledWith("wss://x", "t", E2EE_CTX(roomId));
    expect((h.connectRoom.mock.calls[0][2] as { e2ee: { roomSecretKeyHex: string } }).e2ee.roomSecretKeyHex).toBe(SECRET);
  });

  it("a legacy invite that reached activeCall is declined, never joined in plaintext", async () => {
    seedIncoming("audio", {});
    store.dispatch(acceptCall());
    expect(call()!.e2ee).toBe(false);
    await expect(answerCall()).rejects.toThrow(/end-to-end/i);
    expect(h.connectRoom).not.toHaveBeenCalled();
    expect(h.fetchToken).not.toHaveBeenCalled();
    expect(wrapsOfType("call_decline")).toHaveLength(1);
    // A human-style decline stays content-free; only the pipeline's
    // automatic legacy-invite refusal carries a reason.
    expect(wrapsOfType("call_decline")[0][0]).toBe("");
    expect(call()).toBeNull();
    expect(store.getState().call.callHistory[0].outcome).toBe("failed");
    expect(store.getState().call.notice).toMatchObject({ kind: "peer_outdated", pubkey: PARTNER });
  });

  it("an unsupported WebView refuses to place a call and says so", async () => {
    h.e2eeSupported = false;
    await expect(initiateCall(PARTNER, "audio")).rejects.toThrow(/supported on this device/);
    expect(call()).toBeNull();
    expect(wrapsOfType("call_invite")).toHaveLength(0);
    expect(store.getState().call.notice).toMatchObject({ kind: "unsupported_device", pubkey: PARTNER });
  });

  it("an unsupported WebView declines an incoming call instead of answering it", async () => {
    h.e2eeSupported = false;
    seedIncoming("audio");
    store.dispatch(acceptCall());
    await expect(answerCall()).rejects.toThrow();
    expect(h.connectRoom).not.toHaveBeenCalled();
    expect(wrapsOfType("call_decline")).toHaveLength(1);
    expect(store.getState().call.notice).toMatchObject({ kind: "unsupported_device" });
  });

  it("a partner whose tracks arrive unencrypted ends the call as failed (fail closed)", async () => {
    await initiateCall(PARTNER, "audio");
    listener().onParticipantConnected?.(PARTNER);
    expect(call()!.state).toBe("active");
    h.giftWrap.mockClear();
    listener().onParticipantEncryption?.(PARTNER, false);
    await vi.waitFor(() => expect(call()).toBeNull());
    expect(store.getState().call.callHistory[0].outcome).toBe("failed");
    expect(store.getState().call.notice).toMatchObject({ kind: "peer_outdated", pubkey: PARTNER });
    // Leaving the room IS the hangup; no gift wrap goes out for it.
    expect(wrapsOfType("call_missed")).toHaveLength(0);
    expect(h.disconnectRoom).toHaveBeenCalled();
  });

  it("an encrypted partner (or a stranger's status) does not touch the call", async () => {
    await initiateCall(PARTNER, "audio");
    listener().onParticipantConnected?.(PARTNER);
    listener().onParticipantEncryption?.(PARTNER, true);
    listener().onParticipantEncryption?.(STRANGER, false);
    expect(call()!.state).toBe("active");
  });

  it("declineLegacyInvite sends call_decline with reason e2ee_required and raises the outdated-peer notice", async () => {
    await declineLegacyInvite(PARTNER);
    const declines = wrapsOfType("call_decline");
    expect(declines).toHaveLength(1);
    expect(JSON.parse(declines[0][0] as string)).toEqual({ reason: "e2ee_required" });
    expect(store.getState().call.notice).toMatchObject({ kind: "peer_outdated", pubkey: PARTNER });
  });
});
