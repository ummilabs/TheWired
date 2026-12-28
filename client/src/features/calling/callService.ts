/**
 * 1:1 DM calls — SFU-first.
 *
 * A call is a private LiveKit room named `dm:<roomId>`, where roomId is the
 * pubkey of a fresh secret key that travels to the callee inside the
 * NIP-17 `call_invite` gift wrap. Both peers derive their frame-level E2EE
 * sender keys from that secret (docs/E2EE_CALLS.md) — the SFU only ever
 * forwards ciphertext. Encryption is mandatory: an invite without
 * `caps.e2ee` (outdated caller) is declined, and a peer that joins the room
 * publishing plaintext ends the call.
 *
 * Flow:
 *   caller  → invite gift wrap + joins the room immediately   (ringing)
 *   callee  → accepts → joins the same room                    (connecting)
 *      or   → declines (gift wrap) → caller leaves the room    (declined)
 *   both    → ParticipantConnected(partner)                    (active)
 *   either  → room.disconnect(); the peer sees ParticipantDisconnected
 *
 * The old P2P path (kind:25050 offer/answer/ICE over relays, SFU fallback
 * after ICE failure) is gone: it had no TURN, no renegotiation (so no
 * screen share / camera toggle), and spent 15–30s "Connecting…" before
 * giving up. Decline / missed / cancel still use gift wraps because the
 * callee is not in the room yet when those happen.
 */
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { store } from "@/store";
import {
  startOutgoingCall,
  setCallState,
  setCallRoomId,
  endCall,
  rejectCall as rejectCallAction,
  toggleCallMute,
  toggleCallVideo,
  setCallNotice,
} from "@/store/slices/callSlice";
import { setMediaError } from "@/store/slices/voiceSlice";
import { createGiftWrappedDM, createSelfWrap } from "@/lib/nostr/giftWrap";
import { defaultExpirationFor, missedCallTtl, signalTtlFor, voiceIdentityPubkey } from "@ishtarservices/core";
import { DM_EXPIRATION_SECONDS, type CallDeclinePayload, type CallMissedPayload } from "@ishtarservices/shared-types";
import { relayManager } from "@/lib/nostr/relayManager";
import { getDMRelaysForPublish, getOwnDMRelays } from "@/lib/nostr/dmRelayList";
import { fetchDMVoiceToken } from "@/lib/api/voice";
import {
  connectToRoom,
  disconnectFromRoom,
  setMicrophoneEnabled,
  setCameraEnabled,
  setScreenShareEnabled,
  addRoomListener,
  getLivekitRoom,
} from "@/lib/webrtc/livekit";
import { e2eeSupported, E2EEUnsupportedError } from "@/lib/webrtc/e2ee/support";
import { describeMediaError } from "@/lib/webrtc/mediaDevices";
import { createLogger } from "@/lib/debug/logger";
import {
  isMediaSessionAborted,
  mediaEpoch,
  onAbandonMediaSessions,
} from "@/lib/webrtc/mediaSession";
import type { CallType, CallTransport } from "@/types/calling";

// Gated "call" category (wiredDebug.enable("call")); warn/error always print.
const clog = createLogger("call");
const log = (msg: string, data?: unknown) => clog.info(msg, data);
const warn = (msg: string, data?: unknown) => clog.warn(msg, data);
const shortId = (id: string | undefined) => (id ? id.slice(0, 8) : "?");

export const CALL_TRANSPORT: CallTransport = "sfu";

/** How long the caller rings before giving up.
 *
 *  This MUST NOT undercut the invite's own expiration: the wrap stays valid
 *  on the relay for DM_EXPIRATION_SECONDS.call, and a callee whose delivery
 *  lagged (measured at up to ~25s against a mobile peer) would otherwise get
 *  only the remainder of a shorter window to answer — with the caller giving
 *  up while its own invite was still live. Derived, not a literal, so the two
 *  can't drift apart. */
const RING_TIMEOUT_MS = DM_EXPIRATION_SECONDS.call * 1000;
/** How long the callee waits for the caller to show up in the room. */
const CONNECT_TIMEOUT_MS = 30_000;

/** Outgoing-call ring timeout — cleared on hangup/answer so a stale timer
 *  from call A can never tear down a later call B (#43). */
let ringTimer: ReturnType<typeof setTimeout> | null = null;
/** Callee-side "caller never arrived" timeout. */
let connectTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * The call whose room is being connected right now, if any.
 *
 * A connect that fails makes the room report a drop BEFORE the connect
 * itself rejects. That report is not a call dropped mid-way, and it belongs
 * to the join that is waiting on the connect: the join has the error to
 * show and, for the caller, an invite to cancel. Ending the call on the
 * report made the join find no call and conclude there was nothing to undo.
 */
