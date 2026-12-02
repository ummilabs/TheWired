import { useOsBadge } from "./useOsBadge";
import { useOsNotificationClicks } from "./useOsNotificationClicks";

/**
 * The shell's ties to the operating system's notification surfaces: the
 * unread badge on the dock / taskbar icon and click-through from an OS
 * notification. Renders nothing.
 *
 * Loaded as its own chunk by `Layout`, so this and the OS layer it pulls in
 * (`osNotify.ts`, `osBadge.ts`) stay out of the startup bundle.
 */
export function OsIntegration() {
  useOsBadge();
  useOsNotificationClicks();
  return null;
}
