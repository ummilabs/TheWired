import { store } from "@/store";
import { restoreFriendRequestState, type FriendRequestState } from "@/store/slices/friendRequestSlice";
import { saveUserState, getUserState } from "@/lib/db/userStateStore";

const STATE_KEY = "friend_requests";
const DEBOUNCE_MS = 5_000;
const MAX_PERSISTED_WRAP_IDS = 2000;

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

/** Load persisted friend request state from IndexedDB into Redux. A row saved by
 *  an earlier version lacks the newer fields. */
export async function loadFriendRequestState(): Promise<void> {
  const persisted = await getUserState<Partial<FriendRequestState>>(STATE_KEY);
  if (persisted) store.dispatch(restoreFriendRequestState(persisted));
}

/** Cancel any pending debounced save without flushing */
export function cancelPendingSave(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

/** Immediately flush any pending debounced save */
export function flushPendingSave(): void {
  cancelPendingSave();
  const state = store.getState().friendRequests;
  saveUserState(STATE_KEY, { ...state, processedWrapIds: state.processedWrapIds.slice(-MAX_PERSISTED_WRAP_IDS) }).catch(() => {});
}

/** Subscribe to Redux store changes and auto-persist friend request state */
export function startFriendRequestPersistence(): () => void {
  let last = store.getState().friendRequests;
  return store.subscribe(() => {
    const now = store.getState().friendRequests;
    if (now === last) return;
    last = now;
    cancelPendingSave();
    debounceTimer = setTimeout(flushPendingSave, DEBOUNCE_MS);
  });
}
