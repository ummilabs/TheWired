import { createSlice, type PayloadAction } from "@reduxjs/toolkit";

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
}

export type LoadMoreError = "unreachable" | "timeout";

interface FeedState {
  /** Keyed by contextId: `${spaceId}:${channelType}` */
  meta: Record<string, FeedMeta>;
}

const initialState: FeedState = {
  meta: {},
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
  clearFeedMeta,
} = feedSlice.actions;
