import { store } from "@/store";
import { restoreNotificationState, type NotificationPreferences, type SpaceMute, type ChannelNotifMode, type SpaceNotifSettings, type InAppNotification, type WatchEntry, type WatchEdit, type SpacePostMemory } from "@/store/slices/notificationSlice";
import { saveUserState, getUserState } from "@/lib/db/userStateStore";

const PREFS_KEY = "notification_preferences";
const STATE_KEY = "notification_unread_state";
const NOTIFS_KEY = "notification_items";
const DEBOUNCE_MS = 5_000;

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

interface PersistedUnreadState {
  spaceUnread: Record<string, number>;
  channelUnread: Record<string, number>;
  spaceMentions: Record<string, number>;
  channelMentions: Record<string, number>;
  lastReadTimestamps: Record<string, number>;
  spaceMutes: Record<string, SpaceMute>;
  channelNotifSettings: Record<string, ChannelNotifMode>;
  spaceNotifSettings: Record<string, SpaceNotifSettings>;
  /** Unix seconds activity was taken in up to (absent on older saves). */
  activitySeenAt?: number;
  /** People subscribed to, and the list's last-writer stamp. */
  watched?: Record<string, WatchEntry>;
  watchedAt?: number;
  watchedEdits?: Record<string, WatchEdit>;
  watchedBase?: number;
  /** Threads followed (signed stamps) and the record's floor. */
  threadSubs?: Record<string, number>;
  threadSubsFloor?: number;
  releasesSeen?: Record<string, true>;
  spacePostsSeen?: Record<string, SpacePostMemory>;
}

// ── Preferences (IndexedDB via userStateStore for per-account isolation) ──────

export async function loadPreferences(): Promise<NotificationPreferences | null> {
  const prefs = await getUserState<NotificationPreferences>(PREFS_KEY);
  return prefs ?? null;
}

export async function savePreferences(prefs: NotificationPreferences): Promise<void> {
  await saveUserState(PREFS_KEY, prefs).catch(() => {});
}

// ── Unread state (IndexedDB via userStateStore) ─────────────────

export async function loadNotificationState(): Promise<void> {
  const [persisted, prefs, savedNotifs] = await Promise.all([
    getUserState<PersistedUnreadState>(STATE_KEY),
    loadPreferences(),
    getUserState<InAppNotification[]>(NOTIFS_KEY),
  ]);

  const payload: Partial<PersistedUnreadState & { preferences: NotificationPreferences; notifications: InAppNotification[] }> = {};

  if (persisted) {
    payload.spaceUnread = persisted.spaceUnread;
    payload.channelUnread = persisted.channelUnread;
    payload.spaceMentions = persisted.spaceMentions;
    payload.channelMentions = persisted.channelMentions;
    payload.lastReadTimestamps = persisted.lastReadTimestamps;
    payload.spaceMutes = persisted.spaceMutes;
    if (persisted.channelNotifSettings)
      (payload as Record<string, unknown>).channelNotifSettings = persisted.channelNotifSettings;
    if (persisted.spaceNotifSettings)
      (payload as Record<string, unknown>).spaceNotifSettings = persisted.spaceNotifSettings;
    if (typeof persisted.activitySeenAt === "number")
      (payload as Record<string, unknown>).activitySeenAt = persisted.activitySeenAt;
    if (typeof persisted.watchedAt === "number") {
      payload.watched = persisted.watched;
      payload.watchedAt = persisted.watchedAt;
    }
    if (persisted.watchedEdits) {
      payload.watchedEdits = persisted.watchedEdits;
      payload.watchedBase = persisted.watchedBase;
    }
    if (persisted.releasesSeen) payload.releasesSeen = persisted.releasesSeen;
    if (persisted.spacePostsSeen) payload.spacePostsSeen = persisted.spacePostsSeen;
    if (persisted.threadSubs) {
      payload.threadSubs = persisted.threadSubs;
      payload.threadSubsFloor = persisted.threadSubsFloor;
    }
  }

  if (prefs) {
    payload.preferences = prefs;
  }

  const savedDismissed = await getUserState<string[]>("notification_dismissed_ids");

  if (savedNotifs?.length) {
    // Treat all persisted notifications as already-toasted so the toast stack
    // doesn't re-fire them on app open.
    payload.notifications = savedNotifs.map((n) =>
      n.toastShown ? n : { ...n, toastShown: true },
    );
  }
  if (savedDismissed?.length) {
    (payload as Record<string, unknown>).dismissedNotifIds = savedDismissed;
  }

  if (Object.keys(payload).length > 0) {
    store.dispatch(restoreNotificationState(payload));
  }
}

