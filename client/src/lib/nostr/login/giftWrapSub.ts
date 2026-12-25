import { store } from "../../../store";
import { isWrapDone } from "../../../store/slices/dmSlice";
import { relayManager } from "../relayManager";
import { subscriptionManager } from "../subscriptionManager";
import { processIncomingEvent } from "../eventPipeline";
import { decryptQueue } from "../decryptQueue";
import { afterPage, afterTop, timesOf } from "../feedPosition";
import { isValidEventStructure } from "../validation";
import { normalizeRelayUrl } from "../relayUrl";
import { EVENT_KINDS, type NostrEvent, type NostrFilter } from "../../../types/nostr";
import { getActivePubkey, saveUserState, getUserState } from "../../db/userStateStore";
import { BOOTSTRAP_RELAYS } from "../constants";
import { withoutTurnedOff } from "../relayList";
import { startGiftWrapReconciliation } from "../../../features/dm/dmSync";
import { startListener } from "./state";

// The gift-wrap (kind:1059) inbox subscriptions opened at login.

/** NIP-17 randomizes created_at up to 2 days back: a relay is asked again from
 *  3 days before the time it has been read up to. */
const LOOK_BACK_SEC = 3 * 24 * 60 * 60;

/** The time each relay has been read up to. */
const READ_UP_TO_KEY = "gift_wraps_read_up_to";

/** A page that takes longer was not answered. */
const PAGE_TIMEOUT_MS = 30_000;
/** Where reading ends for a relay that always sends something new. */
const MAX_PAGES = 100;

/** Our DM relays (if known) plus bootstrap for transition coverage. */
const inboxRelays = () => {
  const urls = [...store.getState().identity.dmRelayList, ...withoutTurnedOff(BOOTSTRAP_RELAYS)];
  return [...new Set(urls.map((url) => normalizeRelayUrl(url) ?? url))];
};

/** Open these wraps. The decrypt queue turns away what is too much for it: that
 *  goes there again once the queue is empty. True when none is left. */
async function openAll(wraps: NostrEvent[], url: string, live: () => boolean): Promise<boolean> {
  let left = wraps;
  while (left.length > 0) {
    const before = left.length;
    const genuine = await Promise.all(left.map((wrap) => processIncomingEvent(wrap, url)));
    await decryptQueue.drained();
    if (!live()) return false;
    const { dm } = store.getState();
    left = left.filter(({ id }, i) => genuine[i] !== false && !decryptQueue.opened.has(id) && !isWrapDone(dm, id));
    if (left.length === before) return false;
  }
  return true;
}

/** Open everything a relay has for `filter`. It sends only so much for one REQ,
 *  so it is asked for what is older until it has nothing more, the way the
 *  feeds are paged (feedPosition.ts). */
async function readAll(url: string, filter: NostrFilter, answer: NostrEvent[], live: () => boolean): Promise<boolean> {
  let page: NostrEvent[] | undefined = answer;
  let place = afterTop(undefined, timesOf(filter, answer), Math.floor(Date.now() / 1000));
  for (let n = 0; page && n < MAX_PAGES; n++) {
    if (!(await openAll(page.filter(isValidEventStructure), url, live))) return false;
    if (place.done || filter.limit) return true;
    const older: NostrFilter = { ...filter, until: place.next };
    page = undefined;
    await subscriptionManager.subscribeOnce({
      filters: [older],
      relayUrls: [url],
      timeoutMs: PAGE_TIMEOUT_MS,
      priority: "alert",
      onAnswer: (_url, wraps) => {
        page = wraps;
        place = afterPage(place, timesOf(older, wraps));
      },
    });
  }
  return false;
}

/** performLogin step 7g: the gift-wrap (kind:1059) subscriptions and inbox reconciliation. */
export async function subscribeGiftWraps(pubkey: string): Promise<void> {
  // Step 7g: Subscribe for gift-wrapped DMs (kind:1059) addressed to us, on
  // each relay from the time it has been read up to. An earlier version saved
  // one time for all of them. It stays as it is, for whoever goes back to that.
  const relays = inboxRelays();
  const saved = await getUserState<Record<string, number>>(READ_UP_TO_KEY);
  const one = saved ? undefined : await getUserState<number>("last_gift_wrap_ts");
  const readUpTo = typeof one === "number" ? Object.fromEntries(relays.map((url) => [url, one])) : { ...saved };
  const startedAt = Math.floor(Date.now() / 1000);
  const live = () => getActivePubkey() === pubkey;

  for (const url of relays) {
    const filter: NostrFilter = { kinds: [EVENT_KINDS.GIFT_WRAP], "#p": [pubkey] };
    if (readUpTo[url]) filter.since = readUpTo[url] - LOOK_BACK_SEC;
    else filter.limit = 200; // Never read: a reasonable initial batch is enough

    let read = false;
    relayManager.subscribe({
      filters: [filter],
      relayUrls: [url],
      priority: "alert",
      onEvent: (event, relayUrl) => void processIncomingEvent(event, relayUrl),
      // The time moves only for a relay that has sent all it had, and once we
      // have opened it. One that is slow or away is asked for the same again.
      onEOSE: async (subId, _url, answer) => {
        if (read || !answer || !relayManager.isReqOpen(url, subId)) return;
        if (!(await readAll(url, filter, answer, live)) || !live()) return;
        read = true;
        readUpTo[url] = startedAt;
        saveUserState(READ_UP_TO_KEY, readUpTo).catch(() => {});
      },
    });
  }
  // NIP-77: reconcile the inbox by event id on relays that speak it
  // (docs/DM_WIRE_CONTRACT.md §7.5); the since-window subs above are the fallback.
  startListener("giftWraps", () => startGiftWrapReconciliation(pubkey, inboxRelays));
}
