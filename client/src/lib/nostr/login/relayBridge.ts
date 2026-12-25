import { store } from "../../../store";
import {
  addRelay,
  removeRelay,
  setRelayStatus,
  updateLatency,
} from "../../../store/slices/relaysSlice";
import { relayManager } from "../relayManager";
import { handlePotentialKick } from "../kickHandler";
import { catchUpAfterReconnect, scheduleSpaceConfigSync } from "../../../store/thunks/spaceConfigSync";
import { wireSelfWrapOutboxAcks } from "../../../features/dm/dmPersistence";
import { publishOutbox } from "../publishOutbox";
import { wireSpaceVerdicts } from "../spaceVerdicts";
import { startListener } from "./state";

// Relay manager → store: relay status rows, publish OKs, reconnect replays.

/** Wire relay status changes from relayManager → Redux store */
export function wireRelayStatusBridge(): void {
  relayManager.setGlobalCallbacks({
    onOK: (eventId, success, message, relayUrl) => {
      if (!success) {
        console.warn(`[relay] ${relayUrl} rejected ${eventId.slice(0, 8)}: ${message}`);
        // Reactive kick detection: if the relay rejected this event because
        // we're no longer a member, sync membership and clean up locally.
        // No-op for any other rejection. Before the outbox hears of it, which
        // takes a refused message out of the store this looks it up in.
        void handlePotentialKick(eventId, success, message, relayUrl);
      }
      // First success clears the publish-outbox row (audit #34). It hears of a
      // refusal by itself, right after this (publishRefusals.ts).
      publishOutbox.handleOK(eventId, success, relayUrl);
    },
    onStatusChange: (url, status, error) => {
      const state = store.getState().relays.connections[url];
      if (!state) {
        // First time seeing this relay -- add it
        const conn = relayManager.getAllConnections().get(url);
        store.dispatch(
          addRelay({
            url,
            status,
            mode: conn?.mode ?? "read+write",
            latencyMs: conn?.getLatency() ?? 0,
            eventCount: conn?.getEventCount() ?? 0,
            error,
          }),
        );
      } else {
        store.dispatch(setRelayStatus({ url, status }));
      }

      if (status === "connected") {
        const conn = relayManager.getAllConnections().get(url);
        if (conn) {
          store.dispatch(updateLatency({ url, latencyMs: conn.getLatency() }));
        }
      }
    },
    // Keep the Redux connections record in lockstep with relayManager:
    // disconnect() (disable toggle, removed relay, mode-change recreate,
    // bootstrap pruning) drops the row instead of leaving a ghost entry.
    onRelayRemoved: (url) => {
      store.dispatch(removeRelay(url));
    },
  });

  // On any relay reconnect, re-publish un-acked outbox events (a relay that
  // dropped mid-publish never sent its OK). Idempotent + in-flight-guarded (#34).
  // And read the open space again: its nudges of that time are lost.
  startListener("outbox", () =>
    relayManager.onReconnect((relayUrl) => {
      void publishOutbox.replay();
      catchUpAfterReconnect(relayUrl, store);
    }),
  );
  // The relay refused a message for a limit we didn't know of.
  wireSpaceVerdicts((spaceId) => scheduleSpaceConfigSync(spaceId, ["channels", "roles"], store.dispatch));
  // A replayed DM self-wrap's OK also clears its message's sync warning.
  wireSelfWrapOutboxAcks();
}
