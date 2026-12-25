import { postRefusal } from "@/features/spaces/postingLimits";
import { unpublishedId } from "@/lib/nostr/publishRefusals";
import { store } from "@/store";
import { addNotification } from "@/store/slices/notificationSlice";
import type { NostrEvent } from "@/types/nostr";
import type { Release } from "./releaseFiles";
import { addressOf } from "./sharedKey/members";
import { isMinePubkey } from "./sharedKey/ownership";

/** `waiting`: no relay has taken it so far. `refused`: every relay it is for
 *  has refused it for good. `expired`: none took it within a day. */
export type UnpublishedState = "waiting" | "refused" | "expired";

/** A relay's reason as the end of a sentence: without its machine-readable
 *  prefix, and no longer than a notification shows. */
function inWords(reason: string): string {
  // Of a mute it says when it ends, as a number.
  if (/\bmuted\b/.test(reason)) return postRefusal(reason);
  const words = reason.replace(/^[a-z-]+:\s*/i, "").trim().slice(0, 120);
  return words ? `The relay refused it: ${words}.` : "The relay refused it.";
}

/**
 * Tell the author that a release exists on this device only. The form it was
 * published from has closed by the time the relays answer, so the bell says it.
 */
export function tellUnpublished(event: NostrEvent, state: UnpublishedState, reason: string | undefined): void {
  const root = store.getState();
  const address = addressOf(event);
  const held = root.music.tracks[address] ?? root.music.albums[address] ?? root.music.playlists[address];
  // Replaced or deleted since, or it belongs to another account on this device
  if (held?.eventId !== event.id || !isMinePubkey(root, event.pubkey)) return;

  const refusal = reason === undefined ? "" : inWords(reason);
  const body = {
    waiting: `${refusal || "No relay has answered."} The app keeps trying for a day.`,
    refused: `${refusal} This version is only on this device.`,
    expired: "No relay took it within a day. This version is only on this device: save it again to publish it.",
  }[state];

  store.dispatch(
    addNotification({
      // One of each per version, however often the outbox tries again
      id: unpublishedId(state, event.id),
      type: "music_update",
      title: state === "waiting" ? `“${held.title}” isn't published yet` : `“${held.title}” wasn't published`,
      body,
      contextId: address,
      timestamp: Date.now(),
      ephemeral: state === "waiting",
    }),
  );
}

/** Tell the author that relays can go on serving an earlier version of a
 *  release, because its deletion wasn't signed. `release` is what an edit has
 *  just replaced. */
export function tellStillOnline({ addressableId, eventId, pubkey, title }: Release): void {
  if (!isMinePubkey(store.getState(), pubkey)) return;
  store.dispatch(
    addNotification({
      id: `still-online-${eventId}`,
      type: "music_update",
      title: `An earlier version of “${title}” may still be online`,
      body: "Its deletion wasn't signed. Save the current version again to take it down.",
      contextId: addressableId,
      timestamp: Date.now(),
    }),
  );
}
