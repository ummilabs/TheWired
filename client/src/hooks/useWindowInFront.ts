import { useSyncExternalStore } from "react";
import { windowInFront } from "@/lib/nostr/notificationEvaluator";

function subscribe(onChange: () => void): () => void {
  window.addEventListener("focus", onChange);
  window.addEventListener("blur", onChange);
  document.addEventListener("visibilitychange", onChange);
  return () => {
    window.removeEventListener("focus", onChange);
    window.removeEventListener("blur", onChange);
    document.removeEventListener("visibilitychange", onChange);
  };
}

/** Is the app's window on screen and in front? Asked again on every render,
 *  so it is also right where the browser sends no event (focus moving from an
 *  embedded player to another app). */
export function useWindowInFront(): boolean {
  return useSyncExternalStore(subscribe, windowInFront);
}
