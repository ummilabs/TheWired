import type { NostrEvent } from "@/types/nostr";
import { store } from "@/store";
import { addZaps, type ZapInput } from "@/store/slices/zapsSlice";
import { forgetSeenEvents } from "@/lib/nostr/forgetSeen";
import { verifyZap } from "./verifiedZap";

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
const MISSING_NOTE_TRIES = 2;
/** Most receipts that wait at once. */
const MAX_WAITING = 2_000;

/** Undecided receipts by zapped note. */
const waiting = new Map<string, { receipts: NostrEvent[]; tries: number }>();
let held = 0;

export function countZap(receipt: NostrEvent): void {
  const noteId = receipt.tags.find((t) => t[0] === "e")?.[1];
  if (!noteId) return; // it names a profile or an address: no number is shown for those
  if (held >= MAX_WAITING) {
    forgetSeenEvents([receipt.id]);
    return;
  }
  held++;
  wait(noteId, [receipt], 0, BATCH_MS);
}

function wait(noteId: string, receipts: NostrEvent[], tries: number, ms: number): void {
  const note = waiting.get(noteId);
  if (note) {
    note.receipts.push(...receipts);
    note.tries = Math.max(note.tries, tries);
    return;
  }
  waiting.set(noteId, { receipts, tries });
  setTimeout(() => void judge(noteId), ms);
}

async function judge(noteId: string): Promise<void> {
  const note = waiting.get(noteId);
  if (!note) return;
  waiting.delete(noteId);

  // Only a zap to the author is a zap on the note, and only the note says who that is.
  const author = store.getState().events.entities[noteId]?.pubkey;
  const zaps: ZapInput[] = [];
  const undecided: NostrEvent[] = [];
  for (const receipt of note.receipts) {
    const verdict = author ? await verifyZap(receipt, author) : "unknown";
    if (verdict === "unknown") undecided.push(receipt);
    else if (verdict) {
      const { receiptId, msat, zapper, comment } = verdict;
      zaps.push({ targetEventId: noteId, receiptId, msat, zapper, comment, createdAt: receipt.created_at });
    }
  }
  if (zaps.length > 0) store.dispatch(addZaps(zaps));

  held -= note.receipts.length - undecided.length;
  if (undecided.length === 0) return;
  if (note.tries < (author ? RETRY_MS.length : MISSING_NOTE_TRIES)) {
    wait(noteId, undecided, note.tries + 1, RETRY_MS[note.tries]);
    return;
  }
  // Given up. Whoever asks for the note's zaps later gets them delivered again.
  held -= undecided.length;
  forgetSeenEvents(undecided.map((r) => r.id));
}
