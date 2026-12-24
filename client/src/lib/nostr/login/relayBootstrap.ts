import { store } from "../../../store";
import {
  setRelayList,
  relayListAnswered,
  setDMRelayList,
} from "../../../store/slices/identitySlice";
import { relayManager } from "../relayManager";
import { parseRelayList } from "../nip65";
import { parseDMRelayList } from "../dmRelayList";
import { takeOwnList } from "../ownListStore";
import { EVENT_KINDS, type NostrEvent } from "../../../types/nostr";
import { saveUserState } from "../../db/userStateStore";
import { BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../constants";
import { subscribeUserData } from "./userData";
import { startListener } from "./state";

// The two relay-list bootstraps of a login: NIP-65 (kind:10002) and DM
// relays (kind:10050).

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
  // Connect the user's relays; the published list supersedes the
  // bootstrap defaults, so bootstrap relays not in it are pruned.
  relayManager.reconcileUserRelays(entries, { pruneBootstrap: true });
  // Re-subscribe for user data on user's own relays
  const userRelayUrls = entries
    .filter((e) => e.mode === "read" || e.mode === "read+write")
    .map((e) => e.url);
  if (userRelayUrls.length > 0) subscribeUserData(pubkey, userRelayUrls);
}

/** performLogin step 6: the relay-list (kind:10002) bootstrap. */
export function subscribeRelayList(pubkey: string): void {
  // Step 6: Subscribe for relay list (kind:10002). The NIP-65 indexers
  // (purplepag.es / user.kindpag.es) specialize in this kind — the
  // 10002-only filter is indexer-safe, so they aren't stripped.
  const relayListQueryUrls = [...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS];
  // Cached list but no fresh event → the bootstrap pruning that step 5
  // deliberately deferred while this query still needed bootstrap.
  const pruneBootstrap = () => {
    // Stale-login guard (#77): account switched mid-query — don't touch state.
    const { identity } = store.getState();
    if (identity.pubkey !== pubkey || identity.relayListCreatedAt > 1 || identity.relayList.length === 0) return;
    relayManager.reconcileUserRelays(identity.relayList, { pruneBootstrap: true });
  };
  const pruneTimer = setTimeout(pruneBootstrap, 10_000);
  let taken: Promise<void> | undefined;
  relayManager.subscribe({
    filters: [{ kinds: [EVENT_KINDS.RELAY_LIST], authors: [pubkey], limit: 1 }],
    relayUrls: relayListQueryUrls,
    onEvent: (event) => {
      taken = takeRelayList(pubkey, event);
    },
    onEOSE: async (_subId, relayUrl) => {
      await taken;
      if (store.getState().identity.pubkey !== pubkey) return;
      store.dispatch(relayListAnswered(relayUrl));
      const { relayList, relayListCreatedAt, relayListAnsweredBy } = store.getState().identity;
      if (relayListCreatedAt !== 0 || relayListAnsweredBy.length < relayListQueryUrls.length) return;
      // Every one of them has answered and none has a list: createdAt:1
      // sentinel ("checked relays, confirmed none" — same pattern as kind:3).
      // Not at the timeout: a relay that is silent may be the one that has it.
      // What to make of that is decided when a list is changed (ownListRelays).
      store.dispatch(setRelayList({ entries: relayList, createdAt: 1 }));
      clearTimeout(pruneTimer);
      pruneBootstrap();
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
    relayUrls: BOOTSTRAP_RELAYS,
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
