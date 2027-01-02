import { createSelector } from "@reduxjs/toolkit";
import { repostTargetId } from "@ishtarservices/core";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import {
  selectSpaceNotes,
  selectSpaceMediaEvents,
  selectSpaceArticles,
  isRootNote,
  selectFeedKey,
  withoutMuted,
} from "../spaces/spaceSelectors";
import { selectMuteRules } from "@/lib/content/muted";
import type { RootState } from "@/store";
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

const ofNotesChannel = (e: NostrEvent, showReplies: boolean, showReposts: boolean): boolean => {
  if (e.kind === EVENT_KINDS.REPOST) return showReposts;
  if (e.kind === EVENT_KINDS.SHORT_TEXT) return showReplies || isRootNote(e);
  return e.kind === EVENT_KINDS.POLL;
};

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
    withoutHidden(notes, hidden).filter((e) => ofNotesChannel(e, showReplies, showReposts)),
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

const NONE: string[] = [];
const countWaiting = (channelType: string) =>
  createSelector(
    [
      (state: RootState) => state.feed.meta[selectFeedKey(channelType)(state)]?.waiting ?? NONE,
      (state: RootState) => state.events.entities,
      selectShowReplies,
      selectShowReposts,
      selectHiddenPubkeySet,
      selectMuteRules,
    ],
    (ids, entities, showReplies, showReposts, hidden, rules) => {
      const posts = ids.flatMap((id) => entities[id] ?? []);
      const shown = withoutHidden(withoutMuted(posts, rules), hidden);
      return channelType === "notes" ? shown.filter((e) => ofNotesChannel(e, showReplies, showReposts)).length : shown.length;
    },
  );

/** How many posts came in that the reader can ask for: of those that wait, the
 *  ones that would show. */
export const selectWaitingCount: Record<string, (state: RootState) => number> = {
  notes: countWaiting("notes"),
  media: countWaiting("media"),
  articles: countWaiting("articles"),
};
