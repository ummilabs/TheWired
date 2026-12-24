import type { NostrEvent } from "../../types/nostr";
import { getActivePubkey, saveUserStateUnless } from "../db/userStateStore";
import { isNewerEvent } from "./replaceable";
import { verifyEventSync } from "./verifyEvent";

/**
 * The newest copies of the person's own lists (kind 10000 mutes, 10001 pins):
 * what the app shows, and what the next change to a list is made on
 * (ownListWrite). Relays are not trusted: a copy counts only with the
 * person's signature, because its tags are signed again with the next change.
 */

/** How far ahead of the local clock a copy may be dated and still count. A
 *  copy from the far future would win over every later change. */
const MAX_FUTURE_SEC = 15 * 60;

/** `<pubkey>:<kind>` → the newest trusted copy seen this session. */
const newest = new Map<string, NostrEvent>();

/** Where the newest copy is kept between sessions. */
export const ownListKey = (kind: number) => `own_list:${kind}`;

/** Is this really `author`'s list of that kind? For lists of other people too. */
export function isTrustedList(event: NostrEvent, kind: number, author: string): boolean {
  return (
    event.kind === kind &&
    event.pubkey === author &&
    event.created_at <= Math.floor(Date.now() / 1000) + MAX_FUTURE_SEC &&
    verifyEventSync(event)
  );
}

export function newestOwnList(pubkey: string, kind: number): NostrEvent | null {
  return newest.get(`${pubkey}:${kind}`) ?? null;
}

/** Take in a copy of `pubkey`'s own list, wherever it came from. Answers with
 *  the newest trusted copy, which may be an earlier one; null when there is none. */
export function takeOwnList(event: NostrEvent, pubkey: string): NostrEvent | null {
  const known = newestOwnList(pubkey, event.kind);
  if ((!known || isNewerEvent(event, known)) && isTrustedList(event, event.kind, pubkey)) {
    newest.set(`${pubkey}:${event.kind}`, event);
    // The key is prefixed with the active account, so another one's copy stays out.
    if (getActivePubkey() === pubkey) void keep(event, pubkey).catch(() => {});
  }
  return newestOwnList(pubkey, event.kind);
}

/** Keep a copy for the next session. Another tab may have kept a newer one. */
function keep(event: NostrEvent, pubkey: string): Promise<void> {
  return saveUserStateUnless(
    ownListKey(event.kind),
    event,
    (kept) => isTrustedList(kept, event.kind, pubkey) && !isNewerEvent(event, kept),
  );
}

/** Tests only. */
export function __forgetOwnListsForTest(): void {
  newest.clear();
}
