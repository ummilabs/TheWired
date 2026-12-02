import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  platform: { isTauri: true, isMacOS: true, isWindows: false, isLinux: false },
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@/lib/platform", () => h.platform);
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: h.listen }));

const SETTINGS_KEY = "thewired_app_settings";

function on(os: "macos" | "windows" | "linux" | "browser") {
  h.platform.isTauri = os !== "browser";
  h.platform.isMacOS = os === "macos";
  h.platform.isWindows = os === "windows";
  h.platform.isLinux = os === "linux";
}

async function load() {
  vi.resetModules();
  return import("../backgroundMode");
}

async function loadCopy() {
  vi.resetModules();
  return import("../backgroundCopy");
}

async function loadStore() {
  vi.resetModules();
  return import("../appSettingsStore");
}

/** Lets the dynamic imports and promise chains inside the module finish. */
async function settle() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  localStorage.clear();
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(true);
  h.listen.mockReset();
  h.listen.mockResolvedValue(() => {});
  on("macos");
});

describe("keep running in the background: the default", () => {
  it("is on where a closed window has an obvious way back (the Dock, the Windows tray)", async () => {
    on("macos");
    expect((await loadStore()).loadSettings().keepRunningInBackground).toBe(true);
    on("windows");
    expect((await loadStore()).loadSettings().keepRunningInBackground).toBe(true);
  });

  it("is off on Linux, where some desktops show no tray", async () => {
    on("linux");
    expect((await loadStore()).loadSettings().keepRunningInBackground).toBe(false);
  });

  it("is off in a browser", async () => {
    on("browser");
    expect((await loadStore()).loadSettings().keepRunningInBackground).toBe(false);
  });

  it("applies to settings saved before the option existed, and never overrides a stored choice", async () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ autoUpdates: false }));
    expect((await loadStore()).loadSettings()).toMatchObject({ autoUpdates: false, keepRunningInBackground: true });

    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ keepRunningInBackground: false }));
    expect((await loadStore()).loadSettings().keepRunningInBackground).toBe(false);

    on("linux");
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ keepRunningInBackground: true }));
    expect((await loadStore()).loadSettings().keepRunningInBackground).toBe(true);
  });
});

describe("keep running in the background: telling the native close handler", () => {
  it("hands the stored choice over at startup", async () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ keepRunningInBackground: false }));
    const { applyStoredKeepRunningInBackground } = await load();

    await applyStoredKeepRunningInBackground();

    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenCalledWith("background_set_keep_running", { enabled: false });
  });

  it("hands the default over when nothing is stored", async () => {
    const { applyStoredKeepRunningInBackground } = await load();

    await applyStoredKeepRunningInBackground();

    expect(h.invoke).toHaveBeenCalledWith("background_set_keep_running", { enabled: true });
  });

  it("answers whether closing the window now keeps the app running", async () => {
    const { applyKeepRunningInBackground } = await load();

    h.invoke.mockResolvedValue(true);
    await expect(applyKeepRunningInBackground(true)).resolves.toBe(true);
    // Turned on, but the desktop has no tray icon to come back from.
    h.invoke.mockResolvedValue(false);
    await expect(applyKeepRunningInBackground(true)).resolves.toBe(false);
  });

  it("is offered on all three desktops and never in a browser", async () => {
    for (const os of ["macos", "windows", "linux"] as const) {
      on(os);
      expect((await load()).canKeepRunningInBackground, os).toBe(true);
      expect((await loadCopy()).backgroundPlatform, os).toBe(os);
    }

    on("browser");
    const { applyKeepRunningInBackground, canKeepRunningInBackground, reportLiveSession } = await load();
    await expect(applyKeepRunningInBackground(true)).resolves.toBe(false);
    await reportLiveSession("call");
    expect(canKeepRunningInBackground).toBe(false);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("does not throw when the native side refuses", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.invoke.mockRejectedValue(new Error("not allowed by ACL"));
    const { applyKeepRunningInBackground, reportLiveSession } = await load();

    await expect(applyKeepRunningInBackground(true)).resolves.toBe(false);
    await expect(reportLiveSession("voice")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.map((call) => call[1])).toEqual([
      "background_set_keep_running",
      "background_set_live_session",
    ]);
    warn.mockRestore();
  });

  it("says how to quit on each desktop", async () => {
    const { backgroundSettingDescription } = await loadCopy();
    expect(backgroundSettingDescription("macos")).toMatch(/Quit with ⌘Q/);
    expect(backgroundSettingDescription("windows")).toMatch(/system tray/);
    expect(backgroundSettingDescription("linux")).toMatch(/tray icon/);
    // A desktop that shows no tray still has a way back.
    expect(backgroundSettingDescription("linux")).toMatch(/start The Wired again/);
  });

  it("says why it could not be turned on: an old macOS, or no tray", async () => {
    const { backgroundUnavailableReason } = await loadCopy();
    expect(backgroundUnavailableReason("macos")).toMatch(/macOS 14 or later/);
    expect(backgroundUnavailableReason("windows")).toMatch(/no system tray/);
    expect(backgroundUnavailableReason("linux")).toMatch(/no system tray/);
  });
});

describe("keep running in the background: a live call", () => {
  it("reports what is live, and that nothing is", async () => {
    const { reportLiveSession } = await load();

    await reportLiveSession("call");
    await reportLiveSession("voice");
    await reportLiveSession(null);

    expect(h.invoke.mock.calls).toEqual([
      ["background_set_live_session", { kind: "call" }],
      ["background_set_live_session", { kind: "voice" }],
      ["background_set_live_session", { kind: null }],
    ]);
  });

  it("passes on the native request to end the call", async () => {
    const { onEndLiveSessionRequest } = await load();
    const onRequest = vi.fn();

    onEndLiveSessionRequest(onRequest);
    await settle();

    expect(h.listen).toHaveBeenCalledTimes(1);
    const [event, handler] = h.listen.mock.calls[0] as [string, () => void];
    expect(event).toBe("background:end-live-session");
    handler();
    expect(onRequest).toHaveBeenCalledTimes(1);
  });

  it("stops listening, also when stopped before the listener was in place", async () => {
    const { onEndLiveSessionRequest } = await load();
    const unlisten = vi.fn();
    h.listen.mockResolvedValue(unlisten);

    const stopLate = onEndLiveSessionRequest(() => {});
    await settle();
    stopLate();
    expect(unlisten).toHaveBeenCalledTimes(1);

    const stopEarly = onEndLiveSessionRequest(() => {});
    stopEarly();
    await settle();
    expect(unlisten).toHaveBeenCalledTimes(2);
  });

  it("the event name matches the one the native side sends", async () => {
    const rust = (await import("../../../../src-tauri/src/background.rs?raw")).default as string;
    expect(rust).toContain('const END_LIVE_SESSION_EVENT: &str = "background:end-live-session";');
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
