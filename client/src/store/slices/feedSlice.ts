import { createSlice, type PayloadAction } from "@reduxjs/toolkit";
import type { FeedOrderId } from "../../features/friends/feedOrders";

/** What a feed's list and its "Load more" show. How far each relay has answered
 *  is kept by lib/nostr/feedPager.ts, which alone sets `loadedTo` and `hasMore`. */
export interface FeedMeta {
  isRefreshing: boolean;
  isLoadingMore: boolean;
  /** False once every relay that was asked has nothing older. */
  hasMore: boolean;
  /** While there is more, the list ends here: older posts may be known already,
   *  but with others missing in between. 0 or absent: show everything. */
  loadedTo?: number;
  /** Why the last "load more" produced nothing, when it failed rather than
   *  reached the end: `unreachable` = the request could not be sent to any
   *  relay, `timeout` = it was sent and no relay answered in time. Cleared when
   *  the next attempt starts, or when the list goes on after all. */
  loadMoreError?: LoadMoreError | null;
  /** Posts newer than the list, in a feed that does not put them in by itself:
   *  the reader is told, and asks for them. */
  waiting?: string[];
  /** For a list that the server made (features/friends/rankedFeed.ts). */
  list?: RankedList;
}

export interface RankedList {
  /** Another number: another list, which starts at its top. */
  no: number;
  /** When it was made, in seconds. 0: unknown. */
  builtAt: number;
  /** The server has not made a new one for a while. */
  stale: boolean;
  /** The reader asked for a new one and it did not come. */
  refreshFailed?: boolean;
}

/** `server`: the list comes from our server and that did not answer. */
export type LoadMoreError = "unreachable" | "timeout" | "server";

interface FeedState {
  /** Keyed by contextId: `${spaceId}:${channelType}` */
  meta: Record<string, FeedMeta>;
  /** Whether the server makes ranked lists. `unknown`: not asked yet. */
  ranked: "unknown" | "available" | "unavailable";
  /** The order they chose, when the server has others but not that one. */
  rankedMissing: FeedOrderId | null;
  /** Notes the server found to need a cover, though they do not say so. */
  sensitive: Record<string, true>;
}

const initialState: FeedState = {
  meta: {},
  ranked: "unknown",
  rankedMissing: null,
  sensitive: {},
};

function ensureMeta(state: FeedState, contextId: string): FeedMeta {
  if (!state.meta[contextId]) {
    state.meta[contextId] = {
      isRefreshing: false,
      isLoadingMore: false,
      hasMore: true,
    };
  }
  return state.meta[contextId];
}

export const feedSlice = createSlice({
  name: "feed",
  initialState,
  reducers: {
    setRefreshing(
      state,
      action: PayloadAction<{ contextId: string; value: boolean }>,
    ) {
      ensureMeta(state, action.payload.contextId).isRefreshing =
        action.payload.value;
    },

    setLoadingMore(
      state,
      action: PayloadAction<{ contextId: string; value: boolean }>,
    ) {
      const meta = ensureMeta(state, action.payload.contextId);
      meta.isLoadingMore = action.payload.value;
      // A new attempt clears the previous failure.
      if (action.payload.value) meta.loadMoreError = null;
    },

    setLoadMoreError(
      state,
      action: PayloadAction<{ contextId: string; value: LoadMoreError | null }>,
    ) {
      ensureMeta(state, action.payload.contextId).loadMoreError =
        action.payload.value;
    },

    /** Where the list ends now, and whether anything older is left to load. */
    setLoaded(
      state,
      action: PayloadAction<{ contextId: string; loadedTo: number; hasMore: boolean }>,
    ) {
      const { contextId, loadedTo, hasMore } = action.payload;
      const meta = ensureMeta(state, contextId);
      if (meta.loadMoreError && (meta.loadedTo !== loadedTo || !hasMore)) meta.loadMoreError = null;
      meta.loadedTo = loadedTo;
      meta.hasMore = hasMore;
    },

    setWaiting(state, action: PayloadAction<{ contextId: string; ids: string[] }>) {
      ensureMeta(state, action.payload.contextId).waiting = action.payload.ids;
    },

    setRankedAvailable(state, action: PayloadAction<boolean>) {
      state.ranked = action.payload ? "available" : "unavailable";
    },

    setRankedMissing(state, action: PayloadAction<FeedOrderId | null>) {
      state.rankedMissing = action.payload;
    },

    /** A page of a list that the server made. Nothing is cut off at a date. */
    setRankedPage(
      state,
      action: PayloadAction<{ contextId: string; list: RankedList; hasMore: boolean; sensitive: string[] }>,
    ) {
      const { contextId, list, hasMore, sensitive } = action.payload;
      Object.assign(ensureMeta(state, contextId), { list, hasMore, loadedTo: 0, loadMoreError: null });
      for (const id of sensitive) state.sensitive[id] = true;
    },

    setRefreshFailed(state, action: PayloadAction<{ contextId: string }>) {
      const { list } = ensureMeta(state, action.payload.contextId);
      if (list) list.refreshFailed = true;
    },

    clearFeedMeta(state, action: PayloadAction<string>) {
      delete state.meta[action.payload];
    },
  },
});

export const {
  setRefreshing,
  setLoadingMore,
  setLoadMoreError,
  setLoaded,
  setWaiting,
  setRankedAvailable,
  setRankedMissing,
  setRankedPage,
  setRefreshFailed,
  clearFeedMeta,
} = feedSlice.actions;
