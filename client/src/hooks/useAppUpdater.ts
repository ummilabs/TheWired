import { useState, useEffect, useCallback, useRef } from "react";

const isTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

type UpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "up-to-date"
  | "error";

/** What `app_update_check` answers when there is an update (`src-tauri/src/app_update.rs`). */
interface AvailableUpdate {
  version: string;
  failedBefore: string | null;
  installUnasked: boolean;
}

/** Download progress from `app_update_install`, as the updater plugin reports it. */
type InstallEvent =
  | { event: "Started"; data: { contentLength?: number | null } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

interface UpdateState {
  status: UpdateStatus;
  version: string | null;
  error: string | null;
  progress: number | null;
  /** Why installing this version failed on this computer before, if it did. */
  failedBefore: string | null;
  /** False while that failure is recent: the update is then installed only when asked. */
  installUnasked: boolean;
  /**
   * The update arrived and could not be installed: the updater's check refused
   * the downloaded file, or the install itself failed. Not an error of finding
   * or downloading it.
   */
  installFailed: boolean;
}

/**
 * Whether the automatic update at startup puts its screen in front of the app.
 * An update that arrived and could not be installed is said, once: a
 * downloaded file the updater's check refused, or an install that failed.
 * Failing to find or download one is not: the next start tries again. Nor is
 * a version that failed to install here lately: it waits in Settings → App.
 */
export function updateScreenIsDue(
  update: Pick<UpdateState, "status" | "installUnasked" | "installFailed">,
): boolean {
  const { status } = update;
  return (
    (status === "available" && update.installUnasked) ||
    status === "downloading" ||
    status === "ready" ||
    (status === "error" && update.installFailed)
  );
}

export function useAppUpdater(checkOnMount = true, autoDownload = false) {
  const [state, setState] = useState<UpdateState>({
    status: "idle",
    version: null,
    error: null,
    progress: null,
    failedBefore: null,
    installUnasked: true,
    installFailed: false,
  });
  const autoDownloadTriggered = useRef(false);

  const checkForUpdate = useCallback(async () => {
    if (!isTauri) return;

    setState((s) => ({ ...s, status: "checking", error: null, installFailed: false }));

    try {
      // The app's own check, not the plugin's: on Windows the app reads its
      // own entry of the release list, and the check also says whether this
      // version already failed to install here.
      const { invoke } = await import("@tauri-apps/api/core");
      const update = await invoke<AvailableUpdate | null>("app_update_check");

      if (update) {
        setState((s) => ({ ...s, status: "available", ...update }));
      } else {
        setState((s) => ({ ...s, status: "up-to-date" }));
      }
    } catch (err) {
      setState((s) => ({
        ...s,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, []);

  const downloadAndInstall = useCallback(async () => {
    if (!isTauri) return;

    setState((s) => ({ ...s, status: "downloading", progress: 0, installFailed: false }));

    try {
      let totalLength = 0;
      let downloaded = 0;

      // The app's own install (`src-tauri/src/app_update.rs`), not the
      // plugin's: on Windows that one hides the app before it starts the
      // installer, and leaves it running unseen, holding the app's port, when
      // the installer cannot start.
      const { invoke, Channel } = await import("@tauri-apps/api/core");
      const onEvent = new Channel<InstallEvent>();
      onEvent.onmessage = (event) => {
        if (event.event === "Started" && event.data.contentLength) {
          totalLength = event.data.contentLength;
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          if (totalLength > 0) {
            setState((s) => ({
              ...s,
              progress: Math.round((downloaded / totalLength) * 100),
            }));
          }
        } else if (event.event === "Finished") {
          // The download is done, the install is not: the update is unpacked
          // and put in place after this event. Restarting now would kill that
          // half way, and the app would come back as the old version.
          setState((s) => ({ ...s, progress: 100 }));
        }
      };

      // On Windows a successful install ends the app here: the installer
      // starts the new version.
      const installed = await invoke<string | null>("app_update_install", { onEvent });
      if (installed === null) {
        setState((s) => ({ ...s, status: "up-to-date", progress: null }));
        return;
      }

      // Only now is the new version in place.
      setState((s) => ({ ...s, status: "ready", version: installed, progress: 100 }));
    } catch (err) {
      // The command rejects with where it stopped and why; a call that was
      // refused before it ran rejects with a string. "install" is everything
      // from the downloaded file on (its check included): the app has put it
      // on record, and it is said.
      const failure = err as { stage?: string; message?: string } | null;
      setState((s) => ({
        ...s,
        status: "error",
        error: failure?.message || (typeof err === "string" && err) || "Download failed",
        installFailed: failure?.stage === "install",
      }));
    }
  }, []);

  const relaunch = useCallback(async () => {
    try {
      // The app's own restart (`src-tauri/src/relaunch.rs`), not the process
      // plugin's: on macOS that one starts the new copy while this one is
      // still running, and the Dock then shows the app twice.
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("app_relaunch");
    } catch {
      // Fallback: exit the app
      const { exit } = await import("@tauri-apps/plugin-process");
      await exit(0);
    }
  }, []);

  useEffect(() => {
    if (checkOnMount) {
      checkForUpdate();
    }
  }, [checkOnMount, checkForUpdate]);

  // Auto-download when an update is found and autoDownload is enabled. Not a
  // version that just failed to install here: that one waits to be asked for.
  useEffect(() => {
    if (autoDownload && state.status === "available" && state.installUnasked && !autoDownloadTriggered.current) {
      autoDownloadTriggered.current = true;
      downloadAndInstall();
    }
  }, [autoDownload, state.status, state.installUnasked, downloadAndInstall]);

  // Auto-relaunch when download completes and autoDownload is enabled
  useEffect(() => {
    if (autoDownload && state.status === "ready") {
      const timer = setTimeout(() => relaunch(), 1500);
      return () => clearTimeout(timer);
    }
  }, [autoDownload, state.status, relaunch]);

  return { ...state, checkForUpdate, downloadAndInstall, relaunch };
}
