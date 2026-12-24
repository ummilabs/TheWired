import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const plugin = vi.hoisted(() => ({
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
  sendNotification: vi.fn(),
  onAction: vi.fn(),
}));
const appWindow = vi.hoisted(() => ({
  requestUserAttention: vi.fn(),
  show: vi.fn(),
  unminimize: vi.fn(),
  setFocus: vi.fn(),
}));
const invoke = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/plugin-notification", () => plugin);
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => appWindow,
  UserAttentionType: { Critical: 1, Informational: 2 },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const profiles = vi.hoisted(() => ({ getCached: vi.fn() }));
vi.mock("@/lib/nostr/profileCache", () => ({ profileCache: profiles }));

import {
  onOsNotificationClick,
  requestOsNotificationPermission,
  resetOsPacing,
  showOsNotification,
  BURST_MAX,
  BURST_WINDOW_MS,
  QUIET_GROUP_GAP_MS,
  SUMMARY_ID,
  CHIME_GAP_MS,
} from "../osNotify";
import type { InAppNotification } from "@/store/slices/notificationSlice";

const NOTE: InAppNotification = {
  id: "dm-abc-1",
  type: "dm",
  title: "New direct message",
  body: "hello",
  timestamp: 1,
};
const ADA = "a".repeat(64);
const CLICK_ID = "wiredNotificationId";

type ActionCallback = (event: {
  actionId: string;
  notification: { extra?: Record<string, unknown> } | null;
}) => void;

/** A stand-in for the web `Notification` constructor with a settable permission. */
function stubWebNotification(permission: NotificationPermission) {
  const close = vi.fn();
  const ctor = vi.fn(function (this: { close: () => void }) {
    this.close = close;
  });
  const requestPermission = vi.fn();
  vi.stubGlobal("Notification", Object.assign(ctor, { permission, requestPermission }));
  return { ctor, requestPermission, close };
}

function setFocused(focused: boolean) {
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
}

function enterDesktopApp(platform = "MacIntel") {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
}

/** The callback the code under test handed to the plugin's `onAction`. */
async function actionCallback(): Promise<ActionCallback> {
  await vi.waitFor(() => expect(plugin.onAction).toHaveBeenCalled());
  const calls = plugin.onAction.mock.calls;
  return calls[calls.length - 1][0] as ActionCallback;
}

const trims = () => invoke.mock.calls.filter(([cmd]) => cmd === "os_notifications_trim").map(([, args]) => args);

let unregister: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetOsPacing();
  profiles.getCached.mockReset().mockReturnValue(null);
  plugin.isPermissionGranted.mockReset().mockResolvedValue(true);
  plugin.requestPermission.mockReset().mockResolvedValue("granted");
  plugin.sendNotification.mockReset();
  unregister = vi.fn().mockResolvedValue(undefined);
  plugin.onAction.mockReset().mockResolvedValue({ unregister });
  for (const fn of Object.values(appWindow)) fn.mockReset().mockResolvedValue(undefined);
  invoke.mockReset().mockResolvedValue(0);
});

