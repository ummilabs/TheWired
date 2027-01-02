import { store } from "@/store";
import { setFeedSource } from "@/store/slices/feedPrefsSlice";
import { switchFriendsFeedChannel } from "@/lib/nostr/groupSubscriptions";
import { selectActiveChannelType } from "@/features/spaces/spaceSelectors";
import { persistCurrentFeedPrefs } from "./feedPrefsPersistence";
import type { FeedSourceId } from "./feedSources";

/** Show another source in the Feed, and remember it for this account. */
export function switchFeedSource(source: FeedSourceId): void {
  if (store.getState().feedPrefs.source === source) return;
  store.dispatch(setFeedSource(source));
  persistCurrentFeedPrefs();
  switchFriendsFeedChannel(selectActiveChannelType(store.getState()));
}
