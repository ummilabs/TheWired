import { store, type RootState } from "@/store";
import { nip44Decrypt, nip44Encrypt } from "@/lib/nostr/nip44";
import { signAndPublish } from "@/lib/nostr/publish";
import { relayManager } from "@/lib/nostr/relayManager";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import { verifyEventSync } from "@/lib/nostr/verifyEvent";
import { APP_RELAY } from "@/lib/nostr/constants";
import { EVENT_KINDS, type NostrEvent, type UnsignedEvent } from "@/types/nostr";

/**
 * Keeps one of the account's own kind-30078 records (NIP-44 encrypted to
 * itself) in step between Redux and the relays. What the record holds and
 * how copies combine is the adapter's business; this engine owns the
 * relays, the crypto and the rules that keep a publish safe:
 *
 * - Copies are read from the relays directly, each one's signature checked
 *   here, and the subscription is left open so another device's change
 *   arrives while this one runs.
 * - Nothing is published until the app relay (the authority) has answered
 *   and every copy that came in has been decrypted, nor while a copy newer
 *   than everything read could not be decrypted (a signer that timed out, a
 *   later version): publishing over a record this device has not read would
 *   lose what it holds.
 * - An answer counts only while the connection it came on lasts. While the
 *   app relay is out of reach nothing is published (the event would wait in
 *   the socket's queue and go out before the next read), and after it comes
 *   back the record is read again first: another device may have published
 *   in between.
 * - A local edit (the adapter's slice of state changed) publishes, debounced,
 *   when the adapter says mine adds something to what the relays hold.
 */
export interface RecordAdapter<C, K> {
  dTag: string;
  /** A decrypted body; null when this app cannot safely write over it. */
  parse(plaintext: string): C | null;
  /** What the relays hold, with one more copy (signed at `createdAt`) taken in. */
  fold(known: K | null, copy: C, createdAt: number): K;
  /** Take what the relays hold into Redux. */
  apply(known: K): void;
  /** A publish, when the local state adds something to what the relays hold
   *  or the copy relays keep lacks part of it; null when nothing is due.
   *  `next` is what the relays hold once it is out. */
  outgoing(known: K | null): Outgoing<K> | null;
  /** The part of the state whose change is a local edit. */
  select(state: RootState): unknown;
}

export interface Outgoing<K> {
  body: unknown;
  /** What the relays hold once it is out, given the time it was signed at. */
  next(signedAt: number): K;
  /** After it went out (`live` turns false once the session ends). */
  published?(live: () => boolean): void;
}

const PUBLISH_DEBOUNCE_MS = 1_500;
const ANSWER_TIMEOUT_MS = 8_000;
const REFETCH_MS = [30_000, 120_000, 600_000];
const DECRYPT_RETRY_MS = 30_000;
const MAX_SEEN_IDS = 200;

const relayKey = (url: string) => normalizeRelayUrl(url) ?? url;

/** The app relay is the authority; the write relays carry copies. */
export function recordRelays(): string[] {
  return [...new Set([APP_RELAY, ...relayManager.getWriteRelays().map((c) => c.url)].map(relayKey))];
}