afterEach(() => {
  // Settles a pending "window got focus back", so no listener leaks into the next test.
  window.dispatchEvent(new Event("focus"));
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("in a browser", () => {
  it("shows a web notification when the window is not focused", () => {
    const { ctor } = stubWebNotification("granted");
    setFocused(false);

    showOsNotification(NOTE);

    expect(ctor).toHaveBeenCalledTimes(1);
    expect(ctor).toHaveBeenCalledWith("New direct message", {
      body: "hello",
      icon: "/favicon.svg",
      tag: "dm-abc-1",
      silent: true,
    });
    expect(plugin.sendNotification).not.toHaveBeenCalled();
  });

  it("shows nothing while the window has focus", () => {
    const { ctor } = stubWebNotification("granted");
    setFocused(true);

    showOsNotification(NOTE);

    expect(ctor).not.toHaveBeenCalled();
  });

  it.each(["default", "denied"] as const)("shows nothing while permission is %s", (permission) => {
    const { ctor } = stubWebNotification(permission);
    setFocused(false);

    showOsNotification(NOTE);

    expect(ctor).not.toHaveBeenCalled();
  });

  it("does nothing where the browser has no Notification API", async () => {
    vi.stubGlobal("Notification", undefined);
    setFocused(false);

    expect(() => showOsNotification(NOTE)).not.toThrow();
    await expect(requestOsNotificationPermission()).resolves.toBe(false);
  });

  it("survives a browser that refuses the constructor", () => {
    const { ctor } = stubWebNotification("granted");
    ctor.mockImplementation(() => {
      throw new TypeError("Illegal constructor");
    });
    setFocused(false);

    expect(() => showOsNotification(NOTE)).not.toThrow();
  });

  it("asks for permission only when it is still undecided", async () => {
    const granted = stubWebNotification("granted");
    await expect(requestOsNotificationPermission()).resolves.toBe(true);
    expect(granted.requestPermission).not.toHaveBeenCalled();

    const denied = stubWebNotification("denied");
    await expect(requestOsNotificationPermission()).resolves.toBe(false);
    expect(denied.requestPermission).not.toHaveBeenCalled();

    const undecided = stubWebNotification("default");
    undecided.requestPermission.mockResolvedValue("granted");
    await expect(requestOsNotificationPermission()).resolves.toBe(true);
    expect(undecided.requestPermission).toHaveBeenCalledTimes(1);

    const refused = stubWebNotification("default");
    refused.requestPermission.mockResolvedValue("denied");
    await expect(requestOsNotificationPermission()).resolves.toBe(false);
  });

  it("reports a click with the notification's id, focuses the tab and closes the notification", () => {
    const { ctor, close } = stubWebNotification("granted");
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    setFocused(false);
    const clicked = vi.fn();
    const stop = onOsNotificationClick(clicked);

    showOsNotification(NOTE);
    const shown = ctor.mock.instances[0] as unknown as { onclick: () => void };
    shown.onclick();

    expect(clicked).toHaveBeenCalledWith("dm-abc-1");
    expect(focus).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    expect(plugin.onAction).not.toHaveBeenCalled();

    stop();
    clicked.mockClear();
    shown.onclick();
    expect(clicked).not.toHaveBeenCalled();
  });
});

describe("in the desktop app", () => {
  it("sends through the notification plugin, tagged with its id, not the webview's Notification", async () => {
    enterDesktopApp();
    const { ctor } = stubWebNotification("denied");
    setFocused(false);

    showOsNotification(NOTE);

    await vi.waitFor(() => expect(plugin.sendNotification).toHaveBeenCalledTimes(1));
    expect(plugin.sendNotification).toHaveBeenCalledWith({
      title: "New direct message",
      body: "hello",
      extra: { [CLICK_ID]: "dm-abc-1" },
    });
    expect(ctor).not.toHaveBeenCalled();
  });

  it("asks for attention once the notification is sent", async () => {
    enterDesktopApp();
    setFocused(false);

    showOsNotification(NOTE);

    await vi.waitFor(() => expect(appWindow.requestUserAttention).toHaveBeenCalledWith(2));
  });

  it("asks for attention once per spell away, and withdraws it once when the window gets focus back", async () => {
    enterDesktopApp();
    setFocused(false);
    showOsNotification(NOTE);
    showOsNotification({ ...NOTE, id: "dm-abc-2" });
    await vi.waitFor(() => expect(plugin.sendNotification).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(appWindow.requestUserAttention).toHaveBeenCalledTimes(1));

    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));

    await vi.waitFor(() =>
      expect(appWindow.requestUserAttention.mock.calls.filter(([type]) => type === null)).toHaveLength(1),
    );
  });

  it("on macOS keeps Notification Center to the newest few, and clears it when the window gets focus back", async () => {
    enterDesktopApp("MacIntel");
    setFocused(false);

    showOsNotification(NOTE);
    await vi.waitFor(() => expect(trims()).toEqual([{ keep: 10 }]));

    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(trims()).toEqual([{ keep: 10 }, { keep: 0 }]));
  });

  it.each(["Win32", "Linux x86_64"])("leaves delivered notifications alone on %s", async (platform) => {
    enterDesktopApp(platform);
    setFocused(false);

    showOsNotification(NOTE);
    await vi.waitFor(() => expect(appWindow.requestUserAttention).toHaveBeenCalledWith(2));
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(appWindow.requestUserAttention).toHaveBeenCalledWith(null));

    expect(trims()).toEqual([]);
  });

  it("shows nothing while the window has focus", async () => {
    enterDesktopApp();
    setFocused(true);

    showOsNotification(NOTE);
    await Promise.resolve();

    expect(plugin.isPermissionGranted).not.toHaveBeenCalled();
    expect(plugin.sendNotification).not.toHaveBeenCalled();
    expect(appWindow.requestUserAttention).not.toHaveBeenCalled();
  });

  it("shows nothing when the plugin reports no permission", async () => {
    enterDesktopApp();
    plugin.isPermissionGranted.mockResolvedValue(false);
    setFocused(false);

    showOsNotification(NOTE);

    await vi.waitFor(() => expect(plugin.isPermissionGranted).toHaveBeenCalled());
    await Promise.resolve();
    expect(plugin.sendNotification).not.toHaveBeenCalled();
    expect(appWindow.requestUserAttention).not.toHaveBeenCalled();
    expect(trims()).toEqual([]);
  });

  it("keeps quiet when the plugin call fails", async () => {
    enterDesktopApp();
    plugin.isPermissionGranted.mockRejectedValue(new Error("not allowed by ACL"));
    setFocused(false);

    expect(() => showOsNotification(NOTE)).not.toThrow();

    await vi.waitFor(() => expect(plugin.isPermissionGranted).toHaveBeenCalled());
    await Promise.resolve();
    expect(plugin.sendNotification).not.toHaveBeenCalled();
    expect(appWindow.requestUserAttention).not.toHaveBeenCalled();
  });

  it("holds permission without prompting, and asks the plugin when it does not", async () => {
    enterDesktopApp();
    await expect(requestOsNotificationPermission()).resolves.toBe(true);
    expect(plugin.requestPermission).not.toHaveBeenCalled();

    plugin.isPermissionGranted.mockResolvedValue(false);
    plugin.requestPermission.mockResolvedValue("granted");
    await expect(requestOsNotificationPermission()).resolves.toBe(true);

    plugin.requestPermission.mockResolvedValue("denied");
    await expect(requestOsNotificationPermission()).resolves.toBe(false);

    plugin.isPermissionGranted.mockRejectedValue(new Error("plugin missing"));
    await expect(requestOsNotificationPermission()).resolves.toBe(false);
  });
});

