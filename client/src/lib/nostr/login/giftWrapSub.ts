import { store } from "../../../store";
import { relayManager } from "../relayManager";
import { processIncomingEvent } from "../eventPipeline";
import { decryptQueue } from "../decryptQueue";
import { isValidEventStructure } from "../validation";
import { normalizeRelayUrl } from "../relayUrl";
import { EVENT_KINDS, type NostrFilter } from "../../../types/nostr";
import { getActivePubkey, saveUserState, getUserState } from "../../db/userStateStore";
import { BOOTSTRAP_RELAYS } from "../constants";
import { startGiftWrapReconciliation } from "../../../features/dm/dmSync";
import { startListener } from "./state";

// The gift-wrap (kind:1059) inbox subscriptions opened at login.

/** NIP-17 randomizes created_at up to 2 days back: a relay is asked again from
 *  3 days before the time it has been read up to. */
const LOOK_BACK_SEC = 3 * 24 * 60 * 60;

/** The time each relay has been read up to. */
const READ_UP_TO_KEY = "gift_wraps_read_up_to";

/** Our DM relays (if known) plus bootstrap for transition coverage. */
const inboxRelays = () => [
  ...new Set([...store.getState().identity.dmRelayList, ...BOOTSTRAP_RELAYS].map((url) => normalizeRelayUrl(url) ?? url)),
];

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

  for (const url of relays) {
    const filter: NostrFilter = { kinds: [EVENT_KINDS.GIFT_WRAP], "#p": [pubkey] };
    if (readUpTo[url]) filter.since = readUpTo[url] - LOOK_BACK_SEC;
    else filter.limit = 200; // Never read: fetch a reasonable initial batch

    /** What it sent, until it counts as read. */
    let sent: Set<string> | null = new Set();
    relayManager.subscribe({
      filters: [filter],
      relayUrls: [url],
      priority: "alert",
      onEvent: (event, relayUrl) => {
        if (isValidEventStructure(event)) sent?.add(event.id);
        void processIncomingEvent(event, relayUrl);
      },
      // The time moves only for a relay that has sent all it had, and once we
      // have opened it. One that is slow or away is asked for the same again.
      onEOSE: async (subId) => {
        if (!sent || !relayManager.isReqOpen(url, subId)) return;
        const live = () => getActivePubkey() === pubkey;
        if (!(await decryptQueue.allOpened(sent, live)) || !live()) return;
        sent = null;
        readUpTo[url] = startedAt;
        saveUserState(READ_UP_TO_KEY, readUpTo).catch(() => {});
      },
    });
  }
  // NIP-77: reconcile the inbox by event id on relays that speak it
  // (docs/DM_WIRE_CONTRACT.md §7.5); the since-window subs above are the fallback.
  startListener("giftWraps", () => startGiftWrapReconciliation(pubkey, inboxRelays));
}
