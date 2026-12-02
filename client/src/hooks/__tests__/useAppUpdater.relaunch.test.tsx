/**
 * Restarting after an update goes through the app's own command, not the
 * process plugin. On macOS the plugin's restart starts the new copy while the
 * old one is still running; the Dock ties its pinned icon to the old one, so
 * the app ends up with two icons and the pinned one looks closed.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, renderHook } from "@testing-library/react";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  pluginRelaunch: vi.fn(),
  pluginExit: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: h.pluginRelaunch, exit: h.pluginExit }));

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
