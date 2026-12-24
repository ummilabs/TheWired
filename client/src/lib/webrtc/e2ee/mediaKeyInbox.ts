// Receive side of the kind-20016 media-key envelopes. Deliberately free of
// livekit-client imports: the event pipeline (which sees every unwrapped
// gift wrap) delivers here, and whichever E2EE session is active picks the
// envelopes up. Envelopes that arrive with no session are dropped — keys
// are only meaningful while we are in the room they name.
import type { DMMediaKeyEnvelope } from "@ishtarservices/shared-types";
import { LRUCache } from "lru-cache";

/** `arrivedAt` (unix ms) is when the wrap reached us, not when the signer had
 *  opened it: behind a slow one that is a minute later. */
export type MediaKeyReceiver = (senderPubkey: string, envelope: DMMediaKeyEnvelope, arrivedAt: number) => void;

let receiver: MediaKeyReceiver | null = null;
/** Wrap ids already delivered — a relay replay must never re-install keys. */
const seenWrapIds = new LRUCache<string, true>({ max: 2000 });

/** Install the active session's receiver; returns the uninstaller. */
export function registerMediaKeyReceiver(fn: MediaKeyReceiver): () => void {
  receiver = fn;
  return () => {
    if (receiver === fn) receiver = null;
  };
}

/**
 * Called by the event pipeline for every unwrapped kind-20016 rumor. A wrap
 * counts as seen only once a session consumed it: a peer's key can land
 * while we are still inside `room.connect()`, and a relay replay of that
 * same wrap must still be able to reach the session that registers next.
 */
export function deliverMediaKey(
  senderPubkey: string,
  envelope: DMMediaKeyEnvelope,
  wrapId: string,
  arrivedAt: number = Date.now(),
): boolean {
  if (seenWrapIds.has(wrapId)) return false;
  if (!receiver) return false;
  seenWrapIds.set(wrapId, true);
  receiver(senderPubkey, envelope, arrivedAt);
  return true;
}

/** Test hook. */
export function resetMediaKeyInbox(): void {
  receiver = null;
  seenWrapIds.clear();
}
