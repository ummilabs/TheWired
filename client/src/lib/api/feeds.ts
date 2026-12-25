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