describe("a click on a desktop notification", () => {
  beforeEach(() => enterDesktopApp());

  it("reports the id the notification was tagged with and brings the window forward", async () => {
    const clicked = vi.fn();
    onOsNotificationClick(clicked);
    const act = await actionCallback();

    act({ actionId: "tap", notification: { extra: { [CLICK_ID]: "dm-abc-1" } } });

    expect(clicked).toHaveBeenCalledWith("dm-abc-1");
    await vi.waitFor(() => expect(appWindow.setFocus).toHaveBeenCalledTimes(1));
    expect(appWindow.show).toHaveBeenCalledTimes(1);
    expect(appWindow.unminimize).toHaveBeenCalledTimes(1);
  });

  it("still navigates when the window cannot be brought forward", async () => {
    appWindow.show.mockRejectedValue(new Error("not allowed"));
    appWindow.unminimize.mockRejectedValue(new Error("not allowed"));
    appWindow.setFocus.mockRejectedValue(new Error("not allowed"));
    const clicked = vi.fn();
    onOsNotificationClick(clicked);
    const act = await actionCallback();

    act({ actionId: "tap", notification: { extra: { [CLICK_ID]: "dm-abc-1" } } });

    expect(clicked).toHaveBeenCalledWith("dm-abc-1");
    await vi.waitFor(() => expect(appWindow.setFocus).toHaveBeenCalled());
  });

  it("ignores action buttons and payloads that carry no usable id", async () => {
    const clicked = vi.fn();
    onOsNotificationClick(clicked);
    const act = await actionCallback();

    act({ actionId: "reply", notification: { extra: { [CLICK_ID]: "dm-abc-1" } } });
    act({ actionId: "tap", notification: null });
    act({ actionId: "tap", notification: {} });
    act({ actionId: "tap", notification: { extra: {} } });
    act({ actionId: "tap", notification: { extra: { [CLICK_ID]: 42 } } });
    act({ actionId: "tap", notification: { extra: { [CLICK_ID]: { id: "dm-abc-1" } } } });

    expect(clicked).not.toHaveBeenCalled();
    expect(appWindow.setFocus).not.toHaveBeenCalled();
  });

  it("stops listening when asked", async () => {
    const stop = onOsNotificationClick(vi.fn());
    await actionCallback();
    await vi.waitFor(() => expect(plugin.onAction.mock.results[0].type).toBe("return"));
    await Promise.resolve();

    stop();

    await vi.waitFor(() => expect(unregister).toHaveBeenCalledTimes(1));
  });

  it("unregisters even when stopped before the plugin has answered", async () => {
    let answer!: (listener: { unregister: typeof unregister }) => void;
    plugin.onAction.mockReturnValue(new Promise((resolve) => (answer = resolve)));

    const stop = onOsNotificationClick(vi.fn());
    await vi.waitFor(() => expect(plugin.onAction).toHaveBeenCalled());
    stop();
    expect(unregister).not.toHaveBeenCalled();

    answer({ unregister });

    await vi.waitFor(() => expect(unregister).toHaveBeenCalledTimes(1));
  });

  it("does without click reports when the plugin refuses the listener", async () => {
    plugin.onAction.mockRejectedValue(new Error("not allowed by ACL"));

    const stop = onOsNotificationClick(vi.fn());
    await vi.waitFor(() => expect(plugin.onAction).toHaveBeenCalled());
    await Promise.resolve();

    expect(() => stop()).not.toThrow();
    expect(unregister).not.toHaveBeenCalled();
  });
});

