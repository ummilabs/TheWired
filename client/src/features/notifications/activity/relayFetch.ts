import { relayManager } from "@/lib/nostr/relayManager";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import type { NostrEvent, NostrFilter } from "@/types/nostr";

/**
 * One page from the given relays, asked directly (the pipeline would drop
 * events this session already met): what came, and whether every relay that
 * got the request answered within `waitMs`.
 */
export function fetchPage(
  filter: NostrFilter,
  urls: string[],
  waitMs: number,
  onSub: (id: string | null) => void,
): Promise<{ events: NostrEvent[]; complete: boolean }> {
  return new Promise((resolve) => {
    const events = new Map<string, NostrEvent>();
    const pending = new Set(urls.map((u) => normalizeRelayUrl(u) ?? u));
    let subId: string | null = null;
    let finished = false;
    const done = (complete: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (subId) relayManager.closeSubscription(subId);
      onSub(null);
      resolve({ events: [...events.values()], complete });
    };
    const timer = setTimeout(() => done(false), waitMs);
    subId = relayManager.subscribe({
      filters: [filter],
      relayUrls: urls,
      onEvent: (event) => {
        const e = event as NostrEvent;
        events.set(e.id, e);
      },
      onEOSE: (_id, relayUrl) => {
        pending.delete(normalizeRelayUrl(relayUrl) ?? relayUrl);
        if (pending.size === 0) done(true);
      },
    });
    onSub(subId);
  });
}

/**
 * Page back through what the relays hold (`until` moves below each page's
 * oldest event), handing each page to `onPage`. True once every page asked
 * was answered by every relay: either a page came back empty (a relay may
 * cap a page below `filter.limit`, so a short page is not the end) or
 * `pages` ran out (the newest `pages × limit` are what a memory keeps
 * anyway). False when a page went unanswered; null when stopped.
 */
export async function fetchPages(
  filter: NostrFilter,
  urls: string[],
  opts: {
    pages: number;
    waitMs: number;
    onSub: (id: string | null) => void;
    onPage: (events: NostrEvent[]) => void;
    stopped: () => boolean;
  },
): Promise<boolean | null> {
  let until = filter.until;
  for (let page = 0; page < opts.pages; page++) {
    const { events, complete } = await fetchPage(
      until === undefined ? filter : { ...filter, until },
      urls,
      opts.waitMs,
      opts.onSub,
    );
    if (opts.stopped()) return null;
    if (events.length) opts.onPage(events);
    if (!complete) return false;
    if (events.length === 0) return true;
    until = Math.min(...events.map((e) => e.created_at)) - 1;
  }
  return true;
}
