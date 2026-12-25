import type { NostrEvent, NostrFilter } from "../../types/nostr";
import type { RelayMode, RelayStatus } from "../../types/relay";
import type { SubClass } from "./subClass";

/** Callback for relay events. `live`: published since the relay answered the REQ. */
export type RelayEventCallback = (event: NostrEvent, relayUrl: string, live?: boolean) => void;

/** Callback for relay EOSE. `answer` is everything the relay sent for the REQ,
 *  posts we know from elsewhere included. Absent when the EOSE is made up (the
 *  relay was dropped) and says nothing about what the relay holds. */
export type RelayEOSECallback = (subId: string, relayUrl: string, answer?: NostrEvent[]) => void;

/** Callback for relay OK (publish acknowledgement) */
export type RelayOKCallback = (
  eventId: string,
  success: boolean,
  message: string,
  relayUrl: string,
) => void;

/** Callback for status changes */
export type RelayStatusCallback = (
  url: string,
  status: RelayStatus,
  error?: string,
) => void;

/** Subscription options */
export interface SubscribeOptions {
  filters: NostrFilter[];
  relayUrls?: string[];
  /** Without `relayUrls`: only the relays the person or the app chose, now and
   *  as they connect. Not those that somebody else's data brought in. */
  own?: boolean;
  onEvent: RelayEventCallback;
  onEOSE?: RelayEOSECallback;
  /** Who gets a slot first on a relay whose subscription cap is full (see
   *  SubClass). Defaults to "background". */
  priority?: SubClass;
}

/** Relay connection config */
export interface RelayConfig {
  url: string;
  mode: RelayMode;
}
