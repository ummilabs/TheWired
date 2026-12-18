/**
 * The call-only "Let voices overlap" override ends with the call or channel
 * it was set in, however that ends.
 *
 * pre-fix: it was cleared only by the room module's `Disconnected` handler.
 * That module loads lazily and only reports rooms that existed, but the
 * switch is already in the call bar while a call shows "Ringing…" or
 * "Connecting…". A call cancelled or failed then left echo cancellation off
 * for the next call, which was the very bug the override was made to fix.
 * post-fix asserts: the store ends it whenever the session changes, with no
 * room involved.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { store, resetAll } from "@/store";
import { startOutgoingCall, setCallState, endCall } from "@/store/slices/callSlice";
import { setConnectedRoom, disconnectRoom } from "@/store/slices/voiceSlice";
import {
  getMediaPrefs,
  setCallEchoCancellation,
  __resetMediaPrefsForTests,
} from "../mediaPrefs";

const PEER = "a".repeat(64);
const OTHER = "b".repeat(64);

function ring(partnerPubkey = PEER) {
  store.dispatch(
    startOutgoingCall({
      partnerPubkey,
      callType: "audio",
      roomId: "r".repeat(64),
      roomSecretKey: "01".repeat(32),
      e2ee: true,
    }),
  );
}

function joinChannel(channelId = "voice-1") {
  store.dispatch(
    setConnectedRoom({
      room: { spaceId: "space-1", channelId, roomName: `space-1:${channelId}` },
      token: "t",
      serverUrl: "wss://sfu",
    }),
  );
}

const echo = () => getMediaPrefs().echoCancellation;

beforeEach(() => {
  store.dispatch(resetAll());
  __resetMediaPrefsForTests();
});

describe("Let voices overlap ends with its session", () => {
  it("a call cancelled while still ringing (no room ever existed)", () => {
    ring();
    setCallEchoCancellation(false);
    expect(echo()).toBe(false);
    store.dispatch(endCall("declined"));
    expect(echo()).toBe(true);
  });

  it("lasts through the call itself: ringing → connecting → active", () => {
    ring();
    setCallEchoCancellation(false);
    store.dispatch(setCallState("connecting"));
    store.dispatch(setCallState("active"));
    expect(echo()).toBe(false);
    store.dispatch(endCall("completed"));
    expect(echo()).toBe(true);
  });

  it("leaving a voice channel", () => {
    joinChannel();
    setCallEchoCancellation(false);
    store.dispatch(disconnectRoom());
    expect(echo()).toBe(true);
  });

  it("moving straight to another channel or call starts that one from the saved setting", () => {
    joinChannel("voice-1");
    setCallEchoCancellation(false);
    joinChannel("voice-2");
    expect(echo()).toBe(true);

    setCallEchoCancellation(false);
    ring(OTHER);
    expect(echo()).toBe(true);
  });

  it("an account change", () => {
    ring();
    setCallEchoCancellation(false);
    store.dispatch(resetAll());
    expect(echo()).toBe(true);
  });
});
