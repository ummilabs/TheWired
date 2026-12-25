// Tells a voice channel that the app relay is back after a long time away.
// Media keys go there and live 45 s, so after a longer gap some may be lost
// (see `ChannelKeyManager.onRelayBack`). `relayManager.onReconnect` says that a
// relay is back, not for how long it was gone, so this follows the status the
// login's relay bridge keeps in the store.
import { store } from "@/store";
import { APP_RELAY_URL } from "@/lib/nostr/dmRelayList";

/** Under a wrap's 45 s, with room for reconnecting, signing in and asking: after
 *  a shorter gap every key is still there to be read. */
export const APP_RELAY_GAP_MS = 30_000;

/** Calls `onBack` each time the app relay is connected again after more than
 *  APP_RELAY_GAP_MS. A relay that is away at the start counts from the start:
 *  what came before it does not concern the room. Returns the unsubscribe. */
export function watchAppRelayGap(onBack: () => void): () => void {
  let goneSince: number | null = null;
  const check = () => {
    if (store.getState().relays.connections[APP_RELAY_URL]?.status !== "connected") {
      goneSince ??= Date.now();
      return;
    }
    if (goneSince !== null && Date.now() - goneSince > APP_RELAY_GAP_MS) onBack();
    goneSince = null;
  };
  check();
  return store.subscribe(check);
}
