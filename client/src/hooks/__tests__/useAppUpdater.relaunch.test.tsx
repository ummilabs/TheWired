/**
 * Restarting after an update goes through the app's own command, not the
 * process plugin. On macOS the plugin's restart starts the new copy while the
 * old one is still running; the Dock ties its pinned icon to the old one, so
 * the app ends up with two icons and the pinned one looks closed.
 *
 * And it waits for the install: the plugin reports the download finished
 * before it unpacks and swaps in the new version, so restarting on that event
 * killed the install half way and the app came back as the old version, to
 * download the update again (found in an end-to-end update run).
 *
 * The install itself goes through the app's own command too, not the updater
 * plugin's: on Windows the plugin hides the app before it starts the
 * installer, and leaves it running unseen, holding the app's port, when the
 * installer cannot start.
 *
 * So does the check: on Windows the app reads its own entry of the release
 * list, and the app's check says whether this version already failed to
 * install on this computer. A version that just failed is not installed
 * again unasked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

type DownloadEvent =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

const h = vi.hoisted(() => {
  // The hook only checks for updates inside the desktop app, which it tells
  // apart when the module loads.
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  return {
    invoke: vi.fn(),
    pluginRelaunch: vi.fn(),
    pluginExit: vi.fn(),
    check: vi.fn(),
  };
});

/** Stands in for the IPC channel the install reports its progress on. */
class FakeChannel<T> {
  onmessage: (message: T) => void = () => {};
}

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke, Channel: FakeChannel }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: h.pluginRelaunch, exit: h.pluginExit }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: h.check }));

import { updateScreenIsDue, useAppUpdater } from "../useAppUpdater";

/** What `app_update_check` answers for an update with nothing on record. */
const FOUND = { version: "9.9.9", failedBefore: null, installUnasked: true };

beforeEach(() => {
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(undefined);
  h.pluginRelaunch.mockReset();
  h.pluginExit.mockReset();
  h.pluginExit.mockResolvedValue(undefined);
  h.check.mockReset();
});

describe("useAppUpdater: restarting the app", () => {
  it("asks the app's own relaunch command", async () => {
    const { result } = renderHook(() => useAppUpdater(false));

    await act(async () => {
      await result.current.relaunch();
    });

    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenCalledWith("app_relaunch");
    expect(h.pluginRelaunch).not.toHaveBeenCalled();
    expect(h.pluginExit).not.toHaveBeenCalled();
  });

  it("exits when the relaunch is refused, so the update still applies on the next start", async () => {
    h.invoke.mockRejectedValue(new Error("not allowed by ACL"));
    const { result } = renderHook(() => useAppUpdater(false));

    await act(async () => {
      await result.current.relaunch();
    });

    expect(h.pluginExit).toHaveBeenCalledWith(0);
    expect(h.pluginRelaunch).not.toHaveBeenCalled();
  });
});

/**
 * A check that finds `found`, and an install that downloads, reports
 * "Finished", and then installs: the install ends when the test calls
 * `finishInstall` (or `failInstall`). Every other command (`app_relaunch`)
 * just answers.
 */
function installThatRunsSlowly(found: typeof FOUND | { version: string; failedBefore: string; installUnasked: boolean } = FOUND) {
  let finishInstall: (version: string | null) => void = () => {};
  let failInstall: (reason: unknown) => void = () => {};
  h.invoke.mockImplementation((command: string, args?: { onEvent: FakeChannel<DownloadEvent> }) => {
    if (command === "app_update_check") return Promise.resolve(found);
    if (command !== "app_update_install") return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const onEvent = args!.onEvent;
      onEvent.onmessage({ event: "Started", data: { contentLength: 100 } });
      onEvent.onmessage({ event: "Progress", data: { chunkLength: 100 } });
      // Download done; the update is now unpacked and swapped in.
      onEvent.onmessage({ event: "Finished" });
      finishInstall = resolve;
      failInstall = reject;
    });
  });
  return {
    finishInstall: (version: string | null = "9.9.9") => finishInstall(version),
    failInstall: (reason: unknown) => failInstall(reason),
  };
}

const commands = () => h.invoke.mock.calls.map(([command]) => command);

