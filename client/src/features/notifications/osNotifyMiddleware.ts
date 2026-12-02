import type { Middleware } from "@reduxjs/toolkit";
import { addNotification, type NotificationPreferences } from "@/store/slices/notificationSlice";

interface NotificationsState {
  notifications: {
    notifications: { id: string }[];
    preferences: NotificationPreferences;
  };
}

function isListed(state: NotificationsState, id: string): boolean {
  return state.notifications.notifications.some((n) => n.id === id);
}

function wantsOsNotifications(prefs: NotificationPreferences): boolean {
  if (!prefs.enabled || !prefs.browserNotifications) return false;
  if (prefs.dnd && (!prefs.dndUntil || prefs.dndUntil > Date.now())) return false;
  return true;
}

/**
 * The one place an OS notification is raised.
 *
 * It fires when `addNotification` really adds an entry (not a repeat of one
 * already listed, not one the person dismissed earlier) and they have turned
 * system notifications on. Raising it here, not at each call site or in the
 * toast, is what keeps it to one per notification and behind the preference.
 */
export const osNotifyMiddleware: Middleware<object, NotificationsState> =
  (storeApi) => (next) => (action) => {
    if (!addNotification.match(action)) return next(action);

    const { id, title, body } = action.payload;
    const wasListed = isListed(storeApi.getState(), id);
    const result = next(action);
    const state = storeApi.getState();

    if (!wasListed && isListed(state, id) && wantsOsNotifications(state.notifications.preferences)) {
      // Loaded on first use: the OS layer is not part of the startup bundle.
      void import("./osNotify")
        .then((os) => os.showOsNotification({ id, title, body }))
        .catch(() => {});
    }
    return result;
  };
