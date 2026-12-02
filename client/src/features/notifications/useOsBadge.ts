import { useEffect } from "react";
import { useAppSelector } from "@/store/hooks";
import { useUnreadNotificationCount } from "./useNotifications";
import { setOsBadge } from "./osBadge";

/**
 * Keeps the dock / taskbar badge equal to the bell's unread count, and takes
 * it away when notifications are switched off or the shell unmounts (logout).
 */
export function useOsBadge(): void {
  const unread = useUnreadNotificationCount();
  const enabled = useAppSelector((s) => s.notifications.preferences.enabled);
  const count = enabled ? unread : 0;

  useEffect(() => {
    void setOsBadge(count);
  }, [count]);

  useEffect(
    () => () => {
      void setOsBadge(0);
    },
    [],
  );
}
