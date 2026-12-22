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

import { useAppUpdater } from "../useAppUpdater";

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
 * An install that downloads, reports "Finished", and then installs: the
 * install ends when the test calls `finishInstall` (or `failInstall`).
 * Every other command (`app_relaunch`) just answers.
 */
function installThatRunsSlowly() {
  let finishInstall: (version: string | null) => void = () => {};
  let failInstall: (reason: unknown) => void = () => {};
  h.invoke.mockImplementation((command: string, args?: { onEvent: FakeChannel<DownloadEvent> }) => {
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
    h.check.mockResolvedValue({ version: "9.9.9" });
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

  it("installs through the app's own command, never the plugin's", async () => {
    const pluginInstall = vi.fn();
    h.check.mockResolvedValue({ version: "9.9.9", downloadAndInstall: pluginInstall, install: pluginInstall });
    const slow = installThatRunsSlowly();

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(result.current.progress).toBe(100));
    await act(async () => {
      slow.finishInstall();
    });
    await waitFor(() => expect(result.current.status).toBe("ready"));

    expect(pluginInstall).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledWith(
      "app_update_install",
      expect.objectContaining({ onEvent: expect.any(FakeChannel) }),
    );
  });

  it("does not restart when the install fails, and shows why", async () => {
    h.check.mockResolvedValue({ version: "9.9.9" });
    const slow = installThatRunsSlowly();

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(result.current.progress).toBe(100));

    // The command rejects with the reason as a string.
    await act(async () => {
      slow.failInstall("failed to run the installer: Access is denied. (os error 5)");
    });
    await waitFor(() => expect(result.current.status).toBe("error"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(commands()).not.toContain("app_relaunch");
    expect(result.current.error).toBe("failed to run the installer: Access is denied. (os error 5)");
  });

  it("reports up to date, without restarting, when the update is gone by the time it installs", async () => {
    h.check.mockResolvedValue({ version: "9.9.9" });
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

describe("the process plugin's relaunch is not used", () => {
  const RAW = import.meta.glob<string>(
    ["../../**/*.{ts,tsx}", "!../../**/__tests__/**", "!../../**/*.test.{ts,tsx}", "!../../**/*.d.ts"],
    { query: "?raw", import: "default", eager: true },
  );
  const FILES = Object.entries(RAW);

  it("sees the app's source", () => {
    expect(FILES.length).toBeGreaterThan(400);
    expect(FILES.some(([path]) => path === "../useAppUpdater.ts")).toBe(true);
  });

  it("no source file takes `relaunch` from the process plugin", () => {
    // Matches a static or dynamic import of the plugin that names `relaunch`.
    const users = FILES.filter(([, text]) =>
      /\brelaunch\b[^;]*?["']@tauri-apps\/plugin-process["']/.test(text),
    ).map(([path]) => path);
    expect(users).toEqual([]);
  });
});