let connectingRoomId: string | null = null;

function clearTimers(): void {
  if (ringTimer) {
    clearTimeout(ringTimer);
    ringTimer = null;
  }
  if (connectTimer) {
    clearTimeout(connectTimer);
    connectTimer = null;
  }
}

// Account change: a timer from the old account's call must never fire into
// the next account (it would sign "call missed" with the wrong key).
onAbandonMediaSessions(clearTimers);

/** Initiate a 1:1 call to a DM partner. */
export async function initiateCall(
  partnerPubkey: string,
  callType: CallType,
): Promise<void> {
  const myPubkey = store.getState().identity.pubkey;
  if (!myPubkey) throw new Error("Not logged in");
  if (store.getState().call.activeCall) throw new Error("Already in a call");
  const epoch = mediaEpoch();
  if (!e2eeSupported()) {
    store.dispatch(setCallNotice({ kind: "unsupported_device", pubkey: partnerPubkey }));
    throw new E2EEUnsupportedError();
  }

  const secretKey = generateSecretKey();
  const roomId = getPublicKey(secretKey);
  const roomSecretKeyHex = bytesToHex(secretKey);

  log(`initiate partner=${shortId(partnerPubkey)} type=${callType} room=${shortId(roomId)}`);

  store.dispatch(
    startOutgoingCall({
      partnerPubkey,
      callType,
      roomId,
      roomSecretKey: roomSecretKeyHex,
      e2ee: true,
    }),
  );

  const invitePayload = JSON.stringify({
    roomSecretKey: roomSecretKeyHex,
    callType,
    callerName: myPubkey,
    transport: CALL_TRANSPORT,
    // Authenticated (it rides inside the sealed rumor): the callee knows we
    // will frame-encrypt, and nothing on the path can strip the flag.
    caps: { e2ee: true },
  });

  // Call signaling expires on the relay (docs/DM_WIRE_CONTRACT.md §5) — no
  // stale invites replaying on reconnect.
  const callWrapOpts = { expiration: defaultExpirationFor("call", Math.floor(Date.now() / 1000)) };

  // `startOutgoingCall` is already dispatched, so every exit from here on has
  // to clear it. A throw that escaped left the UI on "Ringing…" forever with
  // no invite sent and no ring timer armed (it is set below) — the caller was
  // told a call was in flight that did not exist.
  try {
    const [recipientResult, selfResult] = await Promise.all([
      createGiftWrappedDM(invitePayload, partnerPubkey, [["type", "call_invite"]], undefined, callWrapOpts),
      createSelfWrap(invitePayload, partnerPubkey, [["type", "call_invite"]], undefined, callWrapOpts),
    ]);

    const partnerRelays = await getDMRelaysForPublish(partnerPubkey);
    const ownRelays = await getOwnDMRelays();

    relayManager.publish(recipientResult.wrap, partnerRelays);
    relayManager.publish(selfResult.wrap, ownRelays);
  } catch (err) {
    warn(`could not send the invite:`, err);
    store.dispatch(endCall("failed"));
    throw err;
  }

  // Capture the roomId so the timeout can only ever end THIS call (#43).
  clearTimers();
  const ringRoomId = roomId;
  ringTimer = setTimeout(() => {
    ringTimer = null;
    const state = store.getState().call;
    if (state.activeCall?.roomId === ringRoomId && state.activeCall.state === "ringing") {
      log(`ringing timeout → missed`);
      void sendCallMissed(partnerPubkey, callType);
      void disconnectFromRoom();
      store.dispatch(endCall("missed"));
    }
  }, RING_TIMEOUT_MS);

  // Join the room now so the callee lands straight into a live call.
  try {
    await joinCallRoom(partnerPubkey, roomId, epoch);
  } catch (err) {
    // An account change ended this call on purpose, and the old account
    // already sent "call missed" (endMediaSessionsForAccountChange). Anything
    // signed or dispatched from here would land in the NEXT account.
    if (isMediaSessionAborted(err)) {
      clearTimers();
      throw err;
    }
    if (endedWhileJoining(roomId, err)) return;
    warn(`could not join call room:`, err);
    store.dispatch(setMediaError(describeMediaError(err)));
    // The invite is already out there and the callee is ringing on it. The
    // hang-up tells them (we are still "ringing"), or they ring for the full
    // expiration against a caller that gave up seconds in (mobile leaves no
    // trace afterwards, so it just looks like an ignored call).
    await hangupCall({ outcome: "failed", roomId });
    throw err;
  }
}

