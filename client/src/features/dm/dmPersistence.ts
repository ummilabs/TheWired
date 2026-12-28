import { store } from "@/store";
import {
  restoreDMState,
  clearDMSyncWarning,
  pruneExpiredDMs,
  type DMMessage,
  type SavedDMContact,
  type DMFlags,
  type PendingDMControl,
} from "@/store/slices/dmSlice";
import { saveUserState, getUserState } from "@/lib/db/userStateStore";
import { publishOutbox } from "@/lib/nostr/publishOutbox";
import { EVENT_KINDS } from "@/types/nostr";

const DM_STATE_KEY = "dm_state";
const DEBOUNCE_MS = 3_000;
/** How often disappearing messages whose time is up are looked for. */
const EXPIRY_CHECK_MS = 10_000;
/** Max messages persisted per conversation to avoid unbounded IndexedDB growth */
const MAX_MESSAGES_PER_CONVERSATION = 500;
/** Max processedWrapIds to persist (keeps dedup working across restarts) */
const MAX_PERSISTED_WRAP_IDS = 3000;

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

interface PersistedDMState {
  messages: Record<string, DMMessage[]>;
  contacts: SavedDMContact[];
  processedWrapIds: string[];
  keyWrapIds?: string[];
  lastReadTimestamps?: Record<string, number>;
  flags?: DMFlags;
  /** Edits / deletes still waiting for their anchor message. */
  pendingControl?: Record<string, PendingDMControl[]>;
}

/** Build a trimmed snapshot of DM state suitable for IndexedDB persistence */
function buildPersistedState(): PersistedDMState {
  const state = store.getState().dm;

  // Trim messages per conversation to cap storage
  const trimmedMessages: Record<string, DMMessage[]> = {};
  for (const [pubkey, msgs] of Object.entries(state.messages)) {
    trimmedMessages[pubkey] =
      msgs.length > MAX_MESSAGES_PER_CONVERSATION
        ? msgs.slice(-MAX_MESSAGES_PER_CONVERSATION)
        : msgs;
  }

  return {
    messages: trimmedMessages,
    contacts: state.contacts.map((c) => (c.isRoom ? { ...c, people: c.participants } : c)),
    processedWrapIds: state.processedWrapIds.slice(-MAX_PERSISTED_WRAP_IDS),
    keyWrapIds: state.keyWrapIds,
    lastReadTimestamps: state.lastReadTimestamps,
    flags: state.flags,
    pendingControl: state.pendingControl,
  };
}

/** Delete the disappearing messages whose time is up, from the store and so
 *  from the next save. */
function dropExpired(): void {
  const myPubkey = store.getState().identity.pubkey ?? "";
  store.dispatch(pruneExpiredDMs({ now: Math.floor(Date.now() / 1000), myPubkey }));
}

/** Load persisted DM state from IndexedDB into Redux */
export async function loadDMState(): Promise<void> {
  const persisted = await getUserState<PersistedDMState>(DM_STATE_KEY);
  if (!persisted) return;

  store.dispatch(
    restoreDMState({
      messages: persisted.messages,
      contacts: persisted.contacts,
      processedWrapIds: persisted.processedWrapIds,
      keyWrapIds: persisted.keyWrapIds,
      lastReadTimestamps: persisted.lastReadTimestamps,
      flags: persisted.flags,
      pendingControl: persisted.pendingControl,
    }),
  );
  // Their time may have passed while the app was closed. In the same step, so
  // nothing ever shows them.
  dropExpired();
}

/** Debounced save of DM state to IndexedDB */
function scheduleSaveDMState(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    saveUserState(DM_STATE_KEY, buildPersistedState()).catch(() => {});
  }, DEBOUNCE_MS);
}

/** Cancel any pending debounced save without flushing (used during account switch) */
export function cancelPendingSave(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

/** Immediately flush any pending debounced save (used on app close / account switch) */
export function flushPendingSave(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  saveUserState(DM_STATE_KEY, buildPersistedState()).catch(() => {});
}

/** Write a save that is still waiting on its debounce; do nothing otherwise.
 *  For moments that come often, like the window going out of sight. */
export function flushIfPending(): void {
  if (debounceTimer) flushPendingSave();
}

/** Subscribe to Redux store changes and auto-persist DM state */
export function startDMPersistence(): () => void {
  let lastCounter = -1;

  const unsubscribe = store.subscribe(() => {
    const counter = store.getState().dm.mutationCounter;
    if (counter !== lastCounter) {
      lastCounter = counter;
      scheduleSaveDMState();
    }
  });

  // Flush pending save on app close to prevent debounce loss
  const handleBeforeUnload = () => flushPendingSave();
  window.addEventListener("beforeunload", handleBeforeUnload);

  // An interval, not a timer set for the next message to go: it runs on in a
  // hidden window, and is right again at once after the computer slept.
  const expiry = setInterval(dropExpired, EXPIRY_CHECK_MS);

  return () => {
    clearInterval(expiry);
    unsubscribe();
    window.removeEventListener("beforeunload", handleBeforeUnload);
  };
}

/**
 * A self-wrap the platform relay did not accept waits in the publish outbox
 * while its message carries the (persisted) sync warning. Both outlive the
 * session, so the warning is cleared by the outbox's ack, whichever session
 * it lands in: later this one, or a replay after a relaunch. Idempotent (one
 * handler per kind); loginFlow wires it before the first replay.
 */
export function wireSelfWrapOutboxAcks(): void {
  publishOutbox.setAckHandler(EVENT_KINDS.GIFT_WRAP, (wrapId) => {
    store.dispatch(clearDMSyncWarning(wrapId));
  });
}
