import { store } from "@/store";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { getUserState } from "../db/userStateStore";
import { relayManager } from "./relayManager";
import { normalizeRelayUrl } from "./relayUrl";

/** IndexedDB user-state key for the locally-disabled relay set (per-account). */
export const DISABLED_KEY = "relay_disabled";

/** Load the persisted disabled-relay set and apply it to Redux + relayManager.
 *  Called at login (before any user-list connect) so disabled relays are never
 *  dialed during startup. Changing it, and the relay list: relayListEdit.ts,
 *  which is not needed at startup. */
export async function loadAndApplyDisabledRelays(): Promise<string[]> {
  const stored = await getUserState<string[]>(DISABLED_KEY);
  const urls = (stored ?? [])
    .map((u) => normalizeRelayUrl(u))
    .filter((u): u is string => !!u);
  store.dispatch(setDisabledRelays(urls));
  relayManager.setUserDisabledRelays(urls);
  return urls;
}
