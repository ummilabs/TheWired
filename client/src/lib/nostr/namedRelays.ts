import { relayManager } from "./relayManager";
import { MAX_NAMED_RELAYS } from "./constants";
import { normalizeRelayUrl } from "./relayUrl";

/**
 * The relays to use of a list that somebody else wrote: an author's write
 * relays, a poll's, a message inbox. Six at most: the connected ones first, the
 * ones that were dead this session, and then those to `avoid`, only if there is
 * room. Keep the whole list and pick again for the next visit or message, so
 * that a relay which turned out dead gives its place to another one.
 */
export function pickNamedRelays(urls: string[], avoid?: (url: string) => boolean): string[] {
  const rank = new Map<string, number>();
  for (const raw of urls) {
    const url = normalizeRelayUrl(raw) ?? raw;
    rank.set(url, avoid?.(url) ? 3 : relayManager.isSessionDropped(url) ? 2 : relayManager.isConnected(url) ? 0 : 1);
  }
  return [...rank.keys()].sort((a, b) => rank.get(a)! - rank.get(b)!).slice(0, MAX_NAMED_RELAYS);
}
