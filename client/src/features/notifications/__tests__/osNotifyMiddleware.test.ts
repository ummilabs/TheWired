import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../osNotify", () => ({ showOsNotification: vi.fn() }));

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import {
  addNotification,
  removeNotification,
  markNotificationRead,
  setPreferences,
  type InAppNotification,
} from "@/store/slices/notificationSlice";
import { evaluateDMNotification } from "@/lib/nostr/notificationEvaluator";
import { showOsNotification } from "../osNotify";

const shown = vi.mocked(showOsNotification);

const ME = "a".repeat(64);
const OTHER = "b".repeat(64);

function note(overrides: Partial<InAppNotification> = {}): InAppNotification {
  return {
    id: "n1",
    type: "mention",
    title: "Ada: you were mentioned",
    body: "hey",
    timestamp: 1,
    ...overrides,
  };
}

beforeEach(() => {
  shown.mockClear();
  store.dispatch(resetAll());
  store.dispatch(setPreferences({ browserNotifications: true }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("osNotifyMiddleware", () => {
  it("raises one OS notification for a new notification", () => {
    store.dispatch(addNotification(note()));

    expect(shown).toHaveBeenCalledTimes(1);
    expect(shown).toHaveBeenCalledWith({ id: "n1", title: "Ada: you were mentioned", body: "hey" });
  });

  it("stays silent while system notifications are off, which is the default", () => {
    store.dispatch(resetAll());
    expect(store.getState().notifications.preferences.browserNotifications).toBe(false);

    store.dispatch(addNotification(note()));

    expect(shown).not.toHaveBeenCalled();
    expect(store.getState().notifications.notifications).toHaveLength(1);
  });

  it("does not raise a second one when the same notification is added again", () => {
    store.dispatch(addNotification(note()));
    store.dispatch(addNotification(note()));

    expect(shown).toHaveBeenCalledTimes(1);
  });

  it("does not raise one the person already dismissed", () => {
    store.dispatch(addNotification(note()));
    store.dispatch(removeNotification("n1"));
    shown.mockClear();

    store.dispatch(addNotification(note()));

    expect(store.getState().notifications.notifications).toHaveLength(0);
    expect(shown).not.toHaveBeenCalled();
  });

  it("stays silent when notifications are switched off entirely", () => {
    store.dispatch(setPreferences({ enabled: false }));

    store.dispatch(addNotification(note()));

    expect(shown).not.toHaveBeenCalled();
  });

  it("stays silent during Do Not Disturb and speaks again once it has run out", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);

    store.dispatch(setPreferences({ dnd: true, dndUntil: undefined }));
    store.dispatch(addNotification(note({ id: "permanent" })));
    expect(shown).not.toHaveBeenCalled();

    store.dispatch(setPreferences({ dnd: true, dndUntil: 1_000_000 + 60_000 }));
    store.dispatch(addNotification(note({ id: "timed" })));
    expect(shown).not.toHaveBeenCalled();

    vi.setSystemTime(1_000_000 + 60_001);
    store.dispatch(addNotification(note({ id: "after" })));
    expect(shown).toHaveBeenCalledTimes(1);
    expect(shown).toHaveBeenCalledWith(expect.objectContaining({ id: "after" }));
  });

  it("ignores every other action", () => {
    store.dispatch(addNotification(note()));
    shown.mockClear();

    store.dispatch(markNotificationRead("n1"));
    store.dispatch(setPreferences({ sound: true }));

    expect(shown).not.toHaveBeenCalled();
  });

  it("raises exactly one for an incoming DM", () => {
    store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));

    evaluateDMNotification(OTHER, "are you around?");

    expect(shown).toHaveBeenCalledTimes(1);
    expect(shown).toHaveBeenCalledWith(
      expect.objectContaining({ title: "New direct message", body: "are you around?" }),
    );
  });
});

describe("OS notifications have one source", () => {
  const RAW = import.meta.glob<string>(
    ["../../../**/*.{ts,tsx}", "!../../../**/__tests__/**", "!../../../**/*.test.{ts,tsx}", "!../../../**/*.d.ts"],
    { query: "?raw", import: "default", eager: true },
  );
  // Glob keys are relative to this file; make them relative to `src/`.
  const HERE = "file:///src/features/notifications/__tests__/";
  const FILES = Object.entries(RAW).map(([key, text]) => ({
    rel: new URL(key, HERE).pathname.replace(/^\/src\//, ""),
    text,
  }));
  const filesMatching = (re: RegExp) => FILES.filter((f) => re.test(f.text)).map((f) => f.rel).sort();

  it("sees the app's source", () => {
    expect(FILES.length).toBeGreaterThan(400);
    expect(FILES.some((f) => f.rel === "features/notifications/osNotify.ts")).toBe(true);
  });

  it("only the middleware calls showOsNotification", () => {
    expect(filesMatching(/\bshowOsNotification\(/)).toEqual([
      "features/notifications/osNotify.ts",
      "features/notifications/osNotifyMiddleware.ts",
    ]);
  });

  it("only osNotify.ts talks to the web Notification API, the plugin or the native trim command", () => {
    expect(filesMatching(/\bnew Notification\(|@tauri-apps\/plugin-notification|os_notifications_trim/)).toEqual([
      "features/notifications/osNotify.ts",
    ]);
  });

  it("only the click hook listens for OS notification clicks", () => {
    expect(filesMatching(/\bonOsNotificationClick\(/)).toEqual([
      "features/notifications/osNotify.ts",
      "features/notifications/useOsNotificationClicks.ts",
    ]);
  });
});
