import { store } from "../../../store";
import {
  setProfile,
  markProfileChecked,
  setRelayList,
  setDMRelayList,
  setFollowList,
  setMuteList,
  setPinnedNotes,
} from "../../../store/slices/identitySlice";
import type { MuteEntry } from "../../../store/slices/identitySlice";
import type { RelayListEntry } from "../../../types/relay";
import { relayManager } from "../relayManager";
import { loadAndApplyDisabledRelays } from "../relayList";
import { adoptFollowList } from "../follow";
import { EVENT_KINDS, type NostrEvent } from "../../../types/nostr";
import { getActivePubkey, getUserState } from "../../db/userStateStore";
import { keptOwnList, takeOwnList } from "../ownListStore";
import { adoptMuteList } from "../../../features/mutes/adoptMuteList";
import { adoptPinList } from "../../../features/profile/adoptPinList";
import { profileCache } from "../profileCache";
import { parseProfile } from "../../../features/profile/profileParser";
import { createLogger } from "../../debug/logger";
import { loginState } from "./state";

// The logged-in user's own data: profile, follows, mutes and pins from
// relays, and the cached copies hydrated at login.

const idLog = createLogger("identity");

/** Show a version of the person's own profile (kind:0). Only one with their
 *  signature gets here (ownListStore): the next save is made on what is shown. */
function showOwnProfile(pubkey: string, newest: NostrEvent | null, isKept: boolean): void {
  // The account may have been left meanwhile.
  if (!newest || store.getState().identity.pubkey !== pubkey) return;
  const profile = parseProfile(newest);
  if (!profile) {
    idLog.warn(`own kind:0 had invalid JSON content — profile not updated`);
    return;
  }
  const latency = loginState.loginStartedAt ? `${(performance.now() - loginState.loginStartedAt).toFixed(0)}ms after login` : "";
  idLog.info(
    `own kind:0 ${isKept ? "kept here" : "received"} → "${profile.display_name || profile.name || "unnamed"}" ${latency} — dispatching to identity slice`,
  );
  store.dispatch(setProfile({ profile, createdAt: newest.created_at, isKept }));
  profileCache.handleProfileEvent(newest);
}

/** performLogin: the copy kept on this computer, before a relay has answered. */
export async function showKeptProfile(pubkey: string): Promise<void> {
  showOwnProfile(pubkey, await keptOwnList(pubkey, EVENT_KINDS.METADATA), true);
}

/** Take in a copy that a relay has sent, or that was just saved, and show the
 *  newest one. */
export async function takeOwnProfile(pubkey: string, event: NostrEvent): Promise<void> {
  if (event.kind === EVENT_KINDS.METADATA) showOwnProfile(pubkey, await takeOwnList(event, pubkey), false);
}

/** A relay has sent all it has of the profile. */
export async function ownProfileAnswered(pubkey: string): Promise<void> {
  // The store works in order: by then the copies that it sent are shown.
  await keptOwnList(pubkey, EVENT_KINDS.METADATA);
  if (store.getState().identity.pubkey === pubkey) store.dispatch(markProfileChecked());
}

/** Show the newest copy of the person's follow, mute or pin list. Finding it
 *  takes a look at the disk. The account may have been left by then, and the list
 *  is neither for the next one's screen nor for what is kept for that one. */
async function showOwnList(pubkey: string, newest: Promise<NostrEvent | null>): Promise<void> {
  const list = await newest;
  if (!list || store.getState().identity.pubkey !== pubkey || getActivePubkey() !== pubkey) return;
  if (list.kind === EVENT_KINDS.FOLLOW_LIST) adoptFollowList(list);
  else if (list.kind === EVENT_KINDS.MUTE_LIST) adoptMuteList(list);
  else adoptPinList(list);
}