describe("useAppUpdater: an automatic update", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("restarts only once the update is installed, not when its download ends", async () => {
    const slow = installThatRunsSlowly();

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(commands()).toContain("app_update_install"));
    await waitFor(() => expect(result.current.progress).toBe(100));

    // Downloaded, still installing: however long that takes, no restart.
    expect(result.current.status).toBe("downloading");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(commands()).not.toContain("app_relaunch");

    await act(async () => {
      slow.finishInstall();
    });
    await waitFor(() => expect(result.current.status).toBe("ready"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(commands()).toContain("app_relaunch");
  });

  it("checks and installs through the app's own commands, never the plugin's", async () => {
    const slow = installThatRunsSlowly();

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(result.current.progress).toBe(100));
    await act(async () => {
      slow.finishInstall();
    });
    await waitFor(() => expect(result.current.status).toBe("ready"));

    expect(h.check).not.toHaveBeenCalled();
    expect(commands().slice(0, 2)).toEqual(["app_update_check", "app_update_install"]);
    expect(h.invoke).toHaveBeenCalledWith(
      "app_update_install",
      expect.objectContaining({ onEvent: expect.any(FakeChannel) }),
    );
  });

  it("does not restart when the install fails, and shows why", async () => {
    const slow = installThatRunsSlowly();

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(result.current.progress).toBe(100));

    // The command rejects with where it stopped and why.
    await act(async () => {
      slow.failInstall({
        stage: "install",
        message: "Windows did not start the installer: Access is denied. (os error 5)",
      });
    });
    await waitFor(() => expect(result.current.status).toBe("error"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(commands()).not.toContain("app_relaunch");
    expect(result.current.error).toBe("Windows did not start the installer: Access is denied. (os error 5)");
    // The install itself failed: the startup screen says so.
    expect(result.current.installFailed).toBe(true);
    expect(updateScreenIsDue(result.current)).toBe(true);
  });

  it("says a downloaded update that failed its check, as it says a failed install", async () => {
    const slow = installThatRunsSlowly();
    const refused =
      "The downloaded update failed its check: it is signed as version 9.9.8, and the release list announced version 9.9.9";

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(result.current.progress).toBe(100));

    // The file arrived and the updater refused it. The app keeps that on
    // record and reports it as it reports a failed install (`download_failure`
    // in `app_update.rs`): without it every start would download the file
    // again and say nothing.
    await act(async () => {
      slow.failInstall({ stage: "install", message: refused });
    });
    await waitFor(() => expect(result.current.status).toBe("error"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(result.current.error).toBe(refused);
    expect(result.current.installFailed).toBe(true);
    expect(updateScreenIsDue(result.current)).toBe(true);
    expect(commands()).not.toContain("app_relaunch");
  });

  it("a download that fails is not an install that failed: startup goes on without a word", async () => {
    const slow = installThatRunsSlowly();

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(commands()).toContain("app_update_install"));
    await act(async () => {
      slow.failInstall({ stage: "fetch", message: "Download request failed with status: 503" });
    });
    await waitFor(() => expect(result.current.status).toBe("error"));

    expect(result.current.error).toBe("Download request failed with status: 503");
    expect(result.current.installFailed).toBe(false);
    expect(updateScreenIsDue(result.current)).toBe(false);
  });

  it("shows the reason of a call that was refused before it ran", async () => {
    const slow = installThatRunsSlowly();

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(commands()).toContain("app_update_install"));
    await act(async () => {
      slow.failInstall("app_update_install not allowed by ACL");
    });
    await waitFor(() => expect(result.current.status).toBe("error"));

    expect(result.current.error).toBe("app_update_install not allowed by ACL");
    expect(result.current.installFailed).toBe(false);
  });

  it("does not install unasked a version that just failed to install here", async () => {
    installThatRunsSlowly({
      version: "9.9.9",
      failedBefore: "Windows did not start the installer: Access is denied. (os error 5)",
      installUnasked: false,
    });

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(result.current.status).toBe("available"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    // No download, no screen in front of the app: it starts as usual.
    expect(commands()).toEqual(["app_update_check"]);
    expect(updateScreenIsDue(result.current)).toBe(false);
    // Settings → App says what happened and can still install it.
    expect(result.current.version).toBe("9.9.9");
    expect(result.current.failedBefore).toBe(
      "Windows did not start the installer: Access is denied. (os error 5)",
    );
    await act(async () => {
      void result.current.downloadAndInstall();
    });
    await waitFor(() => expect(commands()).toContain("app_update_install"));
  });

  it("reports up to date, without restarting, when the update is gone by the time it installs", async () => {
    const slow = installThatRunsSlowly();

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(commands()).toContain("app_update_install"));
    await act(async () => {
      slow.finishInstall(null);
    });
    await waitFor(() => expect(result.current.status).toBe("up-to-date"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(commands()).not.toContain("app_relaunch");
  });
});

describe("the update screen at startup", () => {
  const state = (status: string, more: { installUnasked?: boolean; installFailed?: boolean } = {}) =>
    ({ status, installUnasked: true, installFailed: false, ...more }) as Parameters<typeof updateScreenIsDue>[0];

  it("is up while an update is found, downloaded and installed", () => {
    expect(updateScreenIsDue(state("available"))).toBe(true);
    expect(updateScreenIsDue(state("downloading"))).toBe(true);
    expect(updateScreenIsDue(state("ready"))).toBe(true);
  });

  it("stays away while nothing is known, and when there is nothing to install", () => {
    expect(updateScreenIsDue(state("idle"))).toBe(false);
    expect(updateScreenIsDue(state("checking"))).toBe(false);
    expect(updateScreenIsDue(state("up-to-date"))).toBe(false);
  });

  it("stays away for an update that waits to be asked for", () => {
    expect(updateScreenIsDue(state("available", { installUnasked: false }))).toBe(false);
  });

  it("says an install failed, and nothing about a check or a download that did", () => {
    expect(updateScreenIsDue(state("error", { installFailed: true }))).toBe(true);
    expect(updateScreenIsDue(state("error"))).toBe(false);
  });
});

describe("what the page does not take from a plugin", () => {
  const RAW = import.meta.glob<string>(
    ["../../**/*.{ts,tsx}", "!../../**/__tests__/**", "!../../**/*.test.{ts,tsx}", "!../../**/*.d.ts"],
    { query: "?raw", import: "default", eager: true },
  );
  const FILES = Object.entries(RAW);

  it("sees the app's source", () => {
    expect(FILES.length).toBeGreaterThan(400);
    expect(FILES.some(([path]) => path === "../useAppUpdater.ts")).toBe(true);
  });

  it("no source file uses the updater plugin: the page holds no permission on it", () => {
    const users = FILES.filter(([, text]) => text.includes("@tauri-apps/plugin-updater")).map(([path]) => path);
    expect(users).toEqual([]);
  });

  it("no source file takes `relaunch` from the process plugin", () => {
    // Matches a static or dynamic import of the plugin that names `relaunch`.
    const users = FILES.filter(([, text]) =>
      /\brelaunch\b[^;]*?["']@tauri-apps\/plugin-process["']/.test(text),
    ).map(([path]) => path);
    expect(users).toEqual([]);
  });
});
