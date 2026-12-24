import { getDB } from "./database";

/** Keys that are shared across accounts (not prefixed) */
const SHARED_KEYS = new Set(["session"]);

/** Ids of the releases that exist only on this computer (`musicStore.ts`). The
 *  one row a logout leaves: the releases stay in the event cache too, and
 *  nothing else says that no relay can send them again. */
export const LOCAL_ONLY_KEY = "music_local_ids";

/** Is this stored key (with or without its account) such a list? */
export function isLocalOnlyList(storageKey: string): boolean {
  return storageKey.slice(storageKey.indexOf(":") + 1) === LOCAL_ONLY_KEY;
}

/** Active pubkey for per-account key prefixing */
let activePubkey: string | null = null;

/** Set the active pubkey for IndexedDB key prefixing */
export function setActivePubkey(pubkey: string | null): void {
  activePubkey = pubkey;
}

/** Get the active pubkey */
export function getActivePubkey(): string | null {
  return activePubkey;
}

/** Prefix a key with the active pubkey for per-account isolation */
function accountKey(key: string): string {
  if (SHARED_KEYS.has(key) || !activePubkey) return key;
  return `${activePubkey}:${key}`;
}

/** Save a piece of user state (relay_list, follow_list, etc.).
 *  #3 — resolve the per-account key prefix SYNCHRONOUSLY, before any await. If an
 *  account switch flips `activePubkey` during the getDB() microtask, the write
 *  would otherwise land under the WRONG account's prefix (cross-account private
 *  data bleed + data loss). */
export async function saveUserState(
  key: string,
  data: unknown,
): Promise<void> {
  const storageKey = accountKey(key);
  const db = await getDB();
  await db.put("user_state", {
    key: storageKey,
    data,
    _cachedAt: Date.now(),
  });
}

/** Save a piece of user state, unless what is stored now `stays`. Looking and
 *  saving are one transaction: another window of the app cannot save between. */
export async function saveUserStateUnless<T>(
  key: string,
  data: T,
  stays: (stored: T) => boolean,
): Promise<void> {
  const storageKey = accountKey(key); // before any await, as in saveUserState
  const tx = (await getDB()).transaction("user_state", "readwrite");
  const stored = await tx.store.get(storageKey);
  if (!stored || !stays(stored.data as T)) {
    await tx.store.put({ key: storageKey, data, _cachedAt: Date.now() });
  }
  await tx.done;
}

/** Load a piece of user state */
export async function getUserState<T = unknown>(
  key: string,
): Promise<T | undefined> {
  const storageKey = accountKey(key);
  const db = await getDB();
  const stored = await db.get("user_state", storageKey);
  return stored?.data as T | undefined;
}

/** Load a piece of user state with the time it was last written (ms). */
export async function getUserStateWithTime<T = unknown>(
  key: string,
): Promise<{ data: T; cachedAt: number } | undefined> {
  const storageKey = accountKey(key);
  const db = await getDB();
  const stored = await db.get("user_state", storageKey);
  if (!stored) return undefined;
  return { data: stored.data as T, cachedAt: typeof stored._cachedAt === "number" ? stored._cachedAt : 0 };
}

/** Change a piece of user state from what it is now. One transaction, so of two
 *  changes made at once neither undoes the other. */
export async function updateUserState<T>(
  key: string,
  change: (current: T | undefined) => T,
): Promise<void> {
  const storageKey = accountKey(key);
  const tx = (await getDB()).transaction("user_state", "readwrite");
  const data = change((await tx.store.get(storageKey))?.data as T | undefined);
  await Promise.all([tx.store.put({ key: storageKey, data, _cachedAt: Date.now() }), tx.done]);
}

/** Delete user state */
export async function deleteUserState(key: string): Promise<void> {
  const storageKey = accountKey(key);
  const db = await getDB();
  await db.delete("user_state", storageKey);
}

async function clearRows(range?: IDBKeyRange): Promise<void> {
  const tx = (await getDB()).transaction("user_state", "readwrite");
  for (const key of (await tx.store.getAllKeys(range)) as string[]) {
    if (!isLocalOnlyList(key)) void tx.store.delete(key);
  }
  await tx.done;
}

/** Clear all user state (on full logout) */
export function clearAllUserState(): Promise<void> {
  return clearRows();
}

/** Clear state for a specific account (on single-account removal). */
export function clearAccountState(pubkey: string): Promise<void> {
  // From "pubkey:" to "pubkey:\uffff": every key of this account.
  return clearRows(IDBKeyRange.bound(`${pubkey}:`, `${pubkey}:\uffff`, false, true));
}

/**
 * Migrate un-prefixed user state keys to per-account prefixed keys.
 * Called once during session restore when transitioning to multi-account.
 */
export async function migrateUnprefixedState(pubkey: string): Promise<void> {
  const db = await getDB();
  const tx = db.transaction("user_state", "readwrite");
  const store = tx.objectStore("user_state");

  // Keys that should be migrated (user-specific, un-prefixed)
  const migrateKeys = [
    "relay_list", "follow_list", "mute_list", "pinned_notes",
    "dm_relay_list", "last_gift_wrap_ts", "music_library", LOCAL_ONLY_KEY,
    "spaces", "last_channels", "dm_state", "dm_read_state",
    "notification_unread_state", "notification_preferences",
    "known_followers", "friend_requests", "gif_favorites", "gif_recents",
    "onboarding", "enabled_features",
  ];

  for (const key of migrateKeys) {
    const prefixed = `${pubkey}:${key}`;
    // Only migrate if un-prefixed exists AND prefixed doesn't
    const existing = await store.get(key);
    if (!existing) continue;
    const already = await store.get(prefixed);
    if (already) continue;

    await store.put({ key: prefixed, data: existing.data, _cachedAt: existing._cachedAt });
    await store.delete(key);
  }

  // Also migrate space_channels:* and space_members:* keys
  let cursor = await store.openCursor();
  while (cursor) {
    const k = cursor.key as string;
    const isWildcard =
      (k.startsWith("space_channels:") || k.startsWith("space_members:")) &&
      !k.startsWith(`${pubkey}:`);
    if (isWildcard) {
      const prefixed = `${pubkey}:${k}`;
      const already = await store.get(prefixed);
      if (!already) {
        await store.put({ key: prefixed, data: cursor.value.data, _cachedAt: cursor.value._cachedAt });
      }
      await cursor.delete();
    } else {
      // only advance if we didn't delete (delete advances automatically)
    }
    cursor = await cursor.continue();
  }

  await tx.done;
}
