import { useSyncExternalStore } from "react";
import { loadSettings, subscribeSettings, type AppSettings } from "./appSettingsStore";

/** One Settings → App preference, followed as it changes. */
export function useAppSetting<K extends keyof AppSettings>(key: K): AppSettings[K] {
  return useSyncExternalStore(subscribeSettings, () => loadSettings()[key]);
}
