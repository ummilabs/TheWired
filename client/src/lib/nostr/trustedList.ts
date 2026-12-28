import type { NostrEvent } from "../../types/nostr";
import { verifyEventSync } from "./verifyEvent";

/** How far ahead of this computer's clock a list may be dated and still count.
 *  One from the far future would hide every later version. */
const MAX_AHEAD_S = 15 * 60;

/** Is this really `author`'s list of that kind? Relays are not trusted, and send
 *  what they like, whatever they were asked for. For lists that are only read,
 *  other people's above all. The person's own ones, which the app changes, go
 *  through `ownListStore`. */
export function isTrustedList(event: NostrEvent, kind: number, author: string): boolean {
  return (
    event.kind === kind &&
    event.pubkey === author &&
    event.created_at <= Date.now() / 1000 + MAX_AHEAD_S &&
    verifyEventSync(event)
  );
}
