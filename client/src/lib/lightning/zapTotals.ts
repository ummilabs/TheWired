import { LRUCache } from "lru-cache";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import { store } from "@/store";
import { addZaps, type ZapInput } from "@/store/slices/zapsSlice";
import { forgetSeenEvents } from "@/lib/nostr/forgetSeen";
import { relayManager } from "@/lib/nostr/relayManager";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { providerKey, verifyZap } from "./verifiedZap";

/**
 * The zap numbers under notes. The event pipeline hands every receipt over here, and
 * nothing else fills `zapsSlice`: what gets in was vouched for by `verifyZap`. Until
 * that can be decided no number is shown, rather than a wrong one.
 *
 * None of this belongs to an account, so a switch resets nothing here: receipts that
 * wait for a note which has left the store are dropped soon after.
 */

/** Longer than the pipeline buffers events, so that a note is in the store before the
 *  receipts that came with it are looked at. */
const BATCH_MS = 100;
/** When receipts that can't be decided yet are looked at again. */
const RETRY_MS = [1_000, 5_000, 60_000, 120_000, 300_000];
/** Fewer times when the note itself is missing: then nobody is looking at it. */
const MISSING_NOTE_RETRIES = 2;
/** Most receipts that wait for one note. Per note, because anybody can publish thousands of
 *  made-up ones: a note that is buried in them takes nothing away from the others. */
const MAX_PER_NOTE = 300;

interface Waiting {
  /** Not decided yet. */
  receipts: NostrEvent[];
  /** Who sent them. */
  relays: Set<string>;
  /** Does each get a verdict in its turn? Assumed until the first look. */
  decidable: boolean;
  /** How often they were looked at. */
  looks: number;
}

/** Undecided receipts by zapped note. */
const waiting = new Map<string, Waiting>();
/** Notes whose receipts were dropped undecided, some or all, and the relays that sent
 *  them. They are asked for again there once receipts for the note can be decided. */
const dropped = new LRUCache<string, Set<string>>({ max: 500 });

export function countZap(receipt: NostrEvent, relayUrl: string): void {
  const noteId = receipt.tags.find((t) => t[0] === "e")?.[1];
  if (!noteId) return; // it names a profile or an address: no number is shown for those
  let note = waiting.get(noteId);
  if (!note) {
    note = { receipts: [], relays: new Set(), decidable: true, looks: 0 };
    waiting.set(noteId, note);
    lookAt(noteId, note, BATCH_MS);
  }
  note.relays.add(relayUrl);
  // Those that can be decided are not dropped, or a flood would be downloaded over and over.
  if (note.decidable || note.receipts.length < MAX_PER_NOTE) note.receipts.push(receipt);
  else drop(noteId, note, [receipt]);
}

function lookAt(noteId: string, note: Waiting, ms: number): void {
  setTimeout(() => void judge(noteId, note), ms);
}

function drop(noteId: string, note: Waiting, receipts: NostrEvent[]): void {
  // A note that is not here has nobody to miss them: whoever shows it asks for all of them.
  if (store.getState().events.entities[noteId]) dropped.set(noteId, note.relays);
  forgetSeenEvents(receipts.map((r) => r.id));
}

async function judge(noteId: string, note: Waiting): Promise<void> {
  const look = note.looks++;
  note.decidable = false;
  // Only a zap to the author is a zap on the note, and only the note says who that is.
  const author = store.getState().events.entities[noteId]?.pubkey;
  const zaps: ZapInput[] = [];
  const undecided: NostrEvent[] = [];
  // Those that come in while a provider is asked join the list, and this loop.
  for (const receipt of note.receipts) {
    const verdict = author ? await verifyZap(receipt, author) : "unknown";
    note.decidable = verdict !== "unknown";
    if (verdict === "unknown") undecided.push(receipt);
    else if (verdict) {
      const { receiptId, msat, zapper, comment } = verdict;
      zaps.push({ targetEventId: noteId, receiptId, msat, zapper, comment, createdAt: receipt.created_at });
    }
  }
  if (zaps.length > 0) store.dispatch(addZaps(zaps));

  if (undecided.length > 0 && look < (author ? RETRY_MS.length : MISSING_NOTE_RETRIES)) {
    note.receipts = undecided.splice(0, MAX_PER_NOTE);
    note.decidable = false;
    if (undecided.length > 0) drop(noteId, note, undecided);
    lookAt(noteId, note, RETRY_MS[look]);
    return;
  }
  waiting.delete(noteId);
  if (undecided.length > 0) drop(noteId, note, undecided); // given up
  else if (author) void askAgain(noteId, author);
}

/** Ask for the receipts of a note once more if some were dropped: for those of the author's
 *  provider. A relay returns the newest 500, which could all be made up otherwise. */
async function askAgain(noteId: string, author: string): Promise<void> {
  const key = dropped.has(noteId) ? await providerKey(author) : undefined;
  if (key === undefined) return;
  // An event can also come from inside another one, and a relay may be gone by now.
  const relayUrls = [...(dropped.get(noteId) ?? [])].filter((url) => relayManager.isConnected(url));
  if (relayUrls.length === 0) return;
  dropped.delete(noteId);
  if (!key) return; // none of them can be true
  void subscriptionManager.subscribeOnce({
    filters: [{ kinds: [EVENT_KINDS.ZAP_RECEIPT], "#e": [noteId], authors: [key] }],
    relayUrls,
    priority: "lookup",
  });
}
