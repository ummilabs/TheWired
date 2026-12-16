import { LRUCache } from "lru-cache";
import type { NostrEvent } from "@/types/nostr";

/**
 * The first `wss://` relay each shareable post arrived from, so a copied link
 * can name it as a relay hint (`lib/share/webLinks.ts`). Bounded; posts that
 * age out, or were loaded from the local cache, just get the platform relay.
 *
 * Only kinds people share as posts are kept, and only `wss://` relays: a
 * `ws://` relay never goes into a link, so it isn't worth the memory.
 */

const SHAREABLE_KINDS = new Set([1, 6, 16, 20, 21, 22, 1068, 1111, 30023, 34235, 34236]);

const seen = new LRUCache<string, string>({ max: 5000 });

/** Record where `event` was first seen. Later relays don't replace it. */
export function noteSeenOn(event: Pick<NostrEvent, "id" | "kind">, relayUrl: string): void {
  if (!SHAREABLE_KINDS.has(event.kind) || !relayUrl.startsWith("wss://")) return;
  if (!seen.has(event.id)) seen.set(event.id, relayUrl);
}

/** The relay `eventId` was first seen on, if it was recorded. */
export function seenOnRelay(eventId: string): string | undefined {
  return seen.get(eventId);
}

/** Forget everything (account switch, tests). */
export function resetSeenOn(): void {
  seen.clear();
}
