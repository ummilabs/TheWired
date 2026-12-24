import type { NostrEvent } from "../../types/nostr";

/**
 * An addressable event's `published_at` (seconds): when it was first
 * published, kept unchanged across its edits (articles, music tracks and
 * projects). Undefined when absent or not believable: a value that is not a
 * positive number, or one later than the version itself (milliseconds, a
 * clock far ahead) is read as the version's own `created_at` instead.
 */
export function readPublishedAt(event: Pick<NostrEvent, "tags" | "created_at">): number | undefined {
  const raw = event.tags.find((t) => t[0] === "published_at")?.[1];
  if (raw === undefined) return undefined;
  const at = Number(raw);
  if (!Number.isFinite(at) || at <= 0) return undefined;
  return Math.min(Math.floor(at), event.created_at);
}
