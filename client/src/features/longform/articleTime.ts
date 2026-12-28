import type { NostrEvent } from "../../types/nostr";

/** Where an article stands in a list by date: when it was first published, which
 *  an edit does not change. Never later than the event itself, because relays
 *  page by that, and an older page may only add articles further down. */
export function articleTime(event: NostrEvent): number {
  const published = Number(event.tags.find((t) => t[0] === "published_at")?.[1]);
  return published > 0 ? Math.min(published, event.created_at) : event.created_at;
}
