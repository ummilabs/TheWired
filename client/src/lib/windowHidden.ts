/**
 * Calls `onHidden` each time the app's window goes out of sight: minimised,
 * covered by another window, or closed while the desktop app keeps running in
 * the background.
 *
 * For work that used to wait for `beforeunload`. A desktop window that is
 * closed to the background never unloads its page, and the app may be quit
 * from there without the page hearing about it, so anything that must not be
 * lost is written when the window disappears. It fires often (every switch to
 * another app), so `onHidden` should do nothing when nothing is pending.
 */
export function onWindowHidden(onHidden: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") onHidden();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  return () => document.removeEventListener("visibilitychange", onVisibilityChange);
}
