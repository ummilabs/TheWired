import { store } from "@/store";
import { mergeWatchedRecord, watchedEditsPublished } from "@/store/slices/notificationSlice";
import { updateNotificationPreferences } from "@/lib/api/notifications";
import {
  NOTIFICATIONS_RECORD_D_TAG,
  buildNotificationsBody,
  foldNotificationsRecord,
  parseNotificationsRecord,
  sameBody,
  type NotificationsKnown,
  type NotificationsRecord,
} from "./notificationsRecord";
import { startRecordSync, type RecordAdapter } from "./selfRecordSync";

/**
 * Keeps the list of people I subscribe to in step with my other devices and
 * with the server that sends push notifications.
 *
 * - The list lives in Redux (`notifications.watched`, stamped `watchedAt`);
 *   the profile button edits it there and nothing else.
 * - The shared `thewired:notifications` record is merged the way the other
 *   app merges it (`foldNotificationsRecord`). A newer list there is taken,
 *   with this device's unpublished edits replayed on top; a newer list here
 *   is published over it, every other field of the record kept as merged.
 *   When the copy relays keep lacks part of the merge, the merge goes out.
 * - The engine (`selfRecordSync`) decides when publishing is safe.
 * - After a publish, the server gets the same list (`watchedPubkeys`), so a
 *   phone is pushed the posts of someone subscribed to here.
 */

const SERVER_RETRY_MS = 60_000;

interface Session {
  stop: () => void;
  /** The stamp the server last accepted a list for. */
  serverAt: number;
  serverRetry: ReturnType<typeof setTimeout> | null;
}

let session: Session | null = null;

function outgoing(known: NotificationsKnown | null) {
  const { watched, watchedAt, watchedEdits } = store.getState().notifications;
  const merged = known?.merged ?? null;
  let body: Record<string, unknown>;
  if (watchedAt > (merged?.updatedAt ?? 0)) {
    body = buildNotificationsBody(merged?.raw ?? null, watched, watchedAt);
  } else if (known && !sameBody(known.kept, known.merged.raw)) {
    body = known.merged.raw;
  } else {
    return null;
  }
  const record: NotificationsRecord = { raw: body, updatedAt: (body.updatedAt as number) ?? 0 };
  const edits = { ...watchedEdits };
  return {
    body,
    next: (at: number): NotificationsKnown => ({ merged: record, mergedAt: at, kept: body, keptAt: at }),
    published: (live: () => boolean) => {
      store.dispatch(watchedEditsPublished(edits));
      if (session) void tellServer(session, live);
    },
  };
}

const adapter: RecordAdapter<NotificationsRecord, NotificationsKnown> = {
  dTag: NOTIFICATIONS_RECORD_D_TAG,
  parse: parseNotificationsRecord,
  fold: foldNotificationsRecord,
  apply: (known) =>
    store.dispatch(mergeWatchedRecord({ watched: known.merged.raw.watched, updatedAt: known.merged.updatedAt })),
  outgoing,
  select: (state) => state.notifications.watched,
};

/** Mirror the list to the server that sends push notifications. */
async function tellServer(s: Session, live: () => boolean): Promise<void> {
  const { watched, watchedAt } = store.getState().notifications;
  if (watchedAt <= s.serverAt) return;
  try {
    await updateNotificationPreferences({ watchedPubkeys: Object.keys(watched) });
    if (live()) s.serverAt = Math.max(s.serverAt, watchedAt);
  } catch {
    if (!live() || s.serverRetry) return;
    s.serverRetry = setTimeout(() => {
      s.serverRetry = null;
      if (live() && session === s) void tellServer(s, live);
    }, SERVER_RETRY_MS);
  }
}

/** Start for the signed-in account. Returns the stop function. */
export function startSubscriptionSync(pubkey: string): () => void {
  stopSubscriptionSync();
  if (store.getState().identity.pubkey !== pubkey) return () => {};
  const s: Session = { stop: () => {}, serverAt: 0, serverRetry: null };
  session = s;
  s.stop = startRecordSync(pubkey, adapter);
  return () => {
    if (session === s) stopSubscriptionSync();
  };
}

export function stopSubscriptionSync(): void {
  const s = session;
  if (!s) return;
  session = null;
  s.stop();
  if (s.serverRetry) clearTimeout(s.serverRetry);
}
