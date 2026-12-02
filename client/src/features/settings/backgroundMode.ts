/**
 * "Keep running in the background" (Settings → App): closing the window
 * leaves the desktop app running, and quitting is a separate, explicit act.
 *
 * The choice is stored with the other app settings, but the native side acts
 * on it: closing the window is handled in Rust (`src-tauri/src/background.rs`)
 * so that a page that has hung can never leave a window that will not close.
 * Rust only knows what this module tells it:
 *
 * - the setting, sent once at startup and again on every change. Until it
 *   arrives, closing the window ends the app.
 * - whether a call or voice channel is live. Closing the window then asks
 *   first, in a native dialog, and "end the call" comes back here as an event.
 *
 * This module is part of the startup bundle: the wording shown in Settings
 * lives in `backgroundCopy.ts`.
 */
import { isTauri } from "@/lib/platform";
import { loadSettings } from "./appSettingsStore";

/** The desktop app only; in a browser a closed tab is simply closed. */
export const canKeepRunningInBackground: boolean = isTauri;

async function tell(command: string, args: Record<string, unknown>): Promise<unknown> {
  if (!canKeepRunningInBackground) return undefined;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke(command, args);
  } catch (err) {
    console.warn("[background]", command, err);
    return undefined;
  }
}

/**
 * Tells the native close handler what the person chose. Answers whether
 * closing the window now keeps the app running: false when it was turned off,
 * and when it was turned on but the native side cannot honour it (no tray to
 * come back from, or a macOS too old to keep a hidden window awake).
 */
export async function applyKeepRunningInBackground(enabled: boolean): Promise<boolean> {
  return (await tell("background_set_keep_running", { enabled })) === true;
}

/** Startup: hand the stored choice to the native close handler. */
export function applyStoredKeepRunningInBackground(): Promise<boolean> {
  return applyKeepRunningInBackground(loadSettings().keepRunningInBackground);
}

/** What is live right now, as far as closing the window is concerned. */
export type LiveSessionKind = "call" | "voice";

/**
 * Tells the native close handler whether a call or voice channel is live.
 * Also the acknowledgement it waits for after `onEndLiveSessionRequest`: the
 * window is hidden when this reports `null`.
 */
export async function reportLiveSession(kind: LiveSessionKind | null): Promise<void> {
  await tell("background_set_live_session", { kind });
}

/** Keep in step with `END_LIVE_SESSION_EVENT` in `src-tauri/src/background.rs`. */
const END_LIVE_SESSION_EVENT = "background:end-live-session";

/**
 * Calls `onRequest` when the person, asked what to do with a live call as the
 * window closes, chose to end it. Returns a function that stops listening.
 */
export function onEndLiveSessionRequest(onRequest: () => void): () => void {
  if (!canKeepRunningInBackground) return () => {};
  let stopped = false;
  let unlisten: (() => void) | undefined;
  void import("@tauri-apps/api/event")
    .then(({ listen }) => listen(END_LIVE_SESSION_EVENT, () => onRequest()))
    .then((stop) => {
      if (stopped) stop();
      else unlisten = stop;
    })
    .catch((err) => console.warn("[background]", err));
  return () => {
    stopped = true;
    unlisten?.();
  };
}
