/**
 * When our own code last started (or restarted) microphone capture.
 *
 * On macOS, capture with echo cancellation runs through Apple's voice
 * processing, which can make the WebView pause other media playing in the
 * page. The music player may undo that one pause. Any other pause it did not
 * ask for, above all the one that follows an output device going away (AirPods
 * disconnecting, after which the system plays on the Mac's speakers), is a
 * stop, as in every other player. This is how it tells them apart.
 *
 * No imports on purpose: the startup music engine and the lazy call layer
 * both use it.
 */

/** How long after a capture start a pause is still put down to it. */
export const MIC_START_WINDOW_MS = 5_000;

let startedAt = Number.NEGATIVE_INFINITY;

/** Call just before our code starts or restarts the mic. */
export function noteMicCaptureStart(): void {
  startedAt = Date.now();
}

/** A capture started within the window (does not use it up). */
export function hasRecentMicCaptureStart(): boolean {
  return Date.now() - startedAt <= MIC_START_WINDOW_MS;
}

/** Like `hasRecentMicCaptureStart`, but uses it up: one undo per start. */
export function takeRecentMicCaptureStart(): boolean {
  if (!hasRecentMicCaptureStart()) return false;
  startedAt = Number.NEGATIVE_INFINITY;
  return true;
}

/** Test hook. */
export function __resetMicCaptureForTests(): void {
  startedAt = Number.NEGATIVE_INFINITY;
}
