import type { NostrEvent } from "../../types/nostr";
import { isSafeRelayUrl } from "../security/ssrfGuard";
import type { RelayListEntry } from "../../types/relay";
import type { RelayMode } from "../../types/relay";
import { relayManager } from "./relayManager";
import { BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "./constants";
import { normalizeRelayUrl } from "./relayUrl";
import { verifyEventSync } from "./verifyEvent";

export { normalizeRelayUrl } from "./relayUrl";

/** Parse a kind:10002 relay list event into relay entries */
export function parseRelayList(event: NostrEvent): RelayListEntry[] {
  if (event.kind !== 10002) return [];

  // By address: other people's lists are read here too, and can be endless.
  const modes = new Map<string, RelayMode>();

  for (const tag of event.tags) {
    if (tag[0] !== "r" || !tag[1]) continue;

    const url = normalizeRelayUrl(tag[1]);
    if (!url) continue;

    let mode: RelayMode = "read+write";
    if (tag[2] === "read") mode = "read";
    else if (tag[2] === "write") mode = "write";

    // One tag for reading and one for writing.
    modes.set(url, (modes.get(url) ?? mode) === mode ? mode : "read+write");
  }

  return [...modes].map(([url, mode]) => ({ url, mode }));
}

/** Fetch relay list for a pubkey from bootstrap relays */
export function fetchRelayList(
  pubkey: string,
  onResult: (entries: RelayListEntry[]) => void,
): string {
  return relayManager.subscribe({
    filters: [{ kinds: [10002], authors: [pubkey], limit: 1 }],
    // Indexers (purplepag.es / user.kindpag.es) specialize in kind:10002 — query them
    // alongside bootstrap so we get the relay list even if bootstrap relays don't have it.
    relayUrls: [...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS],
    priority: "lookup",
    onEvent: (event) => {
      // Someone else's list, and callers dial what it names: only what they have
      // signed, and never an address inside the person's own network.
      if (event.pubkey !== pubkey || !verifyEventSync(event)) return;
      const entries = parseRelayList(event).filter((e) => isSafeRelayUrl(e.url));
      if (entries.length > 0) {
        onResult(entries);
      }
    },
    onEOSE: () => {
      // EOSE from bootstrap - relay list should be loaded by now
    },
  });
}
