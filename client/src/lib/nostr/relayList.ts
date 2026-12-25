import { store } from "@/store";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { getUserState } from "../db/userStateStore";
import { APP_RELAY } from "./constants";
import { relayManager } from "./relayManager";
import { normalizeRelayUrl } from "./relayUrl";

/** IndexedDB user-state key for the locally-disabled relay set (per-account). */
export const DISABLED_KEY = "relay_disabled";

/** The relays among `urls` that the person has not turned off: where a login looks
 *  for their own lists and messages. The app relay always is one of them, because
 *  spaces and messages go through it whatever its switch says. */
export function withoutTurnedOff(urls: readonly string[]): string[] {
  const off = store.getState().relays.disabledRelays;
  return urls.filter((url) => url === APP_RELAY || !off.includes(normalizeRelayUrl(url) ?? url));
}

/** Load the persisted disabled-relay set and apply it to Redux + relayManager.
 *  Called at login, before any user-list connect. A default relay in the set is
 *  hung up: those are dialed before the account is known. Changing the set, and
 *  the relay list: relayListEdit.ts, which is not needed at startup. */
export async function loadAndApplyDisabledRelays(): Promise<string[]> {
  const stored = await getUserState<string[]>(DISABLED_KEY);
  const urls = (stored ?? [])
    .map((u) => normalizeRelayUrl(u))
    .filter((u): u is string => !!u);
  store.dispatch(setDisabledRelays(urls));
  relayManager.setUserDisabledRelays(urls);
  for (const url of urls) if (url !== normalizeRelayUrl(APP_RELAY)) relayManager.disconnect(url);
  return urls;
}
