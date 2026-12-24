import { createSelector } from "@reduxjs/toolkit";
import { repostTargetId } from "@ishtarservices/core";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import {
  selectSpaceNotes,
  selectSpaceMediaEvents,
  selectSpaceArticles,
  isRootNote,
} from "../spaces/spaceSelectors";
import { stableArray } from "@/store/eventSelectors";
import {
  selectHiddenPubkeySet,
  selectShowReplies,
  selectShowReposts,
} from "@/store/slices/feedPrefsSlice";

/**
 * Feed-only selectors: compose DOWNSTREAM of the space selectors, which leave
 * out what the person muted. What is left to do here is the Feed's own: the
 * accounts hidden from it on this device, and its reply/repost settings.
 * Filtering happens here (not in the event pipeline) so an unhide is
 * instantly reactive: events stay indexed, only display is gated.
 */
const withoutHidden = (events: NostrEvent[], hidden: ReadonlySet<string>) =>
  events.filter((e) => !hidden.has(e.pubkey));

/**
 * Feed notes channel: root notes always; replies only when showReplies;
 * reposts (kind:6) only when showReposts. (Of a kind:6 only the reposter is
 * known here; the original is checked at render once it resolves.)
 */
export const selectFriendsFeedNotes = createSelector(
  [
    selectSpaceNotes,
    selectShowReplies,
    selectShowReposts,
    selectHiddenPubkeySet,
  ],
  (notes, showReplies, showReposts, hidden) =>
    withoutHidden(notes, hidden).filter((e) => {
      if (e.kind === EVENT_KINDS.REPOST) {
        if (!showReposts) return false;
      } else if (e.kind === EVENT_KINDS.SHORT_TEXT) {
        if (!showReplies && !isRootNote(e)) return false;
      } else if (e.kind !== EVENT_KINDS.POLL) {
        return false;
      }
      return true;
    }),
  stableArray,
);

/** IDs for the engagement subscription — for reposts, the original note's id. */
export const selectFriendsFeedNoteIds = createSelector(
  [selectFriendsFeedNotes],
  (notes) =>
    notes.map((e) =>
      e.kind === EVENT_KINDS.REPOST
        ? repostTargetId(e) ?? e.id
        : e.id,
    ),
  stableArray,
);

/** Feed media channel (unsorted — caller sorts). */
export const selectFriendsFeedMediaEvents = createSelector(
  [selectSpaceMediaEvents, selectHiddenPubkeySet],
  withoutHidden,
  stableArray,
);

/** Feed articles channel. */
export const selectFriendsFeedArticles = createSelector(
  [selectSpaceArticles, selectHiddenPubkeySet],
  withoutHidden,
  stableArray,
);
