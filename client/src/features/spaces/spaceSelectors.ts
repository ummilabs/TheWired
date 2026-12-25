import { createSelector } from "@reduxjs/toolkit";
import type { RootState } from "../../store";
import { stableArray } from "../../store/eventSelectors";
import { mutedBy, selectMuteRules, type MuteRules } from "../../lib/content/muted";
import { EVENT_KINDS, type NostrEvent } from "../../types/nostr";
import { articleTime } from "../longform/articleTime";
import type { Space, SpaceChannel, SpaceChannelType } from "../../types/space";

/** Resolve the context ID for a channel type within a space */
export function getContextId(
  spaceId: string,
  channelType: SpaceChannelType,
  channels?: SpaceChannel[],
): string {
  if (channels && channels.length > 0) {
    const channel = channels.find((c) => c.type === channelType);
    if (channel) return `${spaceId}:${channel.id}`;
  }
  // Legacy fallback
  return `${spaceId}:${channelType}`;
}

/** Extract the channel ID part from a composite "spaceId:channelId" string */
export function parseChannelIdPart(activeChannelId: string | null): string {
  if (!activeChannelId) return "";
  return activeChannelId.split(":").slice(1).join(":");
}

// ── Input selectors (shared across multiple memoized selectors) ──

const selectActiveSpaceId = (state: RootState) => state.spaces.activeSpaceId;
const selectSpaceList = (state: RootState) => state.spaces.list;
const selectSpaceFeeds = (state: RootState) => state.events.spaceFeeds;
const selectEntities = (state: RootState) => state.events.entities;
const selectLongform = (state: RootState) => state.events.longform;

/** Select event IDs array for a specific space feed context */
const selectSpaceFeedIds = (state: RootState, contextId: string) =>
  state.events.spaceFeeds[contextId] ?? [];

/** Where the list of a feed ends while there is more to load (see FeedMeta).
 *  Music has no such end: the reader picks the order of that list. */
const selectLoadedTo = (channelType: SpaceChannelType) => (state: RootState) =>
  state.feed.meta[`${state.spaces.activeSpaceId}:${channelType}`]?.loadedTo ?? 0;

/** The type of the channel on screen. In the Friends Feed, and before a space's
 *  channels have arrived, the channel is named by its type. */
export function selectActiveChannelType(state: RootState): string {
  const { activeSpaceId, activeChannelId, channels } = state.spaces;
  const id = parseChannelIdPart(activeChannelId);
  return (activeSpaceId && channels[activeSpaceId]?.find((c) => c.id === id)?.type) || id;
}

// ── Memoized selectors ──

/** Memoized: the currently active Space object (or null) */
export const selectActiveSpace = createSelector(
  [selectActiveSpaceId, selectSpaceList],
  (id, list): Space | null => (id ? list.find((s) => s.id === id) ?? null : null),
);

/**
 * Memoized selector: returns NostrEvent[] for a space feed context.
 * Only recomputes when the specific contextId's event ID array changes
 * or when the entities map changes.
 */
export const selectSpaceFeedEvents = createSelector(
  [selectSpaceFeedIds, selectEntities],
  (eventIds, entities) =>
    eventIds
      .map((id) => entities[id])
      .filter((e): e is NostrEvent => !!e),
  stableArray,
);

/**
 * What the person muted is in no feed: every list below ends here. It is a
 * second step on purpose. The first runs again with each event that arrives
 * and mostly gives back the same array; this one then has nothing to do.
 * The events stay in the store, so an unmute shows them at once.
 */
const withoutMuted = (events: NostrEvent[], rules: MuteRules) => events.filter((e) => !mutedBy(e, rules));

const selectAllSpaceNotes = createSelector(
  [selectActiveSpaceId, selectSpaceFeeds, selectEntities, selectLoadedTo("notes")],
  (activeSpaceId, spaceFeeds, entities, loadedTo) => {
    if (!activeSpaceId) return [];
    const ids = spaceFeeds[`${activeSpaceId}:notes`] ?? [];
    return ids
      .map((id) => entities[id])
      .filter((e): e is NostrEvent => !!e && e.created_at >= loadedTo)
      .sort((a, b) => b.created_at - a.created_at);
  },
  stableArray,
);

/** Memoized: notes for active space, sorted desc */
export const selectSpaceNotes = createSelector([selectAllSpaceNotes, selectMuteRules], withoutMuted, stableArray);

/** True when a kind:1 note is a thread root (not a reply). A root note has no
 *  "e" tags at all — NIP-10 root/reply markers and deprecated positional
 *  e-tags both indicate a reply. (Quotes use "q" tags, so they stay roots.) */
export function isRootNote(e: NostrEvent): boolean {
  return !e.tags.some((t) => t[0] === "e");
}

/** Memoized: root notes only (no replies) for active space, sorted desc.
 *  Composes from selectSpaceNotes to avoid duplicating logic. */
export const selectSpaceRootNotes = createSelector(
  [selectSpaceNotes],
  (notes) =>
    notes.filter(
      (e) => (e.kind === 1 || e.kind === EVENT_KINDS.POLL) && isRootNote(e),
    ),
  stableArray,
);

/** Memoized: just the IDs of root notes (for engagement subscription) */
export const selectSpaceRootNoteIds = createSelector(
  [selectSpaceRootNotes],
  (notes) => notes.map((n) => n.id),
  stableArray,
);

/** Input selector: raw media event IDs for the active space */
const selectMediaEventIds = createSelector(
  [selectActiveSpaceId, selectSpaceFeeds],
  (activeSpaceId, spaceFeeds) => {
    if (!activeSpaceId) return [];
    return spaceFeeds[`${activeSpaceId}:media`] ?? [];
  },
  stableArray,
);

const selectAllSpaceMedia = createSelector(
  [selectMediaEventIds, selectEntities, selectLoadedTo("media")],
  (ids, entities, loadedTo) =>
    ids
      .map((id) => entities[id])
      .filter((e): e is NostrEvent => !!e && e.created_at >= loadedTo),
  stableArray,
);

/** Memoized: media events for active space (unsorted -- caller sorts). */
export const selectSpaceMediaEvents = createSelector([selectAllSpaceMedia, selectMuteRules], withoutMuted, stableArray);

const selectAllSpaceArticles = createSelector(
  [selectActiveSpaceId, selectSpaceFeeds, selectLongform, selectEntities, selectLoadedTo("articles")],
  (activeSpaceId, spaceFeeds, longform, entities, loadedTo) => {
    if (!activeSpaceId) return [];
    // Articles may be in spaceFeeds or longform index
    const spaceFeedIds = spaceFeeds[`${activeSpaceId}:articles`] ?? [];
    const longformIds = longform[activeSpaceId] ?? [];
    // Merge and deduplicate
    const allIds = [...new Set([...spaceFeedIds, ...longformIds])];
    return allIds
      .map((id) => entities[id])
      .filter((e): e is NostrEvent => !!e && articleTime(e) >= loadedTo)
      .sort((a, b) => articleTime(b) - articleTime(a));
  },
  stableArray,
);

/** Memoized: articles for active space */
export const selectSpaceArticles = createSelector([selectAllSpaceArticles, selectMuteRules], withoutMuted, stableArray);
