import { fetchSpaceEmoji } from "@/lib/api/spaceEmoji";
import { setSpaceEmoji } from "../slices/emojiSlice";
import type { AppDispatch, RootState } from "../index";

/** Read a space's emoji. What was known stays when the server can't say. */
export function loadSpaceEmoji(spaceId: string) {
  return async (dispatch: AppDispatch, getState: () => RootState): Promise<void> => {
    const me = getState().identity.pubkey;
    try {
      const { data } = await fetchSpaceEmoji(spaceId);
      if (getState().identity.pubkey === me && Array.isArray(data)) dispatch(setSpaceEmoji({ spaceId, emojis: data }));
    } catch {
      // Offline, or a server without space emoji.
    }
  };
}
