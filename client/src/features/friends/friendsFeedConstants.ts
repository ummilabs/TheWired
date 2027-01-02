import type { SpaceChannel, SpaceChannelType } from "../../types/space";
import { getSpaceChannelRoute } from "../spaces/spaceChannelRoutes";
import { EVENT_KINDS } from "../../types/nostr";
import { DEFAULT_FEED_ORDER, type FeedOrderId } from "./feedOrders";
import { DEFAULT_FEED_SOURCE, type FeedSourceId } from "./feedSources";

/** Sentinel space ID for the Friends Feed virtual space */
export const FRIENDS_FEED_ID = "__friends_feed__";

/**
 * What one source brings to a Feed channel is kept under this key: the posts,
 * how far they were loaded, the subscriptions, the place on screen. The
 * pipeline files by author under the plain key, which is the default source's.
 * Another order is another list.
 */
export function friendsFeedKey(channelType: string, source: FeedSourceId, order: FeedOrderId = DEFAULT_FEED_ORDER): string {
  const key = `${FRIENDS_FEED_ID}:${channelType}`;
  const ofSource = source === DEFAULT_FEED_SOURCE ? key : `${key}@${source}`;
  return order === DEFAULT_FEED_ORDER ? ofSource : `${ofSource}/${order}`;
}

/**
 * Kinds to subscribe for a Feed channel. Appends reposts (kind:6) to the notes
 * channel when the pref is on — deliberately NOT added to the shared
 * SPACE_CHANNEL_ROUTES, which would change real space feeds too.
 */
export function getFriendsFeedKinds(
  channelType: string,
  showReposts: boolean,
): number[] | undefined {
  const route = getSpaceChannelRoute(channelType);
  if (!route) return undefined;
  if (channelType === "notes" && showReposts) {
    return [...route.kinds, EVENT_KINDS.REPOST];
  }
  return route.kinds;
}

/** Hardcoded channels for the Friends Feed */
export const FRIENDS_FEED_CHANNELS: SpaceChannel[] = [
  {
    id: "notes",
    spaceId: FRIENDS_FEED_ID,
    type: "notes" as SpaceChannelType,
    label: "Notes",
    position: 0,
    isDefault: true,
    adminOnly: false,
    slowModeSeconds: 0,
    feedMode: "all",
  },
  {
    id: "media",
    spaceId: FRIENDS_FEED_ID,
    type: "media" as SpaceChannelType,
    label: "Media",
    position: 1,
    isDefault: false,
    adminOnly: false,
    slowModeSeconds: 0,
    feedMode: "all",
  },
  {
    id: "articles",
    spaceId: FRIENDS_FEED_ID,
    type: "articles" as SpaceChannelType,
    label: "Articles",
    position: 2,
    isDefault: false,
    adminOnly: false,
    slowModeSeconds: 0,
    feedMode: "all",
  },
];
