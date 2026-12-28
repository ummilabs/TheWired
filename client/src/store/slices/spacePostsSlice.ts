import { createSlice, type PayloadAction } from "@reduxjs/toolkit";
import type { NostrEvent } from "../../types/nostr";

/** A message or poll of mine that the space's relay refused. */
export interface RefusedPost {
  /** As the channel showed it (opened, in an encrypted space): enough to send
   *  it again. */
  event: NostrEvent;
  /** The relay's reason, as it sent it. */
  message: string;
}

/**
 * My own posts in spaces, by what the spaces' relays answered: the refused
 * ones, kept so that nothing written gets lost, and when each channel last took
 * one, which is what slow mode counts from. Keys are "spaceId:channelId".
 * For this session only.
 */
interface SpacePostsState {
  refused: Record<string, RefusedPost[]>;
  /** Unix seconds, by this computer's clock. */
  lastPostAt: Record<string, number>;
}

const initialState: SpacePostsState = { refused: {}, lastPostAt: {} };

export const spacePostsSlice = createSlice({
  name: "spacePosts",
  initialState,
  reducers: {
    addRefusedPost(state, action: PayloadAction<{ channelKey: string; post: RefusedPost }>) {
      const { channelKey, post } = action.payload;
      const list = (state.refused[channelKey] ??= []);
      if (!list.some((p) => p.event.id === post.event.id)) list.push(post);
    },
    dropRefusedPost(state, action: PayloadAction<string>) {
      for (const [key, list] of Object.entries(state.refused)) {
        const kept = list.filter((p) => p.event.id !== action.payload);
        if (kept.length === list.length) continue;
        if (kept.length > 0) state.refused[key] = kept;
        else delete state.refused[key];
      }
    },
    setLastPostAt(state, action: PayloadAction<{ channelKey: string; at: number }>) {
      state.lastPostAt[action.payload.channelKey] = action.payload.at;
    },
  },
});

export const { addRefusedPost, dropRefusedPost, setLastPostAt } = spacePostsSlice.actions;
