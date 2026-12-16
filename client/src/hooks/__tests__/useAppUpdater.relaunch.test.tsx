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

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: h.pluginRelaunch, exit: h.pluginExit }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: h.check }));

import { useAppUpdater } from "../useAppUpdater";

beforeEach(() => {
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(undefined);
  h.pluginRelaunch.mockReset();
  h.pluginExit.mockReset();
  h.pluginExit.mockResolvedValue(undefined);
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
 * An update the plugin downloads, reports "Finished" for, and then installs:
 * the install ends when the test calls `finishInstall` (or `failInstall`).
 */
function updateThatInstallsSlowly() {
  let finishInstall: () => void = () => {};
  let failInstall: (error: Error) => void = () => {};
  const update = {
    version: "9.9.9",
    downloadAndInstall: vi.fn(
      (onEvent: (event: DownloadEvent) => void) =>
        new Promise<void>((resolve, reject) => {
          onEvent({ event: "Started", data: { contentLength: 100 } });
          onEvent({ event: "Progress", data: { chunkLength: 100 } });
          // Download done; the plugin now unpacks the update and swaps it in.
          onEvent({ event: "Finished" });
          finishInstall = resolve;
          failInstall = reject;
        }),
    ),
  };
  return { update, finishInstall: () => finishInstall(), failInstall: (e: Error) => failInstall(e) };
}

describe("useAppUpdater: an automatic update", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("restarts only once the update is installed, not when its download ends", async () => {
    const slow = updateThatInstallsSlowly();
    h.check.mockResolvedValue(slow.update);

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(slow.update.downloadAndInstall).toHaveBeenCalled());
    await waitFor(() => expect(result.current.progress).toBe(100));

    // Downloaded, still installing: however long that takes, no restart.
    expect(result.current.status).toBe("downloading");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(h.invoke).not.toHaveBeenCalled();

    await act(async () => {
      slow.finishInstall();
    });
    await waitFor(() => expect(result.current.status).toBe("ready"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(h.invoke).toHaveBeenCalledWith("app_relaunch");
  });

  it("does not restart when the install fails", async () => {
    const slow = updateThatInstallsSlowly();
    h.check.mockResolvedValue(slow.update);

    const { result } = renderHook(() => useAppUpdater(true, true));
    await waitFor(() => expect(result.current.progress).toBe(100));

    await act(async () => {
      slow.failInstall(new Error("disk full"));
    });
    await waitFor(() => expect(result.current.status).toBe("error"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(h.invoke).not.toHaveBeenCalled();
    expect(result.current.error).toBe("disk full");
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
