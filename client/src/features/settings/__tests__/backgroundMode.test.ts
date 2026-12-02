import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  platform: { isTauri: true, isMacOS: true },
  invoke: vi.fn(),
}));

vi.mock("@/lib/platform", () => h.platform);
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));

const SETTINGS_KEY = "thewired_app_settings";

async function load() {
  vi.resetModules();
  return import("../backgroundMode");
}

beforeEach(() => {
  localStorage.clear();
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(undefined);
  h.platform.isTauri = true;
  h.platform.isMacOS = true;
});

describe("keep running in the background", () => {
  it("is off until the person turns it on", async () => {
    const { loadSettings } = await import("../appSettingsStore");
    expect(loadSettings().keepRunningInBackground).toBe(false);
  });

  it("stays off for settings saved before the option existed", async () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ autoUpdates: false }));
    const { loadSettings } = await import("../appSettingsStore");
    expect(loadSettings()).toMatchObject({ autoUpdates: false, keepRunningInBackground: false });
  });

  it("hands the stored choice to the native close handler at startup", async () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ keepRunningInBackground: true }));
    const { applyStoredKeepRunningInBackground } = await load();

    await applyStoredKeepRunningInBackground();

    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenCalledWith("background_set_keep_running", { enabled: true });
  });

  it("tells the native side when it is off too, so a change takes effect at once", async () => {
    const { applyKeepRunningInBackground } = await load();

    await applyKeepRunningInBackground(false);

    expect(h.invoke).toHaveBeenCalledWith("background_set_keep_running", { enabled: false });
  });

  it("is not offered, and sends nothing, outside the desktop app", async () => {
    h.platform.isTauri = false;
    const { applyKeepRunningInBackground, canKeepRunningInBackground } = await load();

    await applyKeepRunningInBackground(true);

    expect(canKeepRunningInBackground).toBe(false);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("is not offered where a closed window could not be brought back", async () => {
    h.platform.isMacOS = false;
    const { applyKeepRunningInBackground, canKeepRunningInBackground } = await load();

    await applyKeepRunningInBackground(true);

    expect(canKeepRunningInBackground).toBe(false);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("does not throw when the native side refuses", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.invoke.mockRejectedValue(new Error("not allowed by ACL"));
    const { applyKeepRunningInBackground } = await load();

    await expect(applyKeepRunningInBackground(true)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

/**
 * Closing the window is decided in Rust (`src-tauri/src/background.rs`). If
 * the page listened for the close request, Tauri would hold every close and
 * wait for the page to answer, and a page that has hung never would: the
 * window could not be closed at all.
 */
describe("closing the window is never left to the page", () => {
  const RAW = import.meta.glob<string>(
    ["../../../**/*.{ts,tsx}", "!../../../**/__tests__/**", "!../../../**/*.test.{ts,tsx}", "!../../../**/*.d.ts"],
    { query: "?raw", import: "default", eager: true },
  );
  const FILES = Object.entries(RAW);

  it("sees the app's source", () => {
    expect(FILES.length).toBeGreaterThan(400);
    // Glob keys are relative to this file.
    expect(FILES.some(([path]) => path === "../backgroundMode.ts")).toBe(true);
    expect(FILES.some(([path]) => path === "../../../app/App.tsx")).toBe(true);
  });

  it("no source file listens for the window's close request", () => {
    const listeners = FILES.filter(([, text]) => /onCloseRequested|close-requested/.test(text)).map(([path]) => path);
    expect(listeners).toEqual([]);
  });
});
