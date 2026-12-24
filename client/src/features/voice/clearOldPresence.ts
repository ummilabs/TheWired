/**
 * Takes back the voice presence that versions up to 0.8.3 left public.
 *
 * They told relays where somebody was: a kind 10312 with the space and the
 * channel on joining, an empty one in its place on leaving. Somebody who quit,
 * crashed or was kicked never left that way, and now that no version publishes
 * the kind any more (docs/VOICE_CONTRACT.md §7), nothing would replace that
 * last event. So every relay the app publishes to is looked at until it has
 * answered once, and one that still names a channel is sent an empty event.
 *
 * Loaded by performLogin, after the startup. It can go once nobody comes from
 * 0.8.3 or earlier any more.
 */
import { store } from "@/store";
import { fetchPage } from "@/features/notifications/activity/relayFetch";
import { getUserState, saveUserState } from "@/lib/db/userStateStore";
import { signWithAccount } from "@/lib/nostr/publish";
import { relayManager } from "@/lib/nostr/relayManager";
import { verifyEventSync } from "@/lib/nostr/verifyEvent";
import type { NostrEvent } from "@/types/nostr";

const ROOM_PRESENCE = 10312;

/** After a login: its own requests go first, and the account's relays connect. */
const DELAY_MS = 30_000;
const ANSWER_MS = 10_000;

/** Kept per account: the relays that hold nothing of ours any more. */
const DONE_KEY = "old_voice_presence_cleared";

/**
 * Our reference names a space: `30312:<spaceId>:<channelId>`. An app that
 * follows NIP-53 has the pubkey of the room's host there. There is one such
 * event per person for all apps together, so theirs is not ours to empty.
 */
const OUR_REFERENCE = /^30312:(?![0-9a-f]{64}(:|$))/i;

/** What a relay sent, if it really is the account's and names a channel. */
function leftBehind(events: NostrEvent[], pubkey: string): NostrEvent | undefined {
  const [newest] = events.sort((a, b) => b.created_at - a.created_at);
  if (!newest || newest.kind !== ROOM_PRESENCE || newest.pubkey !== pubkey) return undefined;
  if (!verifyEventSync(newest)) return undefined;
  return newest.tags.some((t) => t[0] === "a" && OUR_REFERENCE.test(t[1] ?? "")) ? newest : undefined;
}

export function clearOldPresenceLater(pubkey: string): void {
  setTimeout(() => {
    // Whatever went wrong, the next login tries again.
    clearOldPresence(pubkey).catch(() => {});
  }, DELAY_MS);
}

export async function clearOldPresence(pubkey: string): Promise<void> {
  const signedIn = () => store.getState().identity.pubkey === pubkey;
  // A remote signer may ask its owner before it signs this, and the app has no
  // way to know. Nobody should get a question about something they didn't do.
  if (!signedIn() || store.getState().identity.signerType === "nip46") return;

  const done = new Set(await getUserState<string[]>(DONE_KEY));
  const doneBefore = done.size;
  const stale = new Map<string, NostrEvent>();
  await Promise.all(
    relayManager.getWriteRelays().map(async ({ url }) => {
      if (done.has(url)) return;
      const filter = { kinds: [ROOM_PRESENCE], authors: [pubkey], limit: 1 };
      const { events, complete } = await fetchPage(filter, [url], ANSWER_MS, () => {});
      const old = leftBehind(events, pubkey);
      if (old) stale.set(url, old);
      else if (complete) done.add(url);
    }),
  );
  if (!signedIn()) return;

  if (stale.size > 0) {
    // A relay keeps the newer of two, whatever the clock was when the old one was made.
    const newest = Math.max(...[...stale.values()].map((e) => e.created_at));
    const signed = await signWithAccount({
      pubkey,
      kind: ROOM_PRESENCE,
      created_at: Math.max(Math.floor(Date.now() / 1000), newest + 1),
      tags: [],
      content: "",
    });
    // The account may have changed while the signer was busy.
    if (!signedIn() || signed.pubkey !== pubkey) return;
    const { byRelay } = await relayManager.publishTracked(signed, [...stale.keys()]).outcome;
    if (!signedIn()) return;
    for (const url of stale.keys()) if (byRelay[url] === "accepted") done.add(url);
  }
  if (done.size > doneBefore) await saveUserState(DONE_KEY, [...done]);
}
