import { createSlice, type PayloadAction } from "@reduxjs/toolkit";
import type { CustomEmoji, EmojiSet } from "@/types/emoji";

interface EmojiState {
  /** Single emoji on the person's own list (kind 10030). */
  userEmojis: CustomEmoji[];
  /** The packs that list names: "30030:pubkey:d". */
  setRefs: string[];
  /** Packs seen on relays, by address. Anybody's: only the person's own and
   *  the ones in `setRefs` are offered (useOfferedEmoji). */
  emojiSets: Record<string, EmojiSet>;
  /** Each space's own emoji, as its server lists them. */
  bySpace: Record<string, CustomEmoji[]>;
}

const initialState: EmojiState = { userEmojis: [], setRefs: [], emojiSets: {}, bySpace: {} };

export const emojiSlice = createSlice({
  name: "emoji",
  initialState,
  reducers: {
    setUserEmojis(state, action: PayloadAction<CustomEmoji[]>) {
      state.userEmojis = action.payload;
    },
    setEmojiSetRefs(state, action: PayloadAction<string[]>) {
      state.setRefs = action.payload;
    },
    /** A relay may send an older version of a pack after the newer one. */
    addEmojiSet(state, action: PayloadAction<EmojiSet>) {
      const set = action.payload;
      const known = state.emojiSets[set.addressableId];
      if (!known || known.createdAt <= set.createdAt) state.emojiSets[set.addressableId] = set;
    },
    setSpaceEmoji(state, action: PayloadAction<{ spaceId: string; emojis: CustomEmoji[] }>) {
      state.bySpace[action.payload.spaceId] = action.payload.emojis;
    },
  },
});

export const { setUserEmojis, setEmojiSetRefs, addEmojiSet, setSpaceEmoji } = emojiSlice.actions;
