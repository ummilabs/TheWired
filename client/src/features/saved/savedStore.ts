import { useSyncExternalStore } from "react";
import { store } from "@/store";
import { keptOwnList, newestOwnList } from "@/lib/nostr/ownListStore";
import { SAVED_LIST_KIND, savedItems, type SavedItem, type SavedKey, type SavedTags } from "./savedList";

/**
 * What the app shows of the signed-in person's saved list. How the list is
 * read and changed: `savedListWrite`.
 *
 * A module-level store read with `useSyncExternalStore`, not a Redux slice: a
 * slice would have to be registered in the startup bundle. Nothing is read,
 * decrypted or signed until a menu, an article or the Saved tab asks for it.
 */
export interface SavedState {
  /** Newest first. Null until a copy of the list was read. */
  readonly items: readonly SavedItem[] | null;
  /** The relays are being asked. */
  readonly reading: boolean;
  /** Why items may be missing or out of date, in words for the person. */
  readonly problem: string | null;
  /** Items being added (true) or taken off (false) right now. */
  readonly pending: ReadonlyMap<SavedKey, boolean>;
}

/** One sign-in. Signing in again makes a new one, and nothing that began under
 *  another one is shown. */
interface Account {
  readonly pubkey: string;
}

const NOTHING_READ: SavedState = { items: null, reading: false, problem: null, pending: new Map() };

let state = NOTHING_READ;
let account: Account | null = null;
const listeners = new Set<() => void>();

const writers = () => import("@/lib/nostr/ownListWriters");

function update(change: Partial<SavedState>): void {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

/** Forget everything the moment the account changes. */
function followAccount(): void {
  const { pubkey } = store.getState().identity;
  if (pubkey === (account?.pubkey ?? null)) return;
  account = pubkey ? { pubkey } : null;
  update(NOTHING_READ);
}
store.subscribe(followAccount);
followAccount();

function reasonFor(err: unknown): string {
  // `ListNotSaved` (ownListRelays), which is written for the person.
  if (err instanceof Error && err.name === "ListNotSaved") return err.message;
  console.warn("[saved] unexpected failure", err);
  return "Something went wrong. Try again.";
}

/** Show the newest copy that is known. */
async function showNewest(mine: Account): Promise<void> {
  const { openSavedList } = await writers();
  for (;;) {
    if (account !== mine) return; // another one's signer is not asked
    const list = newestOwnList(mine.pubkey, SAVED_LIST_KIND);
    let tags: SavedTags;
    try {
      tags = await openSavedList(mine.pubkey, list);
    } catch (err) {
      // The public half can be read without the signer.
      if (account === mine && !state.items) {
        update({ items: savedItems({ publicTags: list?.tags ?? [], privateTags: [] }) });
      }
      throw err;
    }
    // Otherwise a newer one has come in while the signer was busy.
    if (newestOwnList(mine.pubkey, SAVED_LIST_KIND) === list) {
      if (account === mine) update({ items: savedItems(tags) });
      return;
    }
  }
}

/** Read the list again: this computer's copy first, then the relays. Decrypts,
 *  so call it only where the person asked for the list. */
export async function refreshSaved(): Promise<void> {
  const mine = account;
  if (!mine || state.reading) return;
  update({ reading: true, problem: null });
  let problem: string | null = null;
  try {
    if (await keptOwnList(mine.pubkey, SAVED_LIST_KIND)) await showNewest(mine);
    await (await writers()).readSavedList(mine.pubkey);
    await showNewest(mine);
  } catch (err) {
    problem = reasonFor(err);
  }
  if (account === mine) update({ reading: false, problem });
}

/** Learn what is saved so that a menu can say so. Only the keystore of this
 *  computer decrypts without asking the person: for an extension or a remote
 *  signer the menu goes by what is known already. */
export function peekSaved(): void {
  if (state.items || store.getState().identity.signerType !== "tauri_keystore") return;
  void refreshSaved();
}

/** Save an item or take it off the list. Resolves with null once that is so,
 *  or with the reason why not, in words for the person. */
export async function setSaved(key: SavedKey, on: boolean): Promise<string | null> {
  const mine = account;
  if (!mine || state.pending.has(key)) return null;
  update({ pending: new Map(state.pending).set(key, on) });

  let tags: SavedTags | null = null;
  let reason: string | null = null;
  try {
    tags = await (await writers()).writeSaved(mine.pubkey, key, on);
  } catch (err) {
    reason = reasonFor(err);
  }
  // The account was left: its list is no business of the one signed in now.
  if (account !== mine) return null;
  const pending = new Map(state.pending);
  pending.delete(key);
  update({ pending, ...(tags && { items: savedItems(tags), problem: null }) });
  return reason;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useSaved(): SavedState {
  return useSyncExternalStore(subscribe, () => state);
}
