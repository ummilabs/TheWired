/**
 * Shared AudioContext + autoplay unlock.
 *
 * Chromium (Windows WebView2) creates every AudioContext in the "suspended"
 * state until `resume()` is called from inside a user gesture. An incoming
 * call ring happens outside any gesture, so a context created on demand
 * synthesizes silence — the "silent ringtone on Windows" bug.
 *
 * `installAudioUnlock()` (called once from main.tsx) resumes a single shared
 * context on the first pointer/keyboard gesture of the session and removes
 * itself once the context is running. Every synthesized sound (ringtone,
 * ringback, join/leave) and the mic level meter go through
 * `holdSharedAudioContext()`.
 *
 * A running context keeps an output stream open on the speaker, even when
 * silent. Left running all session, that is a second stream next to the
 * music for as long as the app is open; on a Mac playing to a HomePod, a
 * second AirPlay stream. So it is suspended once nothing has held it for a
 * few seconds, and resumed by the next hold. The gesture only matters once:
 * after it, a page may resume its audio without one (sticky activation in
 * Chromium; WebKit lifts the restriction for good once a context started, and
 * the desktop WKWebView is configured not to require a gesture at all).
 */

let ctx: AudioContext | null = null;
let installed = false;
/** Uses in progress (a tone playing, a level meter open). */
let holds = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
/** A suspend() was sent and has not settled: `state` still reads "running". */
let suspending = false;
/** How long the context stays up after its last use, so a ring every few
 *  seconds doesn't stop and restart the output between bursts. */
export const SHARED_AUDIO_IDLE_MS = 5_000;

/** The shared context, or null where Web Audio is unavailable (tests). */
export function getSharedAudioContext(): AudioContext | null {
  if (typeof AudioContext === "undefined") return null;
  if (!ctx) ctx = new AudioContext();
  if (ctx.state === "suspended") {
    // Works when called inside a gesture; harmless (rejected/no-op) outside.
    void ctx.resume().catch(() => {});
  }
  return ctx;
}

function scheduleIdleSuspend(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (holds !== 0 || ctx?.state !== "running") return;
    suspending = true;
    void ctx
      .suspend()
      .catch(() => {})
      .finally(() => {
        suspending = false;
      });
  }, SHARED_AUDIO_IDLE_MS);
}

/**
 * Use the shared context (running) until `release()` is called. Release
 * exactly once; a second call does nothing. Null where Web Audio is
 * unavailable.
 */
export function holdSharedAudioContext(): { ctx: AudioContext; release: () => void } | null {
  const c = getSharedAudioContext();
  if (!c) return null;
  // A suspend still in flight reads as "running", so getSharedAudioContext
  // did not resume it, and it would land after this hold began. Queue a
  // resume behind it (the context runs them in order).
  if (suspending) void c.resume().catch(() => {});
  holds++;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  let released = false;
  return {
    ctx: c,
    release: () => {
      if (released) return;
      released = true;
      holds = Math.max(0, holds - 1);
      if (holds === 0) scheduleIdleSuspend();
    },
  };
}

const GESTURE_EVENTS = ["pointerdown", "keydown", "touchstart"] as const;

export function installAudioUnlock(): void {
  if (installed || typeof window === "undefined" || typeof AudioContext === "undefined") return;
  installed = true;

  const remove = () => {
    for (const ev of GESTURE_EVENTS) window.removeEventListener(ev, onGesture, true);
  };
  const onGesture = () => {
    const c = getSharedAudioContext();
    if (!c) {
      remove();
      return;
    }
    c.resume()
      .then(() => {
        if (c.state !== "running") return;
        remove();
        // Unlocked; nothing needs it yet, so don't leave it running.
        if (holds === 0) scheduleIdleSuspend();
      })
      .catch(() => {});
  };
  for (const ev of GESTURE_EVENTS) {
    window.addEventListener(ev, onGesture, { capture: true, passive: true });
  }
}

/** Test hook — drop the shared context so a fresh one is created. */
export function __resetSharedAudioContext(): void {
  ctx = null;
  installed = false;
  holds = 0;
  suspending = false;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}
