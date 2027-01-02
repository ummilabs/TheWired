import { store } from "@/store";
import { setRankedMissing } from "@/store/slices/feedSlice";
import { setFeedOrder } from "@/store/slices/feedPrefsSlice";
import { switchFriendsFeedChannel } from "@/lib/nostr/groupSubscriptions";
import { selectActiveChannelType } from "@/features/spaces/spaceSelectors";
import { persistCurrentFeedPrefs } from "./feedPrefsPersistence";
import type { FeedOrderId } from "./feedOrders";

/** Show Everything in another order, and remember it for this account. */
export function switchFeedOrder(order: FeedOrderId): void {
  const { feed, feedPrefs } = store.getState();
  // The one that the server lacked can be chosen again: it is asked for anew.
  if (feedPrefs.order === order && !feed.rankedMissing) return;
  store.dispatch(setRankedMissing(null));
  store.dispatch(setFeedOrder(order));
  persistCurrentFeedPrefs();
  switchFriendsFeedChannel(selectActiveChannelType(store.getState()));
}