/**
 * A join failed after its call had already ended: declined, hung up or timed
 * out while the token or connect was in flight. That ending already left the
 * room and told the partner what they needed to know, so the failure is moot.
 * Acting on it would hit whatever call came next: clear its ring timer,
 * cancel its invite, end it. A failed join holds no room of its own to leave
 * (`connectToRoom` disconnects a room whose connect throws).
 */
function endedWhileJoining(roomId: string, err: unknown): boolean {
  if (store.getState().call.activeCall?.roomId === roomId) return false;
  log(`join failed after the call ended; nothing to undo`, err);
  return true;
}

/**
 * Answer an incoming call.
 *
 * Called after the `acceptCall` reducer has moved the invite into `activeCall`
 * (so `incomingCall` is already null at this point — read from `activeCall`).
 */
export async function answerCall(): Promise<void> {
  const activeCall = store.getState().call.activeCall;
  if (!activeCall) throw new Error("No active call");

  const { partnerPubkey: callerPubkey, roomSecretKey, callType } = activeCall;
  const roomId = getPublicKey(hexToBytes(roomSecretKey));
  const epoch = mediaEpoch();

  log(`answer caller=${shortId(callerPubkey)} type=${callType} room=${shortId(roomId)}`);

  // Never join in plaintext. `activeCall.e2ee` is false only for a legacy
  // invite that slipped past the pipeline's auto-decline; an unsupported
  // WebView can't run the cryptor at all. Decline so the caller stops ringing.
  if (!activeCall.e2ee || !e2eeSupported()) {
    const kind = activeCall.e2ee ? "unsupported_device" : "peer_outdated";
    warn(`cannot answer encrypted call: ${kind}`);
    store.dispatch(setCallNotice({ kind, pubkey: callerPubkey }));
    clearTimers();
    store.dispatch(endCall("failed"));
    await sendCallStatus(callerPubkey, "call_decline");
    throw new E2EEUnsupportedError();
  }

  store.dispatch(setCallRoomId(roomId));
  store.dispatch(setCallState("connecting"));

  // If the caller never shows up (crashed, or a legacy client waiting for
  // P2P signaling we no longer send) don't sit on "Connecting…" forever.
  clearTimers();
  connectTimer = setTimeout(() => {
    connectTimer = null;
    const c = store.getState().call.activeCall;
    if (c?.roomId === roomId && c.state !== "active") {
      warn(`caller never joined the room — giving up`);
      void hangupCall({ notifyPeer: false, outcome: "failed" });
    }
  }, CONNECT_TIMEOUT_MS);

  try {
    await joinCallRoom(callerPubkey, roomId, epoch);
  } catch (err) {
    if (isMediaSessionAborted(err)) {
      clearTimers();
      throw err;
    }
    if (endedWhileJoining(roomId, err)) return;
    warn(`could not join call room:`, err);
    store.dispatch(setMediaError(describeMediaError(err)));
    await hangupCall({ notifyPeer: false, outcome: "failed", roomId });
    throw err;
  }
}

/**
 * Reject an incoming call.
 *
 * Captures the invite BEFORE dispatching the clearing reducer (#37) — the
 * ordering invariant lives here, like `answerCall`. Callers must NOT
 * dispatch `rejectCall` themselves first or the decline is never sent.
 */
export async function rejectCall(): Promise<void> {
  const incomingCall = store.getState().call.incomingCall;
  if (!incomingCall) return;
  log(`reject caller=${shortId(incomingCall.callerPubkey)}`);
  store.dispatch(rejectCallAction());
  await sendCallStatus(incomingCall.callerPubkey, "call_decline");
}

/**
 * Hang up the current call.
 *
 * Leaving the LiveKit room is the hangup signal: the peer sees
 * ParticipantDisconnected. The one case with no in-room peer yet is the
 * caller cancelling while still ringing — then a `call_missed` gift wrap
 * stops the callee's ring. `notifyPeer: false` skips that (used when the
 * hangup IS the reaction to the peer leaving, or to their decline).
 *
 * This is the one teardown for a call that ends while we may be in its room,
 * whoever ended it: leaving the room is what stops the mic and drops us from
 * the partner's view. Ending only the Redux call leaves the room connected
 * with nothing on screen to hang up with.
 *
 * `roomId` limits it to that call: an ending that arrives late (a peer
 * signal, a failed join) must never end the call that came after it.
 */
