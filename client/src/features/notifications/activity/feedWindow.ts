/**
 * The window the activity feed opened for this session. Shared by the feed
 * (which opens it) and the evaluator (which reads it), so an event the
 * evaluator sees is judged against the same times the relays were asked for.
 */
export interface FeedWindow {
  pubkey: string;
  /** Unix seconds: older events are not activity to tell anyone about. */
  floor: number;
  /** Unix seconds the session started. Older events are caught up on
   *  silently (listed, no toast or system notification); newer ones are live. */
  liveFrom: number;
  /** No activity was ever taken in on this device: what is caught up on is
   *  listed as already read. */
  firstRun: boolean;
  /** Relays have sent everything before `liveFrom`. Until then the account's
   *  activity mark stays where it was, so nothing in between can be skipped. */
  caughtUp?: boolean;
}

let current: FeedWindow | null = null;

export function openFeedWindow(w: FeedWindow): void {
  current = w;
}

/** The window for `pubkey`, or null when no feed runs for that account. */
export function feedWindowFor(pubkey: string): FeedWindow | null {
  return current && current.pubkey === pubkey ? current : null;
}

export function markFeedCaughtUp(pubkey: string): void {
  if (current?.pubkey === pubkey) current = { ...current, caughtUp: true };
}

export function closeFeedWindow(pubkey: string): void {
  if (current?.pubkey === pubkey) current = null;
}
