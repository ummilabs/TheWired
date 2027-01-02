import {
  createSlice,
  createEntityAdapter,
  original,
  type PayloadAction,
} from "@reduxjs/toolkit";
import type { NostrEvent } from "../../types/nostr";
import { isLaterEdit } from "../../features/chat/edits";
import { addressOf } from "../../features/music/sharedKey/members";
import { isNewerEvent, isReplaceable } from "../../lib/nostr/replaceable";
import { recordOf } from "../recordOf";

// Unsorted on purpose: with a `sortComparer` every flush pays for keeping `ids`
// in order. `ids` is arrival order; a reader that needs a time order sorts the
// events it picked (the sweep in `pipeline/sweep.ts` does).
const eventsAdapter = createEntityAdapter<NostrEvent, string>({
  selectId: (event) => event.id,
});

interface EventsExtraState {
  /** `kind:pubkey:d` -> id of the newest loaded version, for replaceable and
   *  addressable kinds. Kept by the add and remove reducers; read it through
   *  `selectEventByAddress` instead of scanning the entities. */
  addrIndex: Record<string, string>;
  chatMessages: Record<string, string[]>; // groupId -> eventId[]
  reels: Record<string, string[]>;
  longform: Record<string, string[]>;
  liveStreams: Record<string, string[]>;
  notesByAuthor: Record<string, string[]>; // pubkey -> eventId[]
  spaceFeeds: Record<string, string[]>; // `${spaceId}:${channelType}` -> eventId[]
  musicTracks: Record<string, string[]>; // contextId -> eventId[]
  musicAlbums: Record<string, string[]>; // contextId -> eventId[]
  replies: Record<string, string[]>; // parentEventId -> reply eventIds
  reposts: Record<string, string[]>; // targetEventId -> repost eventIds
  repostsByAuthor: Record<string, string[]>; // pubkey -> repost eventIds
  quotes: Record<string, string[]>; // targetEventId -> quote eventIds
  /** Locally hidden message IDs (delete for me) */
  deletedMessageIds: Record<string, true>;
  /** originalEventId -> editEventId (latest edit wins) */
  editedMessages: Record<string, string>;
  /** Event IDs that have been deleted via kind:5 — prevents re-delivery from relays */
  deletedNoteIds: Record<string, true>;
  /** Addressable IDs deleted via kind:5 "a" tags — maps addr to deletion created_at.
   *  Prevents re-delivered addressable events (music) from external relays. */
  deletedAddrIds: Record<string, number>;
  /** kind:5 deletions whose target is not yet in the store, keyed by target event
   *  id → the pubkeys that requested the deletion. Resolved (with an author check)
   *  when the target arrives — so a third party can't censor a note by deleting an
   *  id it doesn't own (#21). Bounded + never persisted. */
  pendingDeletions: Record<string, string[]>;
}

const initialState = eventsAdapter.getInitialState<EventsExtraState>({
  addrIndex: {},
  chatMessages: recordOf(),
  reels: recordOf(),
  longform: recordOf(),
  liveStreams: recordOf(),
  notesByAuthor: {},
  spaceFeeds: {},
  musicTracks: recordOf(),
  musicAlbums: recordOf(),
  replies: recordOf(),
  reposts: recordOf(),
  repostsByAuthor: {},
  quotes: {},
  deletedMessageIds: {},
  editedMessages: {},
  deletedNoteIds: {},
  deletedAddrIds: {},
  pendingDeletions: {},
});

/** Max distinct pending (unconfirmed) deletions kept — attacker-growable, so FIFO-capped.
 *  Room for both shares of what is kept on disk (`KEPT_DELETIONS`). */
const PENDING_DELETION_CAP = 4000;

/** Max events per feed and per author, against unbounded memory growth. Well
 *  above what "Load more" and the catch-up after a long absence bring in: beyond
 *  it a feed shows its newest posts only (see addToFeeds). */
const FEED_INDEX_CAP = 2_000;

/** Max reply/repost/quote IDs kept per target note. A single hot note can attract
 *  thousands of kind 7/6/1 events; keeping them all bloats memory and makes the
 *  per-card engagement selectors (esp. the repost `.some()` scan) O(n) on every
 *  events-slice change. Newest-N is plenty for counts + "did I repost" checks;
 *  counts on very hot notes saturate at the cap (display reads "300+"). */
const ENGAGEMENT_INDEX_CAP = 300;