export async function hangupCall(
  opts: {
    notifyPeer?: boolean;
    outcome?: "completed" | "missed" | "declined" | "failed";
    roomId?: string;
  } = {},
): Promise<void> {
  const { notifyPeer = true, outcome = "completed" } = opts;
  const activeCall = store.getState().call.activeCall;
  if (!activeCall) return;
  if (opts.roomId !== undefined && activeCall.roomId !== opts.roomId) return;

  log(`hangup partner=${shortId(activeCall.partnerPubkey)} state=${activeCall.state} outcome=${outcome}`);
  clearTimers();

  if (notifyPeer && activeCall.direction === "outgoing" && activeCall.state === "ringing") {
    await sendCallMissed(activeCall.partnerPubkey, activeCall.callType);
    // Signing can take a while (a remote signer waits for approval). If the
    // call ended some other way meanwhile, that ending did the teardown, and
    // the room and call in the store now may belong to the next call.
    if (store.getState().call.activeCall?.roomId !== activeCall.roomId) return;
  }

  await disconnectFromRoom();
  store.dispatch(endCall(outcome));
}

/**
 * The callee declined our call (a `call_decline` gift wrap, for the call the
 * pipeline saw ringing when the wrap arrived).
 *
 * We joined the room while ringing, so this is a hang-up like ours, without
 * the `call_missed`: the callee said no, so nothing of theirs is ringing.
 * Only a call that is still ringing is declined. Once the callee is in the
 * room they hang up by leaving it, and a decline that arrives after that came
 * from another of their devices (one rang and said no, another answered).
 */
export async function endDeclinedCall(roomId: string): Promise<void> {
  const call = store.getState().call.activeCall;
  if (call?.roomId !== roomId || call.direction !== "outgoing" || call.state !== "ringing") return;
  log(`declined by ${shortId(call.partnerPubkey)} → leaving the room`);
  await hangupCall({ notifyPeer: false, outcome: "declined", roomId });
}

/** Fetch a token, join the call room (encrypted), publish local media.
 *  `epoch` = the account the call belongs to (see `connectToRoom`). */
async function joinCallRoom(partnerPubkey: string, roomId: string, epoch: number): Promise<void> {
  const call = store.getState().call.activeCall;
  if (!call || call.roomId !== roomId) throw new Error("Call ended before joining");
  const { token, url } = await fetchDMVoiceToken(partnerPubkey, roomId);
  connectingRoomId = roomId;
  try {
    await connectToRoom(url, token, {
      e2ee: {
        kind: "call",
        roomId,
        roomSecretKeyHex: call.roomSecretKey,
        peerPubkey: partnerPubkey,
      },
      epoch,
    });
  } finally {
    // A later call may be connecting by now; its mark is not ours to clear.
    if (connectingRoomId === roomId) connectingRoomId = null;
  }

  // Hung up while the token/connect round-trips were in flight — don't
  // leave an orphaned room connection behind.
  if (store.getState().call.activeCall?.roomId !== roomId) {
    log(`call ended during connect — leaving room`);
    await disconnectFromRoom();
    return;
  }

  await publishLocalMedia();

  // Partner may already be in the room (we are the second to join).
  const present = [...(getLivekitRoom()?.remoteParticipants.keys() ?? [])];
  if (present.some((identity) => voiceIdentityPubkey(identity) === partnerPubkey)) markActive();
}

/** Publish mic (and camera for video calls), honoring the call's flags. */
async function publishLocalMedia(): Promise<void> {
  const call = store.getState().call.activeCall;
  if (!call) return;

  try {
    await setMicrophoneEnabled(!call.isMuted);
  } catch (err) {
    warn(`mic publish failed:`, err);
    store.dispatch(setMediaError(describeMediaError(err, "microphone")));
    if (!call.isMuted) store.dispatch(toggleCallMute());
  }

  if (call.callType === "video" && call.isVideoEnabled) {
    try {
      await setCameraEnabled(true);
    } catch (err) {
      warn(`camera publish failed:`, err);
      store.dispatch(setMediaError(describeMediaError(err, "camera")));
      store.dispatch(toggleCallVideo());
    }
  }
}

function markActive(): void {
  clearTimers();
  const call = store.getState().call.activeCall;
  if (call && call.state !== "active") {
    log(`partner present → active`);
    store.dispatch(setCallState("active"));
  }
}

/** The call, if this participant of the room is our partner in it. */
function callWith(identity: string) {
  const call = store.getState().call.activeCall;
  return call?.partnerPubkey === voiceIdentityPubkey(identity) ? call : null;
}

