/**
 * Storage for the Settings → App toggles. Kept apart from `AppSettingsTab` so
 * startup code can read a preference (auto-updates) without importing the
 * settings UI.
 */
import { isMacOS, isTauri, isWindows } from "@/lib/platform";

const STORAGE_KEY = "thewired_app_settings";

export interface AppSettings {
  sidebarDefaultExpanded: boolean;
  memberListDefaultVisible: boolean;
  autoUpdates: boolean;
  developerMode: boolean;
  /** Desktop: closing the window leaves the app running (see `backgroundMode.ts`). */
  keepRunningInBackground: boolean;
}

const defaults: AppSettings = {
  sidebarDefaultExpanded: true,
  memberListDefaultVisible: true,
  autoUpdates: true,
  developerMode: false,
  // On where a closed window has an obvious way back: the Dock on macOS, the
  // tray on Windows. Opt-in on Linux, where some desktops show no tray.
  keepRunningInBackground: isTauri && (isMacOS || isWindows),
};

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    return { ...defaults, ...JSON.parse(raw) };
  } catch {
    return defaults;
  }
}

export function saveSettings(settings: AppSettings) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

/** Read whether auto-updates are enabled (for use outside settings UI) */
export function getAutoUpdatesEnabled(): boolean {
  return loadSettings().autoUpdates;
}