/** Media/library index caps (reels, articles, live streams, music). All
 *  recoverable — addressable kinds are IDB-persisted and reload; reels/streams
 *  re-REQ from relays. NOTE: `chatMessages` is deliberately left UNCAPPED so its
 *  ids stay referenced and the entity sweep never evicts chat — received chat has
 *  no recovery path (see sweepEvents / docs/AUDIT_FIX_2026-06_C3_SUBSCRIPTIONS.md). */
const MEDIA_INDEX_CAP = 500;

function pushToIndex(
  index: Record<string, string[]>,
  contextId: string,
  eventId: string,
  cap = 0,
) {
  if (!index[contextId]) {
    index[contextId] = [];
  }
  if (!index[contextId].includes(eventId)) {
    index[contextId].push(eventId);
    // Trim oldest entries if over cap
    if (cap > 0 && index[contextId].length > cap) {
      index[contextId] = index[contextId].slice(-cap);
    }
  }
}

type EventsState = typeof initialState;

/** Add events to feeds, that is to lists that "Load more" extends at the old end.
 *  Over the cap the oldest posts go, not the first to arrive: those are the top
 *  of the feed. Of the same second it is the first to arrive. Reads each list
 *  once, however many events come. */
function addToFeeds(state: EventsState, index: Record<string, string[]>, entries: [key: string, eventId: string][]) {
  // The state before this action: reading it through the draft is slow.
  const before = original(index)!;
  const { entities } = original(state)!;
  const date = (id: string) => entities[id]?.created_at ?? 0;
  const lists = new Map<string, Set<string>>();
  for (const [key, eventId] of entries) lists.set(key, (lists.get(key) ?? new Set(before[key])).add(eventId));
  for (const [key, ids] of lists) {
    if (ids.size === before[key]?.length) continue;
    let list = [...ids];
    if (list.length > FEED_INDEX_CAP) {
      const kept = new Set([...list].reverse().sort((a, b) => date(b) - date(a)).slice(0, FEED_INDEX_CAP));
      list = list.filter((id) => kept.has(id));
    }
    index[key] = list;
  }
}

/** Point the event's address at it, unless a newer version is already there. */
function indexAddress(state: EventsState, event: NostrEvent) {
  if (!isReplaceable(event.kind)) return;
  const address = addressOf(event);
  const current = state.entities[state.addrIndex[address]];
  if (!current || isNewerEvent(event, current)) state.addrIndex[address] = event.id;
}

/** Add an event, or update it in place: the unsorted adapter's upsert puts a new
 *  object there even when nothing differs, which re-renders the event's views. */
function storeEvent(state: EventsState, event: NostrEvent) {
  const known = state.entities[event.id];
  if (known) Object.assign(known, event);
  else eventsAdapter.addOne(state, event);
  indexAddress(state, event);
}

/** Remove entities. An address whose newest version goes falls back to the
 *  newest one left, which takes one scan however many addresses are affected. */
function removeEntities(state: EventsState, ids: string[]) {
  const orphaned = new Set<string>();
  for (const id of ids) {
    const event = state.entities[id];
    if (!event || !isReplaceable(event.kind)) continue;
    const address = addressOf(event);
    if (state.addrIndex[address] === id) {
      delete state.addrIndex[address];
      orphaned.add(address);
    }
  }
  eventsAdapter.removeMany(state, ids);
  if (orphaned.size === 0) return;
  const removed = new Set(ids);
  // The state before this action: reading 20,000 entities through the draft is slow.
  const before = original(state)?.entities ?? state.entities;
  for (const id in before) {
    const event = before[id];
    if (removed.has(id) || !isReplaceable(event.kind)) continue;
    if (orphaned.has(addressOf(event))) indexAddress(state, event);
  }
}

