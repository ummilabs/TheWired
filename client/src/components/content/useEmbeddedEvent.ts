import { useEffect, useMemo, useState } from "react";
import { useAppSelector } from "../../store/hooks";
import { eventsSelectors, selectEventByAddress } from "../../store/slices/eventsSlice";
import { subscriptionManager } from "../../lib/nostr/subscriptionManager";
import { PROFILE_RELAYS } from "../../lib/nostr/constants";
import { isSafeRelayUrl } from "../../lib/security/ssrfGuard";
import type { NostrEvent, NostrFilter } from "../../types/nostr";

/**
 * A parsed reference to a single event, as produced by `parseContent`
 * (`event-ref` / `addr-ref` segments) or a NIP-18 `q` tag.
 */
export interface EventRef {
  /** event-ref: a 64-char hex event id (from nevent / note) */
  id?: string;
  /** addr-ref: addressable-coordinate kind (from naddr) */
  kind?: number;
  /** addr-ref: addressable-coordinate author */
  pubkey?: string;
  /** addr-ref: addressable-coordinate `d` identifier */
  identifier?: string;
  /** Relay hints from the encoding — UNTRUSTED, sanitized before dialing. */
  relays?: string[];
  /** Author hint from an nevent — UNTRUSTED, advisory only. */
  author?: string;
}

interface Resolved {
  filter: NostrFilter;
  relays: string[];
  /** the (lowercased) event id — event-ref only */
  id?: string;
  /** the `kind:pubkey:d` store address, author included — addr-ref only */
  address?: string;
}

/** Hints dialed at most. An embed loads by itself for everybody who sees the
 *  post, so its author must not get to pick a hundred hosts for them. */
const MAX_HINTS = 3;

/** Merge sanitized untrusted relay hints with the default profile relays. */
export function withHints(relays?: string[]): string[] {
  if (!relays || relays.length === 0) return PROFILE_RELAYS;
  // Relay hints ride along inside attacker-authored events; drop anything that
  // points at a private/loopback address (SSRF) before we dial it.
  const safe = relays.filter((u) => {
    try {
      return isSafeRelayUrl(u);
    } catch {
      return false;
    }
  }).slice(0, MAX_HINTS);
  return safe.length ? [...PROFILE_RELAYS, ...safe] : PROFILE_RELAYS;
}

/**
 * Turn a parsed event-ref / addr-ref into a subscription filter + a store
 * matcher. For addressable coordinates we pin `authors` (security: otherwise
 * anyone could publish the same `d` tag and we'd accept the forgery — see the
 * nostr-security skill).
 */
export function resolveEmbedRef(ref: EventRef): Resolved | null {
  if (ref.id && /^[0-9a-f]{64}$/i.test(ref.id)) {
    const id = ref.id.toLowerCase();
    return {
      filter: { ids: [id], limit: 1 },
      relays: withHints(ref.relays),
      id,
    };
  }
  if (
    typeof ref.kind === "number" &&
    ref.pubkey &&
    typeof ref.identifier === "string"
  ) {
    const { kind, pubkey, identifier } = ref;
    return {
      filter: { kinds: [kind], authors: [pubkey], "#d": [identifier], limit: 1 },
      relays: withHints(ref.relays),
      address: `${kind}:${pubkey}:${identifier}`,
    };
  }
  return null;
}

export interface UseEmbeddedEventResult {
  event: NostrEvent | null;
  loading: boolean;
  notFound: boolean;
}

/**
 * Resolve a single referenced event for an inline embed. Reads the Redux store
 * first (the event is often already cached from a feed) and otherwise subscribes
 * to fetch it. Mirrors `useArticle`, generalized to any kind.
 */
export function useEmbeddedEvent(ref: EventRef): UseEmbeddedEventResult {
  const resolved = useMemo(
    () => resolveEmbedRef(ref),
    // Identity is fully determined by these fields; relay/author only affect
    // which relays we dial. Depend on primitives so a fresh `ref` object each
    // render doesn't rebuild the subscription.
    [ref.id, ref.kind, ref.pubkey, ref.identifier, ref.relays?.join(","), ref.author],
  );

  const [eose, setEose] = useState(false);

  // An address resolves to its newest version.
  const event = useAppSelector((s): NostrEvent | null => {
    if (resolved?.id) return eventsSelectors.selectById(s.events, resolved.id) ?? null;
    if (resolved?.address) return selectEventByAddress(s.events, resolved.address) ?? null;
    return null;
  });

  useEffect(() => {
    if (!resolved || event) {
      setEose(!!event);
      return;
    }
    setEose(false);
    const subId = subscriptionManager.subscribe({
      filters: [resolved.filter],
      relayUrls: resolved.relays,
      priority: "lookup",
      onEOSE: () => setEose(true),
    });
    return () => subscriptionManager.close(subId);
  }, [resolved, event]);

  return {
    event,
    loading: !!resolved && !event && !eose,
    notFound: !resolved || (!event && eose),
  };
}
