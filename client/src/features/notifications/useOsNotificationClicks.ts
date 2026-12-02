import { useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { store } from "@/store";
import { useAppDispatch } from "@/store/hooks";
import { markNotificationRead } from "@/store/slices/notificationSlice";
import { navigateToNotification } from "./navigateToNotification";
import { onOsNotificationClick } from "./osNotify";

/**
 * Opens what an OS notification is about when the person clicks it: the DM,
 * the channel, the profile or the track, exactly as a click in the bell does.
 * A notification the bell no longer lists only brings the window forward.
 */
export function useOsNotificationClicks(): void {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  // Listening must not stop and start with every route change: a notification
  // shown while nothing listens never reports its click.
  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  useEffect(
    () =>
      onOsNotificationClick((id) => {
        const notification = store.getState().notifications.notifications.find((n) => n.id === id);
        if (!notification) return;
        if (!notification.read) dispatch(markNotificationRead(id));
        navigateToNotification(notification, navigateRef.current, dispatch);
      }),
    [dispatch],
  );
}