export const eventsSlice = createSlice({
  name: "events",
  initialState,
  reducers: {
    addEvent(state, action: PayloadAction<NostrEvent>) {
      storeEvent(state, action.payload);
    },
    addEvents(state, action: PayloadAction<NostrEvent[]>) {
      for (const event of action.payload) storeEvent(state, event);
    },
    removeEvent(state, action: PayloadAction<string>) {
      removeEntities(state, [action.payload]);
    },
    /** Bulk-evict entities by id (entity-store mark-and-sweep, B2). Only ever
     *  called with UNREFERENCED ids (no secondary index points at them), so this
     *  creates no dangling index refs. Secondary indices (other than
     *  `addrIndex`) and deletion-tracking maps are intentionally untouched. */
    removeManyEvents(state, action: PayloadAction<string[]>) {
      removeEntities(state, action.payload);
    },
    indexChatMessage(
      state,
      action: PayloadAction<{ groupId: string; eventId: string }>,
    ) {
      pushToIndex(
        state.chatMessages,
        action.payload.groupId,
        action.payload.eventId,
      );
    },
    indexReel(
      state,
      action: PayloadAction<{ contextId: string; eventId: string }>,
    ) {
      pushToIndex(
        state.reels,
        action.payload.contextId,
        action.payload.eventId,
        MEDIA_INDEX_CAP,
      );
    },
    indexLongForm(
      state,
      action: PayloadAction<{ contextId: string; eventId: string }>,
    ) {
      pushToIndex(
        state.longform,
        action.payload.contextId,
        action.payload.eventId,
        MEDIA_INDEX_CAP,
      );
    },
    indexLiveStream(
      state,
      action: PayloadAction<{ contextId: string; eventId: string }>,
    ) {
      pushToIndex(
        state.liveStreams,
        action.payload.contextId,
        action.payload.eventId,
        MEDIA_INDEX_CAP,
      );
    },
    indexNote(
      state,
      action: PayloadAction<{ pubkey: string; eventId: string }>,
    ) {
      addToFeeds(state, state.notesByAuthor, [[action.payload.pubkey, action.payload.eventId]]);
    },
    indexSpaceFeed(
      state,
      action: PayloadAction<{ contextId: string; eventId: string }>,
    ) {
      addToFeeds(state, state.spaceFeeds, [[action.payload.contextId, action.payload.eventId]]);
    },
    clearSpaceFeed(state, action: PayloadAction<string>) {
      delete state.spaceFeeds[action.payload];
    },
    /** Remove a specific event ID from ALL space feed arrays (used when an addressable event is replaced) */
    removeEventFromAllSpaceFeeds(state, action: PayloadAction<string>) {
      const eventId = action.payload;
      for (const key of Object.keys(state.spaceFeeds)) {
        const arr = state.spaceFeeds[key];
        if (arr) {
          const idx = arr.indexOf(eventId);
          if (idx !== -1) {
            arr.splice(idx, 1);
          }
        }
      }
    },
    indexMusicTrack(
      state,
      action: PayloadAction<{ contextId: string; eventId: string }>,
    ) {
      pushToIndex(
        state.musicTracks,
        action.payload.contextId,
        action.payload.eventId,
        MEDIA_INDEX_CAP,
      );
    },
    indexMusicAlbum(
      state,
      action: PayloadAction<{ contextId: string; eventId: string }>,
    ) {
      pushToIndex(
        state.musicAlbums,
        action.payload.contextId,
        action.payload.eventId,
        MEDIA_INDEX_CAP,
      );
    },
    indexReply(
      state,
      action: PayloadAction<{ parentEventId: string; eventId: string }>,
    ) {
      pushToIndex(
        state.replies,
        action.payload.parentEventId,
        action.payload.eventId,
        ENGAGEMENT_INDEX_CAP,
      );
    },
    indexRepost(
      state,
      action: PayloadAction<{ targetEventId: string; eventId: string }>,
    ) {
      pushToIndex(
        state.reposts,
        action.payload.targetEventId,
        action.payload.eventId,
        ENGAGEMENT_INDEX_CAP,
      );
    },
    indexRepostByAuthor(
      state,
      action: PayloadAction<{ pubkey: string; eventId: string }>,
    ) {
      pushToIndex(
        state.repostsByAuthor,
        action.payload.pubkey,
        action.payload.eventId,
      );
    },
    indexQuote(
      state,
      action: PayloadAction<{ targetEventId: string; eventId: string }>,
    ) {
      pushToIndex(
        state.quotes,
        action.payload.targetEventId,
        action.payload.eventId,
        ENGAGEMENT_INDEX_CAP,
      );
    },
    // ── Batched index reducers (eventPipeline flush) ──────────────────
    // One dispatch applies many index entries, collapsing burst-path
    // dispatch density. Each mirrors its single-item counterpart above
    // and uses the same helper, so cap/dedup behaviour is identical.
    indexNotes(state, action: PayloadAction<{ pubkey: string; eventId: string }[]>) {
      addToFeeds(state, state.notesByAuthor, action.payload.map((it) => [it.pubkey, it.eventId]));
    },
    indexReplies(state, action: PayloadAction<{ parentEventId: string; eventId: string }[]>) {
      for (const it of action.payload) pushToIndex(state.replies, it.parentEventId, it.eventId, ENGAGEMENT_INDEX_CAP);
    },
    indexReposts(state, action: PayloadAction<{ targetEventId: string; eventId: string }[]>) {
      for (const it of action.payload) pushToIndex(state.reposts, it.targetEventId, it.eventId, ENGAGEMENT_INDEX_CAP);
    },
    indexRepostsByAuthor(state, action: PayloadAction<{ pubkey: string; eventId: string }[]>) {
      for (const it of action.payload) pushToIndex(state.repostsByAuthor, it.pubkey, it.eventId);
    },
    indexQuotes(state, action: PayloadAction<{ targetEventId: string; eventId: string }[]>) {
      for (const it of action.payload) pushToIndex(state.quotes, it.targetEventId, it.eventId, ENGAGEMENT_INDEX_CAP);
    },
    indexChatMessages(state, action: PayloadAction<{ groupId: string; eventId: string }[]>) {
      for (const it of action.payload) pushToIndex(state.chatMessages, it.groupId, it.eventId);
    },
    indexReels(state, action: PayloadAction<{ contextId: string; eventId: string }[]>) {
      for (const it of action.payload) pushToIndex(state.reels, it.contextId, it.eventId, MEDIA_INDEX_CAP);
    },
    indexLongForms(state, action: PayloadAction<{ contextId: string; eventId: string }[]>) {
      for (const it of action.payload) pushToIndex(state.longform, it.contextId, it.eventId, MEDIA_INDEX_CAP);
    },
    indexLiveStreams(state, action: PayloadAction<{ contextId: string; eventId: string }[]>) {
      for (const it of action.payload) pushToIndex(state.liveStreams, it.contextId, it.eventId, MEDIA_INDEX_CAP);
    },
    indexMusicTracks(state, action: PayloadAction<{ contextId: string; eventId: string }[]>) {
      for (const it of action.payload) pushToIndex(state.musicTracks, it.contextId, it.eventId, MEDIA_INDEX_CAP);
    },
    indexMusicAlbums(state, action: PayloadAction<{ contextId: string; eventId: string }[]>) {
      for (const it of action.payload) pushToIndex(state.musicAlbums, it.contextId, it.eventId, MEDIA_INDEX_CAP);
    },
    indexSpaceFeeds(state, action: PayloadAction<{ contextId: string; eventId: string }[]>) {
      addToFeeds(state, state.spaceFeeds, action.payload.map((it) => [it.contextId, it.eventId]));
    },
    /** Locally hide a message (delete for me) */
    hideMessage(state, action: PayloadAction<string>) {
      state.deletedMessageIds[action.payload] = true;
    },
    /** Restore persisted deleted message IDs on startup */
    restoreDeletedMessageIds(state, action: PayloadAction<Record<string, true>>) {
      state.deletedMessageIds = action.payload;
    },
    /** Remove a chat message from the secondary index */
    removeChatMessage(
      state,
      action: PayloadAction<{ contextId: string; eventId: string }>,
    ) {
      const { contextId, eventId } = action.payload;
      const list = state.chatMessages[contextId];
      if (list) {
        state.chatMessages[contextId] = list.filter((id) => id !== eventId);
      }
    },
    /** Remove a repost from the repostsByAuthor secondary index */
    removeRepost(
      state,
      action: PayloadAction<{ pubkey: string; eventId: string }>,
    ) {
      const { pubkey, eventId } = action.payload;
      const list = state.repostsByAuthor[pubkey];
      if (list) {
        state.repostsByAuthor[pubkey] = list.filter((id) => id !== eventId);
      }
    },
    /** Remove a note from the notesByAuthor secondary index */
    removeNote(
      state,
      action: PayloadAction<{ pubkey: string; eventId: string }>,
    ) {
      const { pubkey, eventId } = action.payload;
      const list = state.notesByAuthor[pubkey];
      if (list) {
        state.notesByAuthor[pubkey] = list.filter((id) => id !== eventId);
      }
    },
    /** Map an original event to its edit replacement. The newest edit stays,
     *  whichever arrives last: relays hand out history newest first. */
    indexEditedMessage(
      state,
      action: PayloadAction<{ originalId: string; editEventId: string }>,
    ) {
      const { originalId, editEventId } = action.payload;
      const now = state.entities[state.editedMessages[originalId]];
      const next = state.entities[editEventId];
      if (now && next && isLaterEdit(now, next)) return;
      state.editedMessages[originalId] = editEventId;
    },
    /** Take back an edit that was refused: the message reads as it did before,
     *  by its previous edit or as it was written. */
    unindexEditedMessage(
      state,
      action: PayloadAction<{ originalId: string; editEventId: string; before?: string }>,
    ) {
      const { originalId, editEventId, before } = action.payload;
      if (state.editedMessages[originalId] !== editEventId) return;
      if (before) state.editedMessages[originalId] = before;
      else delete state.editedMessages[originalId];
    },
    /** Track a deleted note/repost ID to prevent re-delivery from relays */
    trackDeletedNote(state, action: PayloadAction<string>) {
      state.deletedNoteIds[action.payload] = true;
    },
    /** Track deleted addressable IDs with their deletion timestamps.
     *  Events with created_at <= the timestamp are rejected on re-delivery.
     *  All of one event at once: each change copies the whole record. */
    trackDeletedAddrs(state, action: PayloadAction<Record<string, number>>) {
      for (const [addr, ts] of Object.entries(action.payload)) {
        const prev = state.deletedAddrIds[addr] ?? 0;
        state.deletedAddrIds[addr] = Math.max(prev, ts);
      }
    },
    /** Record a kind:5 whose targets are not yet known. Applied (with an author
     *  check) only when a target event arrives. (#21) */
    trackPendingDeletions(state, action: PayloadAction<{ eventIds: string[]; deleter: string }>) {
      const { pendingDeletions } = state;
      const { eventIds, deleter } = action.payload;
      for (const id of eventIds) {
        if (!pendingDeletions[id]) pendingDeletions[id] = [deleter];
        else if (!pendingDeletions[id].includes(deleter)) pendingDeletions[id].push(deleter);
      }
      for (const id of Object.keys(pendingDeletions).slice(0, -PENDING_DELETION_CAP)) delete pendingDeletions[id];
    },
    /** Bulk version for the deletions saved by earlier sessions, at startup.
     *  In order of rising worth: over the cap, the first ones go. */
    restorePendingDeletions(state, action: PayloadAction<Record<string, string[]>>) {
      // A Map, because an id is whatever somebody wrote in a tag: "constructor" too.
      const all = new Map(Object.entries(action.payload));
      for (const [id, deleters] of Object.entries(state.pendingDeletions)) {
        all.set(id, [...new Set([...(all.get(id) ?? []), ...deleters])]);
      }
      state.pendingDeletions = Object.fromEntries([...all].slice(-PENDING_DELETION_CAP));
    },
    clearPendingDeletion(state, action: PayloadAction<string>) {
      delete state.pendingDeletions[action.payload];
    },
  },
});