/** Subscribe for user metadata (profile, follows, mutes) on given relays */
export function subscribeUserData(
  pubkey: string,
  relayUrls?: string[],
): string {
  return relayManager.subscribe({
    filters: [
      { kinds: [EVENT_KINDS.METADATA], authors: [pubkey], limit: 1 },
      { kinds: [EVENT_KINDS.FOLLOW_LIST], authors: [pubkey], limit: 1 },
      { kinds: [EVENT_KINDS.MUTE_LIST], authors: [pubkey], limit: 1 },
      { kinds: [EVENT_KINDS.PINNED_NOTES], authors: [pubkey], limit: 1 },
    ],
    relayUrls,
    onEvent: (event) => {
      // Guard: only process events from the logged-in user
      if (event.pubkey !== pubkey) return;

      switch (event.kind) {
        case EVENT_KINDS.METADATA:
          void takeOwnProfile(pubkey, event);
          break;
        case EVENT_KINDS.FOLLOW_LIST:
        case EVENT_KINDS.MUTE_LIST:
        case EVENT_KINDS.PINNED_NOTES:
          void showOwnList(pubkey, takeOwnList(event, pubkey));
          break;
      }
    },
    onEOSE: () => {
      void ownProfileAnswered(pubkey);
      // If no kind:3 was found on relays (new user or contact list not on these
      // relays), mark the follow list as loaded so follow actions aren't blocked.
      // createdAt: 1 is a sentinel meaning "a relay has answered": what is kept
      // from an earlier session stays on screen, and any real kind:3 event will
      // have a much larger timestamp and override it.
      const { followListCreatedAt, savedFollows } = store.getState().identity;
      if (followListCreatedAt === 0) {
        store.dispatch(setFollowList({ follows: savedFollows, createdAt: 1 }));
      }
    },
  });
}

/** performLogin step 5: the account's cached lists, from IndexedDB, for instant UI. */
export async function hydrateCachedUserLists(pubkey: string): Promise<void> {
  // Step 5: Load cached user data from IndexedDB for instant UI
  // Disabled relays first, so the cached-list connect below never dials them.
  await loadAndApplyDisabledRelays();
  const cachedRelayList = await getUserState<RelayListEntry[]>("relay_list");
  if (cachedRelayList) {
    // createdAt: 0 so relay data always wins
    store.dispatch(setRelayList({ entries: cachedRelayList, createdAt: 0 }));
    relayManager.reconcileUserRelays(cachedRelayList);
  }

  // Step 5b: Load cached DM relay list from IndexedDB
  const cachedDMRelays = await getUserState<string[]>("dm_relay_list");
  if (cachedDMRelays?.length) {
    store.dispatch(setDMRelayList({ relays: cachedDMRelays, createdAt: 0 }));
    // Pre-connect cached DM relays so gift wrap subscription can reach them
    for (const url of cachedDMRelays) {
      relayManager.connect(url);
    }
  }

  // Step 5c: Load cached follow list from IndexedDB, for what is on screen: a
  // follow action builds on the newest copy it can read (followListWrite).
  const cachedFollowList = await getUserState<string[]>("follow_list");
  if (cachedFollowList?.length) {
    store.dispatch(setFollowList({ follows: cachedFollowList, createdAt: 0 }));
  }

  // Step 5d: Load cached pinned notes from IndexedDB
  const cachedPinnedNotes = await getUserState<string[]>("pinned_notes");
  if (cachedPinnedNotes?.length) {
    store.dispatch(setPinnedNotes({ noteIds: cachedPinnedNotes, createdAt: 0 }));
  }

  // Step 5e: Load cached mute list from IndexedDB, so mutes hold before the
  // first relay answers. createdAt: 0 so the relay copy always wins.
  const cachedMuteList = await getUserState<MuteEntry[]>("mute_list");
  if (cachedMuteList?.length) {
    store.dispatch(setMuteList({ mutes: cachedMuteList, createdAt: 0 }));
  }

  // Step 5f: the newest signed copies of these, before the first relay answers.
  // That relay may be behind, and its older list must not take their place.
  for (const kind of [EVENT_KINDS.FOLLOW_LIST, EVENT_KINDS.PINNED_NOTES, EVENT_KINDS.MUTE_LIST]) {
    await showOwnList(pubkey, keptOwnList(pubkey, kind));
  }
}
