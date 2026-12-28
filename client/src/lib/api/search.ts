import type { NostrEvent } from "@/types/nostr";
import { api } from "./client";

/** What public posts can be narrowed to: notes, articles, pictures and videos. */
export type PostType = "note" | "article" | "media";

/** Public posts whose text matches, best match first. */
export async function searchPosts(query: string, opts: { type: PostType; limit: number; signal?: AbortSignal }) {
  const params = new URLSearchParams({ q: query, type: opts.type, limit: String(opts.limit) });
  return api<NostrEvent[]>(`/search?${params}`, { auth: false, signal: opts.signal });
}