export const eventsSelectors = eventsAdapter.getSelectors();

/** The newest loaded event at a `kind:pubkey:d` address (`d` is empty when
 *  the event has no `d` tag). The author is part of the address, so an event someone
 *  else published under the same `d` is never returned. */
export function selectEventByAddress(events: EventsState, address: string): NostrEvent | undefined {
  return events.entities[events.addrIndex[address]];
}

export const {
  addEvent,
  addEvents,
  removeEvent,
  removeManyEvents,
  indexChatMessage,
  indexReel,
  indexLongForm,
  indexLiveStream,
  indexNote,
  indexSpaceFeed,
  clearSpaceFeed,
  removeEventFromAllSpaceFeeds,
  indexMusicTrack,
  indexMusicAlbum,
  indexReply,
  indexRepost,
  indexRepostByAuthor,
  indexQuote,
  indexNotes,
  indexReplies,
  indexReposts,
  indexRepostsByAuthor,
  indexQuotes,
  indexChatMessages,
  indexReels,
  indexLongForms,
  indexLiveStreams,
  indexMusicTracks,
  indexMusicAlbums,
  indexSpaceFeeds,
  hideMessage,
  restoreDeletedMessageIds,
  removeChatMessage,
  removeNote,
  removeRepost,
  indexEditedMessage,
  unindexEditedMessage,
  trackDeletedNote,
  trackDeletedAddrs,
  trackPendingDeletions,
  restorePendingDeletions,
  clearPendingDeletion,
} = eventsSlice.actions;
