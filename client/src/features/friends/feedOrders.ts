import type { RootState } from "@/store";
import type { NostrFeedQuery } from "@/lib/api/feeds";

/**
 * In which order the Everything source is shown. `live` is newest first, from
 * the person's own relays. The others are finished lists of notes that the
 * server made, the same for everyone.
 */
export type FeedOrderId = "live" | "algorithm" | "top-6h" | "top-24h" | "top-7d";

export interface FeedOrder {
  id: FeedOrderId;
  label: string;
  /** What the server is asked for. Without it, the relays are asked. */
  query?: NostrFeedQuery;
}

export const FEED_ORDERS: readonly FeedOrder[] = [
  { id: "live", label: "Live" },
  { id: "algorithm", label: "The algorithm", query: { order: "algorithm" } },
  { id: "top-6h", label: "Top of 6 hours", query: { order: "top", window: "6h" } },
  { id: "top-24h", label: "Top of 24 hours", query: { order: "top", window: "24h" } },
  { id: "top-7d", label: "Top of the week", query: { order: "top", window: "7d" } },
];

export const DEFAULT_FEED_ORDER: FeedOrderId = "live";

/** What was stored may come from another version of the app. */
export function isFeedOrderId(value: unknown): value is FeedOrderId {
  return FEED_ORDERS.some((o) => o.id === value);
}

export function feedOrder(id: FeedOrderId): FeedOrder {
  return FEED_ORDERS.find((o) => o.id === id) ?? FEED_ORDERS[0];
}

/**
 * The order a Feed channel is shown in, which need not be the one the person
 * chose: only the notes of Everything have a choice, and a server may not offer
 * it, or lack that one list. Until the server has answered, the choice counts.
 */
export function shownFeedOrder(state: RootState, channelType: string): FeedOrderId {
  const { source, order } = state.feedPrefs;
  const { ranked, rankedMissing } = state.feed;
  if (channelType !== "notes" || source !== "everything" || ranked === "unavailable" || rankedMissing === order) {
    return DEFAULT_FEED_ORDER;
  }
  return order;
}
