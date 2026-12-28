import { relayManager } from "@/lib/nostr/relayManager";
import type { RelayStatus } from "@/types/relay";

/** Write relays as the relay manager lists them, connected or not. */
export function writeRelays(relays: Record<string, RelayStatus>) {
  return new Map(
    Object.entries(relays).map(([url, status]) => [url, { url, mode: "read+write", getStatus: () => status }]),
  ) as unknown as ReturnType<typeof relayManager.getAllConnections>;
}
