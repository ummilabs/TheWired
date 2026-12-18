import type { Middleware } from "@reduxjs/toolkit";
import { endCallMediaOverrides } from "./mediaPrefs";

interface SessionState {
  call: { activeCall: { partnerPubkey: string; startedAt: number } | null };
  voice: { connectedRoom: { spaceId: string; channelId: string } | null };
}

/**
 * Which call or voice channel is in progress, or null. A call is known by
 * its partner and start (its room id can change while it rings); a voice
 * channel by its channel. Its controls, and so the "Let voices overlap"
 * switch, only show while one of the two exists.
 */
export function mediaSessionKey(state: SessionState): string | null {
  const call = state.call.activeCall;
  if (call) return `call:${call.partnerPubkey}:${call.startedAt}`;
  const room = state.voice.connectedRoom;
  if (room) return `voice:${room.spaceId}:${room.channelId}`;
  return null;
}

/**
 * Ends call-only media settings ("Let voices overlap") when the call or
 * channel they were set in ends, however it ends: a hang-up, a call
 * cancelled or failed while it still rings or connects (no room ever
 * existed, so no room event fires), a drop, a move straight to another
 * call or channel, an account change. It lives here, not in the room
 * module, because that module loads lazily and only reports rooms that
 * existed.
 */
export const callOverridesMiddleware: Middleware<object, SessionState> =
  (storeApi) => (next) => (action) => {
    const before = mediaSessionKey(storeApi.getState());
    const result = next(action);
    if (before !== null && mediaSessionKey(storeApi.getState()) !== before) {
      endCallMediaOverrides();
    }
    return result;
  };
