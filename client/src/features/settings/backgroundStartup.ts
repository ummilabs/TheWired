/**
 * Keeps the desktop app's native close handler informed, for as long as the
 * app runs. Loaded by `App` after the first paint: none of this is needed to
 * draw anything, so it stays out of the startup bundle.
 *
 * The app can keep running after its window is closed, and a live microphone
 * with no window on screen is the risk in that. So besides the person's
 * setting, the native side is told whenever a call or voice channel is live,
 * and asks before hiding the window. When the answer is "end it", the request
 * arrives here: every session is ended the same way an account change ends
 * them (graceful hang-up, then a hard stop), and the outcome is reported
 * back. The window is only hidden once that report says nothing is live.
 */
import { store } from "@/store";
import {
  endMediaSessionsForAccountChange,
  selectActiveMediaSession,
} from "@/features/calling/accountChangeMedia";
import {
  applyStoredKeepRunningInBackground,
  onEndLiveSessionRequest,
  reportLiveSession,
  type LiveSessionKind,
} from "./backgroundMode";

function liveSession(): LiveSessionKind | null {
  const session = selectActiveMediaSession(store.getState());
  if (!session) return null;
  return session.kind === "call" ? "call" : "voice";
}

let stop: (() => void) | null = null;

/**
 * Starts once and runs for as long as the app does; React may run the effect
 * that calls this more than once. Returns a function that stops it.
 */
export function startBackgroundMode(): () => void {
  if (stop) return stop;

  void applyStoredKeepRunningInBackground();

  let reported: LiveSessionKind | null | undefined;
  const report = (always = false) => {
    const kind = liveSession();
    if (!always && kind === reported) return;
    reported = kind;
    void reportLiveSession(kind);
  };
  report();
  const unsubscribe = store.subscribe(() => report());

  const stopListening = onEndLiveSessionRequest(() => {
    void endMediaSessionsForAccountChange()
      .catch(() => {})
      // Reported even when nothing changed: this is the answer the native
      // side is waiting for.
      .finally(() => report(true));
  });

  stop = () => {
    unsubscribe();
    stopListening();
    stop = null;
  };
  return stop;
}
