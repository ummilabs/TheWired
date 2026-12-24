import { useSyncExternalStore } from "react";
import { store } from "@/store";
import { savedItems, type SavedItem, type SavedKey } from "./savedList";
import { SavedListError, changeList, openList, readList, takeKeptCopy, type ListSession } from "./savedSync";

/**
 * What the app shows of the signed-in person's saved list, and the queue its
 * changes go through.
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

/** One sign-in. Its changes run one after the other, each on what the one
 *  before it left, so two quick ones both end up in the list. */
interface Account extends ListSession {
  queue: Promise<unknown>;
}

const NOTHING_READ: SavedState = { items: null, reading: false, problem: null, pending: new Map() };

let state = NOTHING_READ;
let account: Account | null = null;
const listeners = new Set<() => void>();

function update(change: Partial<SavedState>): void {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

/** Forget everything the moment the account changes. Signing in again makes a
 *  new object, so work begun before that never carries on. */
function followAccount(): void {
  const { pubkey } = store.getState().identity;
  if (pubkey === (account?.pubkey ?? null)) return;
  const next: Account | null = pubkey
    ? { pubkey, isCurrent: () => account === next, newest: null, opened: null, queue: Promise.resolve() }
    : null;
  account = next;
  update(NOTHING_READ);
}
store.subscribe(followAccount);
followAccount();

function reasonFor(err: unknown): string {
  if (err instanceof SavedListError) return err.message;
  console.warn("[saved] unexpected failure", err);
  return "Something went wrong. Try again.";
}

async function showNewest(list: Account): Promise<void> {
  try {
    const opened = await openList(list);
    // A change that finished meanwhile has shown a newer copy.
    if (list.isCurrent() && opened.list === list.newest) update({ items: savedItems(opened.tags) });
  } catch (err) {
    // The public half can be read without the signer.
    if (list.isCurrent() && !state.items) {
      update({ items: savedItems({ publicTags: list.newest?.tags ?? [], privateTags: [] }) });
    }
    throw err;
  }
}

/** Read the list again: this computer's copy first, then the relays. Decrypts,
 *  so call it only where the person asked for the list. */
export async function refreshSaved(): Promise<void> {
  const list = account;
  if (!list || state.reading) return;
  update({ reading: true, problem: null });
  let problem: string | null = null;
  try {
    await takeKeptCopy(list);
    if (list.newest) await showNewest(list);
    await readList(list);
    await showNewest(list);
  } catch (err) {
    problem = reasonFor(err);
  }
  if (list.isCurrent()) update({ reading: false, problem });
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
  const list = account;
  if (!list || state.pending.has(key)) return null;
  update({ pending: new Map(state.pending).set(key, on) });
  const change = list.queue.then(() => changeList(list, key, on));
  list.queue = change.catch(() => {});

  let reason: string | null = null;
  try {
    const tags = await change;
    if (list.isCurrent()) update({ items: savedItems(tags), problem: null });
  } catch (err) {
    reason = reasonFor(err);
  }
  // The account was left: its list is no business of the one signed in now.
  if (!list.isCurrent()) return null;
  const pending = new Map(state.pending);
  pending.delete(key);
  update({ pending });
  return reason;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useSaved(): SavedState {
  return useSyncExternalStore(subscribe, () => state);
}
