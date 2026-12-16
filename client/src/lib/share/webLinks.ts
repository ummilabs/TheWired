import { nip19 } from "nostr-tools";
import {
  PUBLIC_RELAY_HINT,
  PUBLIC_WEB_ORIGIN,
  isPublicWssRelay,
  normalizeRelayUrl,
  publicWebUrl,
} from "@/lib/publicLinks";
import type { NostrEvent } from "@/types/nostr";

export { isPublicWssRelay };

/**
 * Links to posts that people copy out of the app. They open on any device:
 * `https://<public origin>/nevent1…` (or `/naddr1…` for an addressable event)
 * is served by the backend's share page, claimed by soot's universal links,
 * and read by other nostr web clients. The NIP-19 entity carries the author,
 * the kind and relay hints so whoever opens it knows where to look.
 */

/** At most this many relay hints in a shared link. */
const MAX_HINTS = 2;

/**
 * Relay hints for a shared link: the first of `seen` (the relays the event was
 * seen on, best first) that anyone can dial, then the platform relay. Never a
 * `ws://` dev host or a private address.
 */
export function shareRelayHints(
  seen: Iterable<string | null | undefined>,
  appRelay: string = PUBLIC_RELAY_HINT,
): string[] {
  const hints: string[] = [];
  for (const raw of seen) {
    if (!raw || !isPublicWssRelay(raw)) continue;
    const url = normalizeRelayUrl(raw);
    if (url) {
      hints.push(url);
      break;
    }
  }
  const app = normalizeRelayUrl(appRelay);
  if (app && !hints.includes(app)) hints.push(app);
  return hints.slice(0, MAX_HINTS);
}

type ShareableEvent = Pick<NostrEvent, "id" | "pubkey" | "kind" | "tags">;

function isAddressable(kind: number): boolean {
  return kind >= 30000 && kind < 40000;
}

export interface AddressCoordinate {
  kind: number;
  pubkey: string;
  identifier: string;
}

/** The NIP-19 entity for an event: `naddr` for an addressable kind, `nevent` otherwise. */
function eventEntity(event: ShareableEvent, relays: string[]): string {
  if (isAddressable(event.kind)) {
    const identifier = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
    return nip19.naddrEncode({ kind: event.kind, pubkey: event.pubkey, identifier, relays });
  }
  return nip19.neventEncode({ id: event.id, author: event.pubkey, kind: event.kind, relays });
}

type RelayCandidates = Iterable<string | null | undefined>;

/**
 * The web link to an event. `seen` are the relays it was seen on, best first;
 * `shareRelayHints` picks the hints from them.
 */
export function eventWebLink(event: ShareableEvent, seen: RelayCandidates, origin: string = PUBLIC_WEB_ORIGIN): string {
  return publicWebUrl(`/${eventEntity(event, shareRelayHints(seen))}`, origin);
}

/** The `nostr:` form of the same entity: what "Copy note ID" copies. */
export function eventNostrRef(event: ShareableEvent, seen: RelayCandidates): string {
  return `nostr:${eventEntity(event, shareRelayHints(seen))}`;
}

/** The web link to an addressable coordinate (e.g. a music annotation). */
export function addressWebLink(
  addr: AddressCoordinate,
  seen: RelayCandidates = [],
  origin: string = PUBLIC_WEB_ORIGIN,
): string {
  return publicWebUrl(`/${nip19.naddrEncode({ ...addr, relays: shareRelayHints(seen) })}`, origin);
}

/** The `nostr:` form of an addressable coordinate. */
export function addressNostrRef(addr: AddressCoordinate, seen: RelayCandidates = []): string {
  return `nostr:${nip19.naddrEncode({ ...addr, relays: shareRelayHints(seen) })}`;
}
