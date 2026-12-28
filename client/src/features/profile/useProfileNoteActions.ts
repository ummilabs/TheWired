import { useCallback } from "react";
import { useAppSelector, useAppDispatch } from "../../store/hooks";
import { applyPinnedNoteOp } from "../../store/slices/identitySlice";
import { setThreadFollow } from "../../store/slices/notificationSlice";
import { store } from "../../store";
import type { NostrEvent } from "../../types/nostr";
import { buildRepost, buildReply, buildQuoteNote, buildDeletionEvent } from "../../lib/nostr/eventBuilder";
import { isGatedTags } from "../../lib/nostr/gatedTargets";
import { signAndPublish } from "../../lib/nostr/publish";
import { tellNotSaved } from "../../lib/nostr/tellNotSaved";
import { toggleLike } from "../reactions/reactionToggle";
import { deleteEvent as deleteEventFromDB } from "../../lib/db/eventStore";
import { removeEvent, removeNote } from "../../store/slices/eventsSlice";
import { parseThreadRef } from "../spaces/noteParser";
import type { PinOp } from "./pinListWrite";

/** The write is loaded with the first pin or unpin. */
const updatePinnedNotes = async (pubkey: string, op: PinOp) =>
  (await import("../../lib/nostr/ownListWriters")).updatePinnedNotes(pubkey, op);

/** Profile-context note actions — publishes to user's write relays (no space dependency) */
export function useProfileNoteActions(event: NostrEvent) {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const pinnedNoteIds = useAppSelector((s) => s.identity.pinnedNoteIds);
  const dispatch = useAppDispatch();

  const canInteract = !!pubkey;
  const canWrite = !!pubkey;

  // Toggle: already liked → kind:5 retracting our reaction, else a `+` kind:7.
  // No space context here, so both go to the user's write relays.
  const like = useCallback(async () => {
    if (!pubkey) return;
    await toggleLike({
      myPubkey: pubkey,
      target: { eventId: event.id, pubkey: event.pubkey, kind: event.kind },
    });
  }, [pubkey, event.id, event.pubkey, event.kind]);

  const repost = useCallback(async () => {
    if (!pubkey) return;
    const unsigned = buildRepost(
      pubkey,
      { id: event.id, pubkey: event.pubkey },
      JSON.stringify(event),
    );
    await signAndPublish(unsigned);
  }, [pubkey, event]);

  const reply = useCallback(async (content: string) => {
    if (!pubkey || !content.trim()) return;
    const threadRef = parseThreadRef(event);
    const unsigned = buildReply(
      pubkey,
      content.trim(),
      {
        eventId: event.id,
        pubkey: event.pubkey,
        rootId: threadRef.rootId ?? undefined,
      },
    );
    await signAndPublish(unsigned);
    // Hear about the rest of the conversation, if the person asked to.
    if (store.getState().notifications.preferences.followRepliedThreads) {
      dispatch(setThreadFollow({ rootId: threadRef.rootId ?? event.id, on: true, at: Math.floor(Date.now() / 1000) }));
    }
  }, [pubkey, event, dispatch]);

  const quote = useCallback(async (content: string) => {
    if (!pubkey || !content.trim()) return;
    const unsigned = buildQuoteNote(
      pubkey,
      content.trim(),
      { eventId: event.id, pubkey: event.pubkey },
    );
    await signAndPublish(unsigned);
  }, [pubkey, event.id, event.pubkey]);

  // Optimistic flip, then a read-modify-write against the freshest relay copy
  // (pinListWrite) — never a list rebuilt from these ids, which would wipe
  // pins made on another device or by another client. The flip changes the
  // ids only (not the list's created_at), so the real list still lands. If
  // nothing was published, the flip is undone with the inverse op and the
  // person is told — unless the account changed meanwhile (the ids on screen
  // are another account's).
  const togglePin = useCallback(async (eventId: string) => {
    if (!pubkey) return;
    const at = pinnedNoteIds.indexOf(eventId);
    const isPinned = at >= 0;
    dispatch(applyPinnedNoteOp({ id: eventId, pin: !isPinned }));
    try {
      await updatePinnedNotes(pubkey, { id: eventId, pin: !isPinned });
    } catch (err) {
      console.warn("[pins] not updated:", err instanceof Error ? err.message : err);
      if (store.getState().identity.pubkey === pubkey) {
        dispatch(applyPinnedNoteOp({ id: eventId, pin: isPinned, at: isPinned ? at : undefined }));
        tellNotSaved("Your pinned notes were not changed", err);
      }
    }
  }, [pubkey, pinnedNoteIds, dispatch]);

  const deleteNote = useCallback(async (eventId: string) => {
    if (!pubkey) return;
    // If this note is pinned, unpin it first (same safe write as a tap;
    // best-effort — a deleted pin is hidden on read either way)
    if (pinnedNoteIds.includes(eventId)) {
      dispatch(applyPinnedNoteOp({ id: eventId, pin: false }));
      updatePinnedNotes(pubkey, { id: eventId, pin: false }).catch(() => {});
    }
    // Remove from Redux + IndexedDB immediately (optimistic)
    dispatch(removeEvent(eventId));
    dispatch(removeNote({ pubkey: event.pubkey, eventId }));
    deleteEventFromDB(eventId).catch(() => {});
    // Publish kind:5 deletion event, also to where the note was brought.
    const unsigned = buildDeletionEvent(
      pubkey,
      { eventIds: [eventId] },
      undefined,
      ["1"],
    );
    await signAndPublish(unsigned, undefined, { notify: event.tags });
  }, [pubkey, event.pubkey, event.tags, pinnedNoteIds, dispatch]);

  // A repost is for public notes (publish.ts).
  const repostIfPublic = isGatedTags(event.tags) ? undefined : repost;
  return { like, repost: repostIfPublic, reply, quote, togglePin, deleteNote, canInteract, canWrite };
}
