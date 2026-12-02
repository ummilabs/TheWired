/**
 * "Keep running in the background" (Settings → App): closing the window
 * leaves the desktop app running, and quitting is a separate, explicit act.
 *
 * The choice is stored with the other app settings, but the native side acts
 * on it: closing the window is handled in Rust (`src-tauri/src/background.rs`)
 * so that a page that has hung can never leave a window that will not close.
 * Rust only knows what this module last told it, so the stored value is sent
 * once at startup and again on every change. Until it arrives, closing the
 * window ends the app.
 */
import { isMacOS, isTauri } from "@/lib/platform";
import { loadSettings } from "./appSettingsStore";

/**
 * Only where a closed window can be brought back: on macOS, from the Dock.
 * Windows and Linux need a tray icon first.
 */
export const canKeepRunningInBackground: boolean = isTauri && isMacOS;

export async function applyKeepRunningInBackground(enabled: boolean): Promise<void> {
  if (!canKeepRunningInBackground) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("background_set_keep_running", { enabled });
  } catch (err) {
    console.warn("[background] could not apply the keep-running setting:", err);
  }
}

/** Startup: hand the stored choice to the native close handler. */
export function applyStoredKeepRunningInBackground(): Promise<void> {
  return applyKeepRunningInBackground(loadSettings().keepRunningInBackground);
}
