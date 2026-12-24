// NIP-77 inbox reconciliation (docs/DM_WIRE_CONTRACT.md §7.5).
//
// The gift-wrap inbox can't be paged by time: seal/wrap timestamps are
// randomized up to two days back. On relays that speak negentropy we
// reconcile `{kinds:[1059], "#p":[me]}` by event id instead, then REQ only the
// wraps we don't have. Relays that answer NOTICE/NEG-ERR are skipped; the
// since-window subscription in loginFlow remains the fallback for them.

import { store } from "@/store";
import { APP_RELAY_URL } from "@/lib/nostr/dmRelayList";
import { decryptQueue } from "@/lib/nostr/decryptQueue";
import { sendWhatIsDue } from "@/lib/nostr/friendRequest";
import { relayManager } from "@/lib/nostr/relayManager";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { EVENT_KINDS } from "@/types/nostr";

const CHUNK = 100;
const RECONCILE_INTERVAL_MS = 15 * 60 * 1000;
export const RECONCILE_INITIAL_DELAY_MS = 8_000;
/** A wrap that was asked for and does not come is given up after this many
 *  looks at an idle queue (half a minute). */
const MAX_LOOKS = 100;

/** What we hold: wraps whose relay timestamp we know (rows since wire v1). */
function localWrapItems(): Array<{ id: string; created_at: number }> {
  const dm = store.getState().dm;
  const items: Array<{ id: string; created_at: number }> = [];
  for (const msgs of Object.values(dm.messages)) {
    for (const m of msgs) {
      if (m.wrapCreatedAt !== undefined) items.push({ id: m.wrapId, created_at: m.wrapCreatedAt });
    }
  }
  return items;
}

/** Read what a relay holds for us and we have not seen. True when all of it has
 *  been opened. A part at a time: the decrypt queue drops what is too much. */
async function readInbox(myPubkey: string, url: string, live: () => boolean): Promise<boolean> {
  const filter = { kinds: [EVENT_KINDS.GIFT_WRAP], "#p": [myPubkey] };
  const result = await relayManager.negentropySync(url, filter, localWrapItems());
  if (!result) return false;
  // What is on its way already is not asked for again.
  await decryptQueue.drained();
  const { processedWrapIdSet } = store.getState().dm;
  const isMissing = (id: string) => !decryptQueue.opened.has(id);
  const need = result.need.filter((id) => !processedWrapIdSet[id] && isMissing(id));
  for (let i = 0; i < need.length && live(); i += CHUNK) {
    const ids = need.slice(i, i + CHUNK);
    const subId = subscriptionManager.subscribe({ filters: [{ ids }], relayUrls: [url], priority: "alert" });
    for (let look = 0; look < MAX_LOOKS && live() && ids.some(isMissing); look++) await decryptQueue.drained();
    subscriptionManager.close(subId);
  }
  return !need.some(isMissing);
}

/** Start periodic reconciliation; returns a stop function. */
export function startGiftWrapReconciliation(myPubkey: string, relayUrls: () => string[]): () => void {
  let timer: ReturnType<typeof setTimeout>;
  let delay = RECONCILE_INITIAL_DELAY_MS;
  let turn = 0;

  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(run, delay);
    // Sooner again while the app relay has not answered.
    delay = Math.min(delay * 2, RECONCILE_INTERVAL_MS);
  };
  const run = async () => {
    const mine = ++turn;
    // Not after an account switch, nor when a newer round has begun.
    const live = () => mine === turn && store.getState().identity.pubkey === myPubkey;
    // The app relay first: every wrap of ours is there.
    for (const url of new Set([APP_RELAY_URL, ...relayUrls()])) {
      const all = await readInbox(myPubkey, url, live).catch(() => false);
      if (!live()) return;
      if (all && url === APP_RELAY_URL) {
        delay = RECONCILE_INTERVAL_MS;
        decryptQueue.caughtUp = true;
        void sendWhatIsDue();
      }
    }
    later();
  };

  later();
  // The app relay is back: what it stored in the meantime comes in now.
  const stopListening = relayManager.onReconnect((url) => {
    if (url !== APP_RELAY_URL) return;
    turn++;
    decryptQueue.caughtUp = false;
    delay = RECONCILE_INITIAL_DELAY_MS;
    later();
  });
  return () => {
    turn++;
    clearTimeout(timer);
    stopListening();
  };
}
