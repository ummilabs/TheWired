import type { NostrEvent } from "@/types/nostr";
import { api } from "./client";
import type { PostType } from "./search";

export interface TrendingPost {
  /** People zapped, commented on, reposted or reacted to it in the last day.
   *  False for the newest posts, which end the list when there are few. */
  engaged: boolean;
  event: NostrEvent;
}

/** What trends now, best first. */
export async function getTrending(opts: { type: PostType; limit: number; signal?: AbortSignal }) {
  const params = new URLSearchParams({ type: opts.type, limit: String(opts.limit) });
  return api<TrendingPost[]>(`/feeds/trending?${params}`, { auth: false, signal: opts.signal });
}

export interface NostrFeedQuery {
  order: "algorithm" | "top";
  /** For `top`. */
  window?: "6h" | "24h" | "7d";
}

export interface NostrFeedItem {
  /** Not checked yet: neither its shape nor its signature. */
  event: NostrEvent;
  /** To be covered like a note with a content warning. */
  sensitive: boolean;
}

export interface NostrFeedPage {
  /** When the list was made, in seconds. 0: the server did not say. */
  builtAt: number;
  /** The server has not made a new one for a while. */
  stale: boolean;
  /** Best first. */
  items: NostrFeedItem[];
  /** The cursor of the next page. Null: this was the last one. */
  next: string | null;
}

/** One page of a ranked list of notes from public relays. Sent without a
 *  signature, so that the server does not learn who reads. */
export async function getNostrFeed(
  opts: NostrFeedQuery & { limit: number; cursor?: string; signal?: AbortSignal },
): Promise<NostrFeedPage> {
  const params = new URLSearchParams({ order: opts.order, limit: String(opts.limit) });
  if (opts.window) params.set("window", opts.window);
  if (opts.cursor) params.set("cursor", opts.cursor);
  const { data } = await api<Partial<Record<keyof NostrFeedPage, unknown>> | null>(`/feeds/nostr?${params}`, {
    auth: false,
    signal: opts.signal,
  });
  if (!data || !Array.isArray(data.items)) throw new Error("Not a page of a feed");
  const builtAt = Number(data.builtAt);
  return {
    builtAt: builtAt > 0 && Number.isFinite(builtAt) ? builtAt : 0,
    stale: data.stale === true,
    items: (data.items as (Partial<NostrFeedItem> | null)[]).flatMap((item) =>
      item?.event ? [{ event: item.event, sensitive: !!item.sensitive }] : [],
    ),
    next: typeof data.next === "string" && data.next !== "" ? data.next : null,
  };
}
