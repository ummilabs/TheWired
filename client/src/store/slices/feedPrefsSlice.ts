import { createSelector, createSlice, type PayloadAction } from "@reduxjs/toolkit";
import type { RootState } from "../index";
import { DEFAULT_FEED_ORDER, type FeedOrderId } from "../../features/friends/feedOrders";
import { DEFAULT_FEED_SOURCE, type FeedSourceId } from "../../features/friends/feedSources";

/**
 * Per-account preferences for the Feed.
 * Persisted via `userStateStore` ("feed_prefs") — see feedPrefsPersistence.ts.
 * `hiddenPubkeys` is a local-only hide list: accounts hidden from the Feed on
 * this device without publishing anything (unlike the NIP-51 mute list).
 */

export interface FeedPrefs {
  source: FeedSourceId;
  /** As chosen. What is shown can differ: see shownFeedOrder. */
  order: FeedOrderId;
  showReplies: boolean;
  showReposts: boolean;
  hiddenPubkeys: string[];
}

const initialState: FeedPrefs = {
  source: DEFAULT_FEED_SOURCE,
  order: DEFAULT_FEED_ORDER,
  showReplies: false,
  showReposts: false,
  hiddenPubkeys: [],
};

export const feedPrefsSlice = createSlice({
  name: "feedPrefs",
  initialState,
  reducers: {
    /** Replace the whole prefs object (hydration from IndexedDB at login). */
    setFeedPrefs(_state, action: PayloadAction<FeedPrefs>) {
      return action.payload;
    },
    setFeedSource(state, action: PayloadAction<FeedSourceId>) {
      state.source = action.payload;
    },
    setFeedOrder(state, action: PayloadAction<FeedOrderId>) {
      state.order = action.payload;
    },
    setShowReplies(state, action: PayloadAction<boolean>) {
      state.showReplies = action.payload;
    },
    setShowReposts(state, action: PayloadAction<boolean>) {
      state.showReposts = action.payload;
    },
    hideAccount(state, action: PayloadAction<string>) {
      if (!state.hiddenPubkeys.includes(action.payload)) {
        state.hiddenPubkeys.push(action.payload);
      }
    },
    unhideAccount(state, action: PayloadAction<string>) {
      state.hiddenPubkeys = state.hiddenPubkeys.filter(
        (p) => p !== action.payload,
      );
    },
  },
});

export const {
  setFeedPrefs,
  setFeedSource,
  setFeedOrder,
  setShowReplies,
  setShowReposts,
  hideAccount,
  unhideAccount,
} = feedPrefsSlice.actions;

export const selectFeedSource = (state: RootState) => state.feedPrefs.source;
export const selectShowReplies = (state: RootState) =>
  state.feedPrefs.showReplies;
export const selectShowReposts = (state: RootState) =>
  state.feedPrefs.showReposts;
export const selectHiddenPubkeys = (state: RootState) =>
  state.feedPrefs.hiddenPubkeys;

/** Memoized Set of locally hidden pubkeys (stable until the list changes). */
export const selectHiddenPubkeySet = createSelector(
  [selectHiddenPubkeys],
  (pubkeys) => new Set(pubkeys),
);
