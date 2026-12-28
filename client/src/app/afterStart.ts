import { startDraftStorage } from "@/features/drafts/draftStorage";
import { startBackgroundMode } from "@/features/settings/backgroundStartup";
import { startUpkeep } from "@/lib/db/eviction";
import { isTauri } from "@/lib/platform";

/**
 * What runs for as long as the app does and draws nothing. `App` loads this
 * after the first paint, so none of it is in the startup bundle.
 */
export function afterStart(): void {
  startDraftStorage();
  startUpkeep();
  if (!isTauri) return;
  // The native close handler only knows the "keep running in the background"
  // setting, and whether a call is live, once it has been told.
  startBackgroundMode();
  // A webview may delete an origin's data when the disk runs low, unless asked
  // not to. In a browser this can raise a prompt, so there it is a button
  // (Settings → Storage).
  void navigator.storage?.persist?.().catch(() => {});
}