describe("pacing and loudness", () => {
  const reply = (id: string, overrides: Partial<InAppNotification> = {}): InAppNotification => ({
    id,
    type: "reply",
    title: "stored title",
    body: "nice note",
    timestamp: 1,
    actorPubkey: ADA,
    noteId: id,
    ...overrides,
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("words the banner when it is shown, with the name the profile cache has by then", () => {
    const { ctor } = stubWebNotification("granted");
    setFocused(false);
    profiles.getCached.mockReturnValue({ name: "ada" });

    showOsNotification(reply("r1"));

    expect(ctor).toHaveBeenCalledWith("ada replied to you", expect.objectContaining({ body: "nice note" }));
  });

  it("counts a burst past the limit into one 'more' banner", () => {
    vi.useFakeTimers();
    const { ctor } = stubWebNotification("granted");
    setFocused(false);

    for (let i = 0; i < BURST_MAX + 4; i++) showOsNotification({ ...NOTE, id: `dm-${i}` });
    expect(ctor).toHaveBeenCalledTimes(BURST_MAX);

    vi.advanceTimersByTime(BURST_WINDOW_MS);
    expect(ctor).toHaveBeenCalledTimes(BURST_MAX + 1);
    expect(ctor).toHaveBeenLastCalledWith("4 more notifications", expect.objectContaining({ tag: SUMMARY_ID }));
  });

  it("drops the 'more' banner when the window got focus meanwhile", () => {
    vi.useFakeTimers();
    const { ctor } = stubWebNotification("granted");
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);

    for (let i = 0; i < BURST_MAX + 1; i++) showOsNotification({ ...NOTE, id: `dm-${i}` });
    focus.mockReturnValue(true);
    vi.advanceTimersByTime(BURST_WINDOW_MS);

    expect(ctor).toHaveBeenCalledTimes(BURST_MAX);
  });

  it("shows a quiet group at most once per gap; the tag lets a browser replace it", () => {
    vi.useFakeTimers();
    const { ctor } = stubWebNotification("granted");
    setFocused(false);
    const post = (id: string) =>
      ({ ...reply(id), type: "post", quiet: true, groupKey: `post:${ADA}` }) as InAppNotification;

    showOsNotification(post("p1"));
    showOsNotification(post("p2"));
    expect(ctor).toHaveBeenCalledTimes(1);
    expect(ctor).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ tag: `post:${ADA}` }));

    vi.advanceTimersByTime(QUIET_GROUP_GAP_MS);
    showOsNotification(post("p3"));
    expect(ctor).toHaveBeenCalledTimes(2);
  });

  it("never asks for attention for a quiet notification", async () => {
    enterDesktopApp();
    setFocused(false);

    showOsNotification({ ...reply("p1"), type: "post", quiet: true });

    await vi.waitFor(() => expect(plugin.sendNotification).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(appWindow.requestUserAttention).not.toHaveBeenCalled();
  });

  it("plays a sound only for a loud notification with Sound on", () => {
    const { ctor } = stubWebNotification("granted");
    setFocused(false);

    showOsNotification(NOTE, { sound: true });
    showOsNotification({ ...reply("p1"), quiet: true }, { sound: true });
    showOsNotification({ ...NOTE, id: "dm-2" }, { sound: false });

    const silent = (ctor.mock.calls as unknown as Array<[string, { silent: boolean }]>).map(([, opts]) => opts.silent);
    expect(silent).toEqual([false, true, true]);
  });
});

