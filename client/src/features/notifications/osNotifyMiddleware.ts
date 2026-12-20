import type { Middleware } from "@reduxjs/toolkit";
import {
  addNotification,
  type InAppNotification,
  type NotificationPreferences,
} from "@/store/slices/notificationSlice";

interface NotificationsState {
  notifications: {
    notifications: InAppNotification[];
    preferences: NotificationPreferences;
  };
}

/** A banner or a sound is wanted: notifications on, Do Not Disturb off, and
 *  system notifications or Sound switched on. */
function wantsOsNotifications(prefs: NotificationPreferences): boolean {
  if (!prefs.enabled || !(prefs.browserNotifications || prefs.sound)) return false;
  if (prefs.dnd && (!prefs.dndUntil || prefs.dndUntil > Date.now())) return false;
  return true;
}

/**
 * The one place an OS notification is raised.
 *
 * It fires when `addNotification` really changes the list: a new entry, or
 * one more event folded into a group (never a repeat of something listed or
 * dismissed), unless the notification is silent (caught up on at sign-in, a
 * reaction) or feedback on the person's own action, and only while they have
 * system notifications (or Sound) on and Do Not Disturb off. Raising it
 * here, not at each call site or in the toast, keeps it to one per
 * notification and behind the preferences. Whether a banner shows, how often,
 * how loud and in what words is `osNotify.ts`'s business.
 */
export const osNotifyMiddleware: Middleware<object, NotificationsState> =
  (storeApi) => (next) => (action) => {
    if (!addNotification.match(action)) return next(action);

    const before = storeApi.getState().notifications.notifications;
    const result = next(action);
    const state = storeApi.getState();
    const after = state.notifications.notifications;

    // Unchanged list: a repeat or a dismissed one.
    if (after === before) return result;
    const { silent, ephemeral } = action.payload;
    if (silent || ephemeral || !wantsOsNotifications(state.notifications.preferences)) return result;

    // A new or folded entry is always the newest, at the end.
    const entry = after[after.length - 1];
    if (!entry) return result;
    // Loaded on first use: the OS layer is not part of the startup bundle.
    void import("./osNotify")
      .then((os) => os.showOsNotification(entry, state.notifications.preferences))
      .catch(() => {});
    return result;
  };
