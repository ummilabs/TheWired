import { LRUCache } from "lru-cache";
import { publicRelayHint } from "@/lib/publicLinks";
import type { NostrEvent } from "@/types/nostr";

/**
 * The first public relay each shareable post arrived from, so a copied link
 * can name it as a relay hint (`lib/share/webLinks.ts`). Bounded; posts that
 * age out, or were loaded from the local cache, just get the platform relay.
 *
 * Only kinds people share as posts are kept, and only relays that could go
 * into a link (`publicRelayHint`): a `ws://` dev relay, a private address or a
 * relay URL with a path never does, so it doesn't use up the entry either and
 * a later delivery from a public relay still counts.
 */

const SHAREABLE_KINDS = new Set([1, 6, 16, 20, 21, 22, 1068, 1111, 30023, 34235, 34236]);

const seen = new LRUCache<string, string>({ max: 5000 });

/** The hint form of each relay URL events arrive from (null: not one). A
 *  handful of entries: it is keyed by the relays the app is connected to. */
const hintFor = new Map<string, string | null>();
const MAX_RELAYS = 500;

function relayHint(relayUrl: string): string | null {
  let hint = hintFor.get(relayUrl);
  if (hint === undefined) {
    hint = publicRelayHint(relayUrl);
    if (hintFor.size >= MAX_RELAYS) hintFor.clear();
    hintFor.set(relayUrl, hint);
  }
  return hint;
}

/** Record where `event` was seen. The first public relay wins; later ones don't replace it. */
export function noteSeenOn(event: Pick<NostrEvent, "id" | "kind">, relayUrl: string): void {
  if (!SHAREABLE_KINDS.has(event.kind) || seen.has(event.id)) return;
  const hint = relayHint(relayUrl);
  if (hint) seen.set(event.id, hint);
}

/** The relay `eventId` was first seen on, if it was recorded. */
export function seenOnRelay(eventId: string): string | undefined {
  return seen.get(eventId);
}

/** Forget everything (account switch, tests). */
export function resetSeenOn(): void {
  seen.clear();
  hintFor.clear();
}