describe("sound", () => {
  /** A fake Web Audio context that records the notes played. */
  function stubAudio() {
    const started = vi.fn();
    const node = () => ({ connect: vi.fn(), gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() } });
    const Ctx = vi.fn(function (this: Record<string, unknown>) {
      Object.assign(this, {
        state: "running",
        currentTime: 0,
        destination: {},
        createGain: node,
        createOscillator: () => ({
          type: "",
          frequency: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          start: started,
          stop: vi.fn(),
        }),
      });
    });
    vi.stubGlobal("AudioContext", Ctx);
    return { started };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("a loud banner in the desktop app carries the platform's sound when Sound is on", async () => {
    enterDesktopApp("MacIntel");
    setFocused(false);
    showOsNotification(NOTE, { sound: true });
    await vi.waitFor(() => expect(plugin.sendNotification).toHaveBeenCalled());
    expect(plugin.sendNotification).toHaveBeenLastCalledWith(expect.objectContaining({ sound: "Glass" }));
  });

  it.each([
    ["Win32", "IM"],
    ["Linux x86_64", "message-new-instant"],
  ])("on %s the sound is %s", async (platform, name) => {
    enterDesktopApp(platform);
    setFocused(false);
    showOsNotification(NOTE, { sound: true });
    await vi.waitFor(() => expect(plugin.sendNotification).toHaveBeenCalled());
    expect(plugin.sendNotification).toHaveBeenLastCalledWith(expect.objectContaining({ sound: name }));
  });

  it("a quiet banner, or Sound off, names no sound", async () => {
    enterDesktopApp("MacIntel");
    setFocused(false);
    showOsNotification({ ...NOTE, quiet: true }, { sound: true });
    showOsNotification({ ...NOTE, id: "dm-2" }, { sound: false });
    await vi.waitFor(() => expect(plugin.sendNotification).toHaveBeenCalledTimes(2));
    for (const [arg] of plugin.sendNotification.mock.calls) expect(arg).not.toHaveProperty("sound");
  });

  it("with the window in front, a loud notification chimes instead (at most once in a while)", () => {
    vi.useFakeTimers();
    const { started } = stubAudio();
    const { ctor } = stubWebNotification("granted");
    setFocused(true);

    showOsNotification(NOTE, { sound: true });
    showOsNotification({ ...NOTE, id: "dm-2" }, { sound: true });
    expect(ctor).not.toHaveBeenCalled();
    expect(started).toHaveBeenCalledTimes(2); // two notes of one chime

    vi.advanceTimersByTime(CHIME_GAP_MS);
    showOsNotification({ ...NOTE, id: "dm-3" }, { sound: true });
    expect(started).toHaveBeenCalledTimes(4);
  });

  it("with banners off, a loud notification only chimes; a quiet one does nothing", () => {
    const { started } = stubAudio();
    const { ctor } = stubWebNotification("granted");
    setFocused(false);

    showOsNotification({ ...NOTE, quiet: true }, { sound: true, browserNotifications: false });
    expect(started).not.toHaveBeenCalled();
    showOsNotification(NOTE, { sound: true, browserNotifications: false });
    expect(started).toHaveBeenCalled();
    expect(ctor).not.toHaveBeenCalled();
  });

  it("does not chime with Sound off", () => {
    const { started } = stubAudio();
    setFocused(true);
    showOsNotification(NOTE, { sound: false });
    expect(started).not.toHaveBeenCalled();
  });
});
