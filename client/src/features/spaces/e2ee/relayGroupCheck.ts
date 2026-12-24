// Does a NIP-29 relay host a group under the id we asked for?
//
// An encrypted space's id commits to its key root (docs/E2EE_SPACES.md §5.4),
// so it must be created under exactly that id. A relay that assigns its own
// group ids (or refuses ours) can't host one: creation must fail clearly
// instead of producing a group whose id commits to nothing.

import { relayManager } from "@/lib/nostr/relayManager";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";

export const RELAY_CANNOT_HOST_MESSAGE =
  "This relay can't host an encrypted space: it didn't create the group under the space's id. Pick another relay.";

/** A relay may want a sign-in first: how long the person has to approve it, and
 *  how often the event goes out again meanwhile. */
const SIGN_IN_WAIT_MS = 60_000;
const SIGN_IN_RETRY_MS = 2_000;

/**
 * Publish the signed kind-9007 and wait for the relay's decision: "" when it has
 * the group, its reason when it refused, undefined when it did not answer.
 *
 * A connection repeats its reads after a sign-in, but not its events. So while
 * the relay's sign-in is being answered the same event is sent again, until
 * `gaveUp` says that nobody waits any more.
 */
export async function createGroup(
  signed: NostrEvent,
  relayUrl: string,
  gaveUp: () => boolean = () => false,
): Promise<string | undefined> {
  relayManager.connect(relayUrl, "read+write");
  const until = Date.now() + SIGN_IN_WAIT_MS;
  for (;;) {
    const [verdict] = await relayManager.publishWithConfirmation(signed, [relayUrl]);
    if (!verdict) return undefined;
    const reason = String(verdict.message ?? "");
    if (verdict.success || /^duplicate\s*:/i.test(reason)) return "";
    const signingIn = /^auth-required\s*:/i.test(reason) && !relayManager.isSignInRefused(relayUrl);
    if (!signingIn || gaveUp() || Date.now() >= until) return reason || "no reason given";
    await new Promise((resolve) => setTimeout(resolve, SIGN_IN_RETRY_MS));
  }
}

/**
 * Resolve true once the relay serves its own kind-39000 for `groupId` (signed
 * by its key), false if it doesn't within `timeoutMs`.
 */
export function relayServesGroup(
  relayUrl: string,
  groupId: string,
  relayPubkey: string,
  timeoutMs = 6_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let subId = "";
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (subId) relayManager.closeSubscription(subId);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      subId = relayManager.subscribe({
        filters: [{ kinds: [EVENT_KINDS.GROUP_METADATA], authors: [relayPubkey], "#d": [groupId], limit: 1 }],
        relayUrls: [relayUrl],
        priority: "alert",
        onEvent: (event: NostrEvent) => {
          if (event.pubkey === relayPubkey && event.tags.some((t) => t[0] === "d" && t[1] === groupId)) finish(true);
        },
        // Metadata is published right after the 9007; an empty first answer
        // is not final, the timeout is.
        onEOSE: () => {},
      });
    } catch {
      finish(false);
    }
  });
}