/** Cancel any pending debounced save (used during account switch) */
export function cancelPendingSave(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

/** Debounced save of unread state to IndexedDB */
export function scheduleSaveNotificationState(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    saveNotificationStateToDB();
  }, DEBOUNCE_MS);
}

function saveNotificationStateToDB(): void {
  const state = store.getState().notifications;
  const persisted: PersistedUnreadState = {
    spaceUnread: state.spaceUnread,
    channelUnread: state.channelUnread,
    spaceMentions: state.spaceMentions,
    channelMentions: state.channelMentions,
    lastReadTimestamps: state.lastReadTimestamps,
    spaceMutes: state.spaceMutes,
    channelNotifSettings: state.channelNotifSettings,
    spaceNotifSettings: state.spaceNotifSettings,
    activitySeenAt: state.activitySeenAt,
    watched: state.watched,
    watchedAt: state.watchedAt,
    watchedEdits: state.watchedEdits,
    watchedBase: state.watchedBase,
    threadSubs: state.threadSubs,
    threadSubsFloor: state.threadSubsFloor,
    releasesSeen: state.releasesSeen,
    spacePostsSeen: state.spacePostsSeen,
  };
  saveUserState(STATE_KEY, persisted).catch(() => {});
  savePreferences(state.preferences);
  // Persist notification items + dismissed IDs so state survives restart
  // Feedback about the person's own action (a zap sent) is never kept.
  saveUserState(NOTIFS_KEY, state.notifications.filter((n) => !n.ephemeral)).catch(() => {});
  saveUserState("notification_dismissed_ids", state.dismissedNotifIds).catch(() => {});
}

/** Immediately flush any pending debounced save (used on app close / account switch) */
export function flushPendingSave(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  saveNotificationStateToDB();
}

/** Write a save that is still waiting on its debounce; do nothing otherwise.
 *  For moments that come often, like the window going out of sight. */
export function flushIfPending(): void {
  if (debounceTimer) flushPendingSave();
}

/** Subscribe to Redux store changes and auto-persist */
export function startNotificationPersistence(): () => void {
  // Every persisted part, by reference: Redux replaces a part whenever it
  // changes, so a moved read mark, a count that went 3 → 1 or a preference
  // edit is caught, not only a key added or removed.
  const persistedParts = (s: ReturnType<typeof store.getState>["notifications"]) => [
    s.spaceUnread,
    s.channelUnread,
    s.spaceMentions,
    s.channelMentions,
    s.lastReadTimestamps,
    s.spaceMutes,
    s.channelNotifSettings,
    s.spaceNotifSettings,
    s.preferences,
    s.notifications,
    s.dismissedNotifIds,
    s.activitySeenAt,
    s.watched,
    s.watchedEdits,
    s.threadSubs,
    s.releasesSeen,
    s.spacePostsSeen,
  ];
  let last = persistedParts(store.getState().notifications);

  const unsubscribe = store.subscribe(() => {
    const next = persistedParts(store.getState().notifications);
    if (next.every((part, i) => part === last[i])) return;
    last = next;
    scheduleSaveNotificationState();
  });

  // Flush pending save on app close to prevent debounce loss
  const handleBeforeUnload = () => flushPendingSave();
  window.addEventListener("beforeunload", handleBeforeUnload);

  return () => {
    unsubscribe();
    window.removeEventListener("beforeunload", handleBeforeUnload);
  };
}