// React to the shared LiveKit room: partner joins → active; partner leaves
// → hang up (without echoing anything); the transport drops → failed.
addRoomListener({
  onParticipantConnected(identity) {
    if (callWith(identity)) markActive();
  },
  onParticipantDisconnected(identity) {
    if (callWith(identity)?.state === "active") {
      log(`partner left → ending call`);
      void hangupCall({ notifyPeer: false });
    }
  },
  onDisconnected(_reason, clientInitiated) {
    if (clientInitiated) return;
    const call = store.getState().call.activeCall;
    if (!call) return;
    // Its room never connected: the join reports the failure (see
    // `connectingRoomId`). The same check keeps a drop reported by an
    // earlier call's room, still connecting when that call ended, from
    // ending this one.
    if (connectingRoomId !== null) {
      log(`room drop while connecting; left to the join`);
      return;
    }
    warn(`room dropped mid-call → failed`);
    clearTimers();
    store.dispatch(endCall("failed"));
  },
  // Fail closed: a partner whose tracks arrive unencrypted is running a
  // client without E2EE. We would hear nothing (their plaintext fails our
  // decryptor) and they would hear noise — end it and say why.
  onParticipantEncryption(identity, encrypted) {
    const call = callWith(identity);
    if (!call || encrypted) return;
    warn(`partner ${shortId(identity)} publishes plaintext → ending call`);
    store.dispatch(setCallNotice({ kind: "peer_outdated", pubkey: call.partnerPubkey }));
    void hangupCall({ notifyPeer: false, outcome: "failed" });
  },
});

/**
 * An invite from a client that does not advertise `caps.e2ee` (older desktop
 * build, or a mobile build without media). We never ring for it: decline so
 * the caller stops ringing, and tell the user why (with a nudge to update).
 */
export async function declineLegacyInvite(callerPubkey: string): Promise<void> {
  log(`legacy (non-e2ee) invite from ${shortId(callerPubkey)} → declining`);
  store.dispatch(setCallNotice({ kind: "peer_outdated", pubkey: callerPubkey }));
  // The reason lets the caller's (older) client distinguish this automatic
  // refusal from a human decline (docs/DM_WIRE_CONTRACT.md §2).
  const payload: CallDeclinePayload = { reason: "e2ee_required" };
  await sendCallStatus(callerPubkey, "call_decline", JSON.stringify(payload));
}

/** Tell the callee the ring is over and nobody answered. Unlike a decline
 *  this one is meant to reach their phone (contract 1.8.0): it is what
 *  turns "is calling you" into "missed call". */
function sendCallMissed(partnerPubkey: string, callType?: "audio" | "video"): Promise<void> {
  const payload: CallMissedPayload = callType ? { callType } : {};
  return sendCallStatus(partnerPubkey, "call_missed", callType ? JSON.stringify(payload) : "");
}

/** Send a call status notification via gift wrap. */
async function sendCallStatus(
  partnerPubkey: string,
  type: "call_decline" | "call_missed",
  content = "",
): Promise<void> {
  try {
    // A decline is call control: a short lifetime keeps it under the
    // backend's signal line, so it never reaches the caller's phone as a
    // "new message" push (contract 1.5.0). A missed call is the opposite
    // (1.8.0): it lives long enough to find a phone that was off, and core
    // leaves it unmarked so the backend pushes it. Either lifetime is
    // stamped when the seal and wrap are built, so a slow signer does not
    // eat it.
    const { wrap } = await createGiftWrappedDM(content, partnerPubkey, [["type", type]], undefined, {
      ttl: type === "call_missed" ? missedCallTtl() : signalTtlFor("call_control"),
    });
    const relays = await getDMRelaysForPublish(partnerPubkey);
    relayManager.publish(wrap, relays);
  } catch (e) {
    warn(`Failed to send ${type}:`, e);
  }
}

/**
 * Apply mute to the transmitted audio. The Redux flag alone is cosmetic —
 * without this the partner keeps hearing you while the button shows muted.
 */
export async function setCallMuted(muted: boolean): Promise<void> {
  if (!store.getState().call.activeCall) return;
  await setMicrophoneEnabled(!muted);
}

/**
 * Apply camera on/off to the transmitted video. Privacy-critical: the local
 * PiP hides when "off", so the user can't tell the camera is still
 * streaming unless the track is actually disabled.
 */
export async function setCallVideoEnabled(enabled: boolean): Promise<void> {
  if (!store.getState().call.activeCall) return;
  await setCameraEnabled(enabled);
}

/** Screen share for 1:1 calls (available in every call now — it's an SFU room). */
export async function setCallScreenShare(enabled: boolean): Promise<void> {
  if (!store.getState().call.activeCall) return;
  await setScreenShareEnabled(enabled);
}
