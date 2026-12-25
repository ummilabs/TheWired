import type { NostrEvent } from "../../types/nostr";
import { getDB } from "../db/database";
import { getActivePubkey } from "../db/userStateStore";
import { isNewerEvent } from "./replaceable";
import { verifyEventSync } from "./verifyEvent";

/**
 * The newest copy of each of the person's own lists: what the app shows, and
 * what the next change is made on (ownListRelays).
 *
 * The copy kept on this computer counts from the start. The first one to arrive
 * after a start can come from a relay that missed the last change: it is not
 * shown, and not saved over the newer one. A second tab, whose memory is older,
 * cannot undo a save either: memory and disk are compared in one transaction.
 *
 * A copy counts only with the person's signature. Its tags are signed again
 * with the next change, so a relay's word is not enough.
 */

/** How far ahead of this computer's clock a list may be dated and still be kept. */
const MAX_AHEAD_S = 15 * 60;

/** By storage key: the newest copy known, null when the disk has none. */
const newest = new Map<string, NostrEvent | null>();
/** Keys that have been looked up on the disk. */
const read = new Set<string>();

/** The account's own row: it goes when the account is removed. */
const keyOf = (pubkey: string, kind: number) => `${pubkey}:own_list:${kind}`;

const isOwn = (event: NostrEvent, pubkey: string) => event.pubkey === pubkey && verifyEventSync(event);

const isAhead = (list: NostrEvent) => list.created_at > Date.now() / 1000 + MAX_AHEAD_S;

/** Bring memory and disk together: both have the newer copy afterwards. */
async function sync(pubkey: string, kind: number): Promise<NostrEvent | null> {
  const key = keyOf(pubkey, kind);
  try {
    const tx = (await getDB()).transaction("user_state", "readwrite");
    const kept = (await tx.store.get(key))?.data as NostrEvent | undefined;
    const known = newest.get(key);
    // One that is dated ahead was kept while this computer's clock was wrong.
    if (kept?.kind === kind && !isAhead(kept) && (!known || isNewerEvent(kept, known)) && isOwn(kept, pubkey)) {
      newest.set(key, kept);
    } else if (known && known.id !== kept?.id && !isAhead(known) && getActivePubkey() === pubkey) {
      // Not one from the future: a change is dated after the copy it replaces,
      // and most relays refuse such dates. This one would stay in the way after
      // the relays have dropped it.
      await tx.store.put({ key, data: known, _cachedAt: Date.now() });
    }
    await tx.done;
  } catch {
    // Without the disk, what is in memory still counts.
  }
  if (!newest.has(key)) newest.set(key, null);
  read.add(key);
  return newestOwnList(pubkey, kind);
}

/** The newest copy known, the one kept on this computer included. */
export const keptOwnList = sync;

/** The same without a look at the disk: null until somebody has looked. */
export function newestOwnList(pubkey: string, kind: number): NostrEvent | null {
  return newest.get(keyOf(pubkey, kind)) ?? null;
}

/** Take in a copy of one of `pubkey`'s own lists, wherever it came from.
 *  Answers with the newest one known, which is the one to show, or null when
 *  there is none. */
export async function takeOwnList(event: NostrEvent, pubkey: string): Promise<NostrEvent | null> {
  const key = keyOf(pubkey, event.kind);
  const known = newestOwnList(pubkey, event.kind);
  if ((!known || isNewerEvent(event, known)) && isOwn(event, pubkey)) newest.set(key, event);
  // Until the disk was read once, memory alone does not tell.
  else if (read.has(key)) return known;
  return sync(pubkey, event.kind);
}
