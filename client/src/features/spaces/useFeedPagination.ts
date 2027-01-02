import { useCallback, useEffect } from "react";
import { useAppSelector } from "../../store/hooks";
import { enterFriendsFeed, switchSpaceChannel } from "../../lib/nostr/groupSubscriptions";
import { loadMoreOf } from "../../lib/nostr/feedPager";
import { selectActiveChannelType, selectActiveSpace, selectFeedKey } from "./spaceSelectors";
import { shownFeedOrder } from "../friends/feedOrders";
import { FRIENDS_FEED_ID } from "../friends/friendsFeedConstants";
import { loadMoreRanked } from "../friends/rankedFeed";
import type { FeedMeta } from "../../store/slices/feedSlice";

const NOT_OPEN: FeedMeta = {
  isRefreshing: false,
  isLoadingMore: false,
  hasMore: false,
};

/**
 * Refresh and "Load more" for a feed of the active space, and what the store
 * says about it. Channels of one type share how far their feed was loaded.
 *
 * Selecting a channel opens its feed. If that could not be done yet, because
 * the follow list or the members had not arrived, it is opened here.
 */
export function useFeedPagination(channelType: string, channelId?: string) {
  const activeSpace = useAppSelector(selectActiveSpace);
  const activeSpaceId = useAppSelector((s) => s.spaces.activeSpaceId);
  const isFriendsFeed = activeSpaceId === FRIENDS_FEED_ID;
  const key = useAppSelector(selectFeedKey(channelType));
  const meta = useAppSelector((s) => s.feed.meta[key]);
  const isRanked = useAppSelector((s) => isFriendsFeed && shownFeedOrder(s, channelType) !== "live");
  const follows = useAppSelector((s) => s.identity.followList.length);
  const onScreen = useAppSelector((s) => selectActiveChannelType(s) === channelType);

  // Opening a feed again asks for the newest posts and keeps what is loaded.
  const refresh = useCallback(() => {
    if (isFriendsFeed) enterFriendsFeed(channelType, { refresh: true });
    else if (activeSpace) switchSpaceChannel(activeSpace, channelType, channelId);
  }, [activeSpace, isFriendsFeed, channelType, channelId]);

  const isOpen = !!meta;
  useEffect(() => {
    // Panels stay mounted while another channel is on screen, in the next space
    // too. Opening their feed there would close that channel.
    if (onScreen && !isOpen) refresh();
  }, [onScreen, isOpen, refresh, follows, key]);

  const loadMore = useCallback(() => void (isRanked ? loadMoreRanked(key) : loadMoreOf(key)), [isRanked, key]);

  return { key, meta: meta ?? NOT_OPEN, refresh, loadMore };
}
