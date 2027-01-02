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
  /** Show posts with a content warning (NIP-36) without covering them. */
  alwaysShowSensitive: boolean;
  /** Off: pictures, videos and embeds in posts wait for a click. */
  autoLoadMedia: boolean;
  /** Desktop: a line under posts in another language that translates them. */
  offerTranslation: boolean;
}

const defaults: AppSettings = {
  sidebarDefaultExpanded: true,
  memberListDefaultVisible: true,
  autoUpdates: true,
  developerMode: false,
  // On where a closed window has an obvious way back: the Dock on macOS, the
  // tray on Windows. Opt-in on Linux, where some desktops show no tray.
  keepRunningInBackground: isTauri && (isMacOS || isWindows),
  alwaysShowSensitive: false,
  autoLoadMedia: true,
  offerTranslation: true,
};

let parsed: { raw: string; settings: AppSettings } | null = null;

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    // Feed rows read this on every render: parse once per stored value.
    if (parsed?.raw !== raw) parsed = { raw, settings: { ...defaults, ...JSON.parse(raw) } };
    return parsed.settings;
  } catch {
    return defaults;
  }
}

const listeners = new Set<() => void>();

/** Hear about changes made here or in another tab. */
export function subscribeSettings(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function saveSettings(settings: AppSettings) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  for (const listener of listeners) listener();
}

/** Read whether auto-updates are enabled (for use outside settings UI) */
export function getAutoUpdatesEnabled(): boolean {
  return loadSettings().autoUpdates;
}
