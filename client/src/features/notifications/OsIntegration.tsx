import { LinkOpener } from "@/features/links/LinkOpener";
import { useOsBadge } from "./useOsBadge";
import { useOsNotificationClicks } from "./useOsNotificationClicks";

/**
 * The shell's ties to the operating system: the unread badge on the dock /
 * taskbar icon, click-through from an OS notification, and links clicked in
 * another program. Shows nothing but the question such a link may ask.
 *
 * Loaded as its own chunk by `Layout`, so this and the OS layer it pulls in
 * (`osNotify.ts`, `osBadge.ts`, `openedLinks.ts`) stay out of the startup
 * bundle.
 */
export function OsIntegration() {
  useOsBadge();
  useOsNotificationClicks();
  return <LinkOpener />;
}