/** Start syncing `adapter`'s record for the signed-in `pubkey`. Returns stop. */
export function startRecordSync<C, K>(pubkey: string, adapter: RecordAdapter<C, K>): () => void {
  if (store.getState().identity.pubkey !== pubkey) return () => {};

  let stopped = false;
  let subId: string | null = null;
  let known: K | null = null;
  /** created_at of the newest copy read. */
  let knownEventAt = 0;
  /** created_at of the newest copy that could not be read. */
  let unreadableAt = 0;
  const seen = new Set<string>();
  const decryptRetried = new Set<string>();
  let appEose = false;
  let settled = false;
  let inflight = 0;
  let refetches = 0;
  let publishing = false;
  /** Copies read while a publish was out: folded onto what it published. */
  let readDuringPublish: Array<[C, number]> = [];
  let publishTimer: ReturnType<typeof setTimeout> | null = null;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const live = () => !stopped && store.getState().identity.pubkey === pubkey;

  const app = relayKey(APP_RELAY);
  const appConnected = () => relayManager.getAllConnections().get(app)?.getStatus() === "connected";

  const later = (ms: number, run: () => void) => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (live()) run();
    }, ms);
    timers.add(t);
  };

  const isCopy = (event: NostrEvent) =>
    event.kind === EVENT_KINDS.APP_SPECIFIC_DATA &&
    event.pubkey === pubkey &&
    event.tags.some((t) => t[0] === "d" && t[1] === adapter.dTag);

  async function takeCopy(event: NostrEvent): Promise<void> {
    if (!isCopy(event) || !verifyEventSync(event)) return;
    if (seen.has(event.id) && !decryptRetried.has(event.id)) return;
    seen.add(event.id);
    if (seen.size > MAX_SEEN_IDS) seen.delete(seen.values().next().value as string);
    inflight++;
    try {
      let plaintext: string;
      try {
        plaintext = await nip44Decrypt(pubkey, event.content);
      } catch {
        if (!live()) return;
        unreadableAt = Math.max(unreadableAt, event.created_at);
        if (!decryptRetried.has(event.id)) {
          decryptRetried.add(event.id);
          later(DECRYPT_RETRY_MS, () => void takeCopy(event));
        }
        return;
      }
      if (!live()) return;
      const copy = adapter.parse(plaintext);
      if (copy === null) {
        unreadableAt = Math.max(unreadableAt, event.created_at);
        return;
      }
      decryptRetried.delete(event.id);
      known = adapter.fold(known, copy, event.created_at);
      if (publishing) readDuringPublish.push([copy, event.created_at]);
      knownEventAt = Math.max(knownEventAt, event.created_at);
      if (knownEventAt >= unreadableAt) unreadableAt = 0;
      adapter.apply(known);
    } finally {
      inflight--;
      settle();
    }
  }

  /** After any copy, answer or edit: is the record known now, and is a
   *  publish due? */
  function settle(): void {
    if (!live()) return;
    if (!settled && appEose && inflight === 0) settled = true;
    if (settled && adapter.outgoing(known)) schedulePublish();
  }

  function schedulePublish(): void {
    if (publishTimer) clearTimeout(publishTimer);
    publishTimer = setTimeout(() => {
      publishTimer = null;
      void publish();
    }, PUBLISH_DEBOUNCE_MS);
  }

  async function publish(): Promise<void> {
    if (!live() || !settled || inflight > 0 || unreadableAt > knownEventAt) return; // settle() comes back
    if (publishing) {
      schedulePublish();
      return;
    }
    if (!appConnected()) {
      // What the authority holds may change before it is back; the reconnect
      // reads it again, and settle() comes back then.
      appEose = false;
      settled = false;
      return;
    }
    const out = adapter.outgoing(known);
    if (!out) return;
    publishing = true;
    readDuringPublish = [];
    try {
      const content = await nip44Encrypt(pubkey, JSON.stringify(out.body));
      if (!live()) return;
      const unsigned: UnsignedEvent = {
        pubkey,
        // After every copy read, so relays keep this one.
        created_at: Math.max(Math.floor(Date.now() / 1000), knownEventAt + 1),
        kind: EVENT_KINDS.APP_SPECIFIC_DATA,
        tags: [["d", adapter.dTag]],
        content,
      };
      const signed = await signAndPublish(unsigned, recordRelays());
      if (!live()) return;
      seen.add(signed.id);
      let next = out.next(signed.created_at);
      for (const [copy, at] of readDuringPublish) next = adapter.fold(next, copy, at);
      known = next;
      knownEventAt = Math.max(knownEventAt, signed.created_at);
      out.published?.(live);
      if (readDuringPublish.length) {
        adapter.apply(known);
        settle();
      }
    } catch {
      // Not signed or not sent: the next edit, or the next copy read, tries again.
    } finally {
      publishing = false;
      readDuringPublish = [];
    }
  }

  function subscribe(): void {
    if (subId) relayManager.closeSubscription(subId);
    appEose = false;
    settled = false;
    subId = relayManager.subscribe({
      filters: [{ kinds: [EVENT_KINDS.APP_SPECIFIC_DATA], authors: [pubkey], "#d": [adapter.dTag] }],
      relayUrls: recordRelays(),
      onEvent: (event) => {
        if (live()) void takeCopy(event as NostrEvent);
      },
      onEOSE: (_subId, relayUrl) => {
        if (!live() || appEose || relayKey(relayUrl) !== app) return;
        appEose = true;
        settle();
      },
    });
    later(ANSWER_TIMEOUT_MS, () => {
      // The app relay did not answer: merge what others send, publish
      // nothing, and ask again later.
      if (appEose || refetches >= REFETCH_MS.length) return;
      later(REFETCH_MS[refetches++], () => {
        if (!appEose) subscribe();
      });
    });
  }

  // A local edit → publish once the record is known.
  let lastSelected = adapter.select(store.getState());
  const stopStore = store.subscribe(() => {
    const selected = adapter.select(store.getState());
    if (selected === lastSelected) return;
    lastSelected = selected;
    settle();
  });

  subscribe();

  // The app relay is back after a drop: read the record again before
  // anything else goes out.
  const stopReconnect = relayManager.onReconnect((relayUrl) => {
    if (live() && relayKey(relayUrl) === app) subscribe();
  });

  return () => {
    if (stopped) return;
    stopped = true;
    stopStore();
    stopReconnect();
    if (subId) relayManager.closeSubscription(subId);
    for (const t of timers) clearTimeout(t);
    if (publishTimer) clearTimeout(publishTimer);
  };
}
