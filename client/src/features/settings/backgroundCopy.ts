/**
 * The wording Settings → App shows for "Keep running in the background".
 * Kept apart from `backgroundMode.ts`, which loads at startup.
 */
import { isMacOS, isWindows } from "@/lib/platform";

/** Where a closed window is found again, which is also where the app is quit. */
export type BackgroundPlatform = "macos" | "windows" | "linux";

export const backgroundPlatform: BackgroundPlatform = isMacOS ? "macos" : isWindows ? "windows" : "linux";

const RUNNING = "Closing the window leaves The Wired running, so notifications, calls and a space you host keep working.";

export function backgroundSettingDescription(platform: BackgroundPlatform): string {
  switch (platform) {
    case "macos":
      return `${RUNNING} Quit with ⌘Q.`;
    case "windows":
      return `${RUNNING} Open or quit it from its icon in the system tray.`;
    case "linux":
      return `${RUNNING} Open or quit it from its tray icon. If your desktop shows no tray, start The Wired again to bring the window back.`;
  }
}

/**
 * Shown when the setting was turned on and the native side could not honour
 * it. There is one reason per platform: macOS before 14 cannot keep a hidden
 * window's page running, and the others need a tray icon to come back from.
 */
export function backgroundUnavailableReason(platform: BackgroundPlatform): string {
  return platform === "macos"
    ? "This needs macOS 14 or later. On this version a closed window would stop receiving messages after a few minutes, so closing it quits The Wired."
    : "This desktop has no system tray, so The Wired can't stay in the background here: closing the window quits it.";
}
