// Send side of the kind-20016 media-key envelopes: one NIP-17 gift wrap per
// recipient (seal signed by us → the receiver's proof that the key belongs
// to our LiveKit identity), published to APP_RELAY, where every client reads
// its wraps, and to the space's host relay. Not to the recipient's inbox
// relays: a room sends one wrap per member and repeats it, and public relays
// answer that with rate limits and bans. Those (our write relays, for someone
// without a relay list) are only asked when APP_RELAY did not take the key,
// because a lost key is silence. No copy to ourselves unless our other device is
// in the room (the key manager then names us). Wrap + seal expire 45 s after they are
// built (`ttl`, stamped after any wait for the signer): under the backend's
// 60 s signal line, so a key wrap is never pushed as a "new message" — a
// room used to ring every co-participant's phone on each join, leave and
// reconnect.
import type { DMMediaKeyEnvelope } from "@ishtarservices/shared-types";
import { KIND_DM_MEDIA_KEY, mediaKeyRumorTags, signalTtlFor } from "@ishtarservices/core";
import { buildRumor, createGiftWrappedDM } from "@/lib/nostr/giftWrap";
import { relayManager } from "@/lib/nostr/relayManager";
import { APP_RELAY_URL, fallbackDMRelays, getDMRelaysForPublish } from "@/lib/nostr/dmRelayList";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import { store } from "@/store";
import { createLogger } from "@/lib/debug/logger";

const log = createLogger("e2ee");
/** How long a connected APP_RELAY gets to take a key before the inbox relays
 *  are asked. The sender starts using a new key 5 s after handing it out
 *  (USE_KEY_DELAY_MS), and finding and dialing an inbox takes part of that. */
const APP_RELAY_WAIT_MS = 1_500;
/** How long the publish itself stays open. Longer than that wait: after a
 *  `rate-limited:` APP_RELAY is asked again 1.5 s and 4.5 s later, and it is
 *  the relay every client reads. */
const PUBLISH_WINDOW_MS = 6_000;

/**
 * Publish `envelope` to `to`. Resolves once handed to the relay layer.
 *
 * `from` is the account whose LiveKit identity the key belongs to (the
 * session's). The seal is signed by whichever signer is active, so if the
 * account changed under a still-running session, sending would seal THIS
 * room's key with ANOTHER account's key. That publicly links the two accounts,
 * and receivers drop it anyway (sender ≠ identity). Refuse instead.
 */
export async function sendMediaKey(
  to: string,
  envelope: DMMediaKeyEnvelope,
  from?: string,
): Promise<void> {
  const myPubkey = store.getState().identity.pubkey;
  if (!myPubkey) throw new Error("Not logged in");
  if (from && from !== myPubkey) {
    throw new Error("Account changed: not sealing a media key for another account's session");
  }
  const content = JSON.stringify(envelope);
  const rumor = await buildRumor(myPubkey, to, content, mediaKeyRumorTags(), {
    kind: KIND_DM_MEDIA_KEY,
  });
  const { wrap } = await createGiftWrappedDM(content, to, undefined, rumor, {
    ttl: signalTtlFor("media_key"),
  });
  // `room` is "<spaceId>:<channelId>".
  const spaceId = envelope.room.split(":")[0];
  const host = store.getState().spaces.list.find((s) => s.id === spaceId)?.hostRelay;
  const targets = [...new Set([APP_RELAY_URL, ...(host ? [normalizeRelayUrl(host) ?? host] : [])])];
  // Both are the user's own choice. Also redials one that waits out a backoff.
  for (const url of targets) relayManager.connect(url);
  const { accepted } = relayManager.publishTracked(wrap, targets, {
    timeout: PUBLISH_WINDOW_MS,
    countAs: [APP_RELAY_URL], // nobody is known to read their wraps on the host
  });
  const wait = relayManager.isConnected(APP_RELAY_URL) ? APP_RELAY_WAIT_MS : 0;
  const waited = new Promise<null>((resolve) => setTimeout(() => resolve(null), wait));
  // After an account switch the sockets are the next account's: its relays must
  // not see this account's wraps.
  const sameAccount = () => store.getState().identity.pubkey === myPubkey;
  void Promise.race([accepted, waited])
    .then(async (relay) => {
      if (relay || !sameAccount()) return;
      const inbox = ((await getDMRelaysForPublish(to)) ?? fallbackDMRelays())
        .filter((url) => !targets.includes(normalizeRelayUrl(url) ?? url));
      if (!sameAccount()) return;
      if (inbox.length > 0) relayManager.publish(wrap, inbox);
      log.warn(`the app relay did not take a media key; ${inbox.length} other relay(s) asked`);
    })
    .catch((err) => log.warn("could not re-send a media key", err));
}
