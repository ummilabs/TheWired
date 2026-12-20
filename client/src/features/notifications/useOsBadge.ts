import { useEffect } from "react";
import { useAppSelector } from "@/store/hooks";
import { useAttention } from "./useNotifications";
import { setOsBadge } from "./osBadge";

/**
 * Keeps the dock / taskbar icon showing what the bell shows (a count for
 * loud notifications, a dot for quiet ones), and takes it away when
 * notifications are switched off or the shell unmounts (logout).
 */
export function useOsBadge(): void {
  const attention = useAttention();
  const enabled = useAppSelector((s) => s.notifications.preferences.enabled);
  const count = enabled ? attention.count : 0;
  const quiet = enabled && attention.quiet;

  useEffect(() => {
    void setOsBadge({ count, quiet });
  }, [count, quiet]);

  useEffect(
    () => () => {
      void setOsBadge({ count: 0, quiet: false });
    },
    [],
  );
}
