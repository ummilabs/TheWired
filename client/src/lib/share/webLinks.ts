import * as nip19 from "nostr-tools/nip19";
import {
  PUBLIC_RELAY_HINT,
  PUBLIC_WEB_ORIGIN,
  isPublicWssRelay,
  normalizeRelayUrl,
  publicRelayHint,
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
 *
 * Only what the share page shows gets a web link; anything else would always
 * open its "nothing to see here" page, so it is shared as its `nostr:` ref.
 */

/**
 * The kinds the public share pages render. Source of truth: `RENDERABLE_KINDS`
 * in services/backend/src/services/publicEvents.ts; a test keeps the two lists
 * equal. Profiles, notes, reposts, pictures, videos, articles and music.
 */
export const WEB_PAGE_KINDS: ReadonlySet<number> = new Set([
  0, 1, 6, 16, 20, 21, 22, 30023, 31683, 33123, 30119, 34235, 34236,
]);

/**
 * Does a web link to this event show it? The share pages refuse anything with
 * an `h` or `visibility` tag: posted in a space, unlisted or private.
 */
export function hasWebPage({ kind, tags }: { kind: number; tags?: string[][] }): boolean {
  return WEB_PAGE_KINDS.has(kind) && !tags?.some(([name]) => name === "h" || name === "visibility");
}

/** At most this many public relay hints in a shared link. */
const MAX_HINTS = 2;

/**
 * Relay hints for a shared link: the first of `seen` (the relays the event was
 * seen on, best first) that anyone can dial, then the platform relay. Never a
 * `ws://` dev host, a private address, or a relay URL with a path or query.
 */
export function shareRelayHints(
  seen: Iterable<string | null | undefined>,
  appRelay: string = PUBLIC_RELAY_HINT,
): string[] {
  const hints: string[] = [];
  for (const raw of seen) {
    const url = raw ? publicRelayHint(raw) : null;
    if (url) {
      hints.push(url);
      break;
    }
  }
  const app = normalizeRelayUrl(appRelay);
  if (app && !hints.includes(app)) hints.push(app);
  return hints.slice(0, MAX_HINTS);
}

/**
 * Hints for a `nostr:` ref: `pinned` as given first (the relays the sharer
 * reads the event from, such as a space's host relay, even one only members
 * can reach), then the public hints.
 */
function refHints(seen: RelayCandidates, pinned: readonly string[]): string[] {
  const hints: string[] = [];
  for (const raw of pinned) {
    const url = normalizeRelayUrl(raw);
    if (url && !hints.includes(url)) hints.push(url);
  }
  for (const url of shareRelayHints(seen)) {
    if (!hints.includes(url)) hints.push(url);
  }
  return hints;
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
    try {
      return nip19.naddrEncode({ kind: event.kind, pubkey: event.pubkey, identifier, relays });
    } catch {
      // An naddr holds 255 bytes of identifier. With a longer one the event
      // goes by its id.
    }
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

/**
 * The `nostr:` form of the same entity: what "Copy note ID" copies. `pinned`
 * relays go in as given, ahead of the public hints.
 */
export function eventNostrRef(event: ShareableEvent, seen: RelayCandidates, pinned: readonly string[] = []): string {
  return `nostr:${eventEntity(event, refHints(seen, pinned))}`;
}

/** What "Copy link" copies: the web link when the share page shows this event, the `nostr:` ref otherwise. */
export function eventShareLink(event: ShareableEvent, seen: RelayCandidates, pinned: readonly string[] = []): string {
  return hasWebPage(event) ? eventWebLink(event, seen) : eventNostrRef(event, seen, pinned);
}

/** The web link to an addressable coordinate. */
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

/** "Copy link" for a coordinate (e.g. a music annotation): web link or `nostr:` ref, as for an event. */
export function addressShareLink(addr: AddressCoordinate, seen: RelayCandidates = []): string {
  return hasWebPage(addr) ? addressWebLink(addr, seen) : addressNostrRef(addr, seen);
}
