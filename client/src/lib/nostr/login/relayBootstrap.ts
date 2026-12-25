import { store } from "../../../store";
import {
  setRelayList,
  relayListAnswered,
  setDMRelayList,
} from "../../../store/slices/identitySlice";
import { relayManager } from "../relayManager";
import { parseRelayList } from "../nip65";
import { parseDMRelayList } from "../dmRelayList";
import { withoutTurnedOff } from "../relayList";
import { takeOwnList } from "../ownListStore";
import { EVENT_KINDS, type NostrEvent } from "../../../types/nostr";
import { saveUserState } from "../../db/userStateStore";
import { BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../constants";
import { subscribeUserData } from "./userData";
import { startListener } from "./state";

// The two relay-list bootstraps of a login: NIP-65 (kind:10002) and DM
// relays (kind:10050).

/** Closes the subscription below. */
let userDataSub: string | undefined;

/** Take in a relay list (kind:10002) that a relay sent, if `pubkey` signed it.
 *  The newest one known is used, which can be the one kept on this computer. */
export async function takeRelayList(pubkey: string, event: NostrEvent): Promise<void> {
  if (parseRelayList(event).length === 0) return;
  const list = await takeOwnList(event, pubkey);
  const { identity } = store.getState();
  // Skip anything NOT strictly newer than what we already applied — `<=`, not
  // `<`. The NIP-65 indexers + bootstrap relays each echo the SAME kind:10002
  // (identical created_at) at cold start; with `<` every one of those duplicates
  // re-ran reconcile + saveUserState + subscribeUserData, churning connections
  // several times a second. (The slice guard would reject the dispatch, but the
  // side effects below wouldn't know that.) See commit 8fcaf79.
  if (!list || identity.pubkey !== pubkey || list.created_at <= identity.relayListCreatedAt) return;
  const entries = parseRelayList(list);
  store.dispatch(setRelayList({ entries, createdAt: list.created_at }));
  saveUserState("relay_list", entries);
  relayManager.reconcileUserRelays(entries);
  // Re-subscribe for user data on user's own relays
  const userRelayUrls = entries
    .filter((e) => e.mode === "read" || e.mode === "read+write")
    .map((e) => e.url);
  if (userDataSub) relayManager.closeSubscription(userDataSub);
  userDataSub = userRelayUrls.length > 0 ? subscribeUserData(pubkey, userRelayUrls) : undefined;
}

/** performLogin step 6: the relay-list (kind:10002) bootstrap. What the answers
 *  are worth is decided when a list is changed (ownListRelays). */
export function subscribeRelayList(pubkey: string): void {
  let taken: Promise<unknown> | undefined;
  relayManager.subscribe({
    filters: [{ kinds: [EVENT_KINDS.RELAY_LIST], authors: [pubkey], limit: 1 }],
    // The indexers (purplepag.es / user.kindpag.es) specialize in this kind. A
    // filter for it alone is indexer-safe, so they aren't stripped.
    relayUrls: withoutTurnedOff([...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS]),
    onEvent: (event) => {
      taken = Promise.allSettled([taken, takeRelayList(pubkey, event)]);
    },
    onEOSE: async (_subId, relayUrl) => {
      // An answer is not over before the list in it has been taken in.
      await taken;
      if (store.getState().identity.pubkey === pubkey) store.dispatch(relayListAnswered(relayUrl));
    },
  });
}

/** The same for their message relays (kind:10050). */
export async function takeDMRelayList(pubkey: string, event: NostrEvent): Promise<void> {
  const list = await takeOwnList(event, pubkey);
  const { identity } = store.getState();
  if (!list || identity.pubkey !== pubkey || list.created_at <= identity.dmRelayListCreatedAt) return;
  const relays = parseDMRelayList(list);
  if (relays.length === 0) return;
  store.dispatch(setDMRelayList({ relays, createdAt: list.created_at }));
  saveUserState("dm_relay_list", relays);
  // Connect to DM relays so gift wraps can be received
  for (const url of relays) {
    relayManager.connect(url);
  }
}

/** performLogin step 6b: the DM-relay-list (kind:10050) bootstrap. */
export function subscribeDMRelayList(pubkey: string): void {
  // Step 6b: Subscribe for DM relay list (kind:10050) from bootstrap relays
  relayManager.subscribe({
    filters: [{ kinds: [EVENT_KINDS.DM_RELAYS], authors: [pubkey], limit: 1 }],
    relayUrls: withoutTurnedOff(BOOTSTRAP_RELAYS),
    onEvent: (event) => void takeDMRelayList(pubkey, event),
  });
  // A little later, when the relays have had time to answer: see that the
  // platform relay is on the list, and that there is a list at all.
  startListener("dmRelayList", () => {
    const timer = setTimeout(() => {
      import("../dmRelayListEnsure").then(
        (m) => m.keepOwnDMRelayList(pubkey),
        () => {}, // the chunk failed to load: the next login does it
      );
    }, 5_000);
    return () => clearTimeout(timer);
  });
}
