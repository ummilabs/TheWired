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

/** The middleware loads the OS layer with `import()`, so its call lands a tick later. */
const settled = async () => {
  await vi.dynamicImportSettled();
  await Promise.resolve();
};

describe("osNotifyMiddleware", () => {
  it("raises one OS notification for a new notification", async () => {
    store.dispatch(addNotification(note()));
    await settled();

    expect(shown).toHaveBeenCalledTimes(1);
    expect(shown).toHaveBeenCalledWith(
      expect.objectContaining({ id: "n1", title: "Ada: you were mentioned", body: "hey" }),
      expect.objectContaining({ browserNotifications: true }),
    );
  });

  it("stays silent while system notifications are off, which is the default", async () => {
    store.dispatch(resetAll());
    expect(store.getState().notifications.preferences.browserNotifications).toBe(false);

    store.dispatch(addNotification(note()));
    await settled();

    expect(shown).not.toHaveBeenCalled();
    expect(store.getState().notifications.notifications).toHaveLength(1);
  });

  it("does not raise a second one when the same notification is added again", async () => {
    store.dispatch(addNotification(note()));
    store.dispatch(addNotification(note()));
    await settled();

    expect(shown).toHaveBeenCalledTimes(1);
  });

  it("does not raise one the person already dismissed", async () => {
    store.dispatch(addNotification(note()));
    store.dispatch(removeNotification("n1"));
    await settled();
    shown.mockClear();

    store.dispatch(addNotification(note()));
    await settled();

    expect(store.getState().notifications.notifications).toHaveLength(0);
    expect(shown).not.toHaveBeenCalled();
  });

  it("stays silent when notifications are switched off entirely", async () => {
    store.dispatch(setPreferences({ enabled: false }));

    store.dispatch(addNotification(note()));
    await settled();

    expect(shown).not.toHaveBeenCalled();
  });

  it("stays silent during Do Not Disturb and speaks again once it has run out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);

    store.dispatch(setPreferences({ dnd: true, dndUntil: undefined }));
    store.dispatch(addNotification(note({ id: "permanent" })));
    await settled();
    expect(shown).not.toHaveBeenCalled();

    store.dispatch(setPreferences({ dnd: true, dndUntil: 1_000_000 + 60_000 }));
    store.dispatch(addNotification(note({ id: "timed" })));
    await settled();
    expect(shown).not.toHaveBeenCalled();

    vi.setSystemTime(1_000_000 + 60_001);
    store.dispatch(addNotification(note({ id: "after" })));
    await settled();
    expect(shown).toHaveBeenCalledTimes(1);
    expect(shown).toHaveBeenCalledWith(expect.objectContaining({ id: "after" }), expect.anything());
  });

  it("ignores every other action", async () => {
    store.dispatch(addNotification(note()));
    await settled();
    shown.mockClear();

    store.dispatch(markNotificationRead("n1"));
    store.dispatch(setPreferences({ sound: true }));
    await settled();

    expect(shown).not.toHaveBeenCalled();
  });

  it("raises exactly one for an incoming DM", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));

    evaluateDMNotification(OTHER, "are you around?");
    await settled();

    expect(shown).toHaveBeenCalledTimes(1);
    expect(shown).toHaveBeenCalledWith(
      expect.objectContaining({ title: "New direct message", body: "are you around?" }),
      expect.anything(),
    );
  });

  it("with system notifications off but Sound on, still hands loud ones over (for the sound)", async () => {
    store.dispatch(setPreferences({ browserNotifications: false, sound: true }));
    store.dispatch(addNotification(note()));
    await settled();

    expect(shown).toHaveBeenCalledWith(
      expect.objectContaining({ id: "n1" }),
      expect.objectContaining({ browserNotifications: false, sound: true }),
    );
  });

  it("lists a silent notification without raising one", async () => {
    store.dispatch(addNotification(note({ id: "caught-up", silent: true })));
    await settled();

    expect(shown).not.toHaveBeenCalled();
    expect(store.getState().notifications.notifications).toHaveLength(1);
  });

  it("raises none for feedback on the person's own action", async () => {
    store.dispatch(addNotification(note({ id: "zap-sent", type: "zap", ephemeral: true })));
    await settled();

    expect(shown).not.toHaveBeenCalled();
  });

  it("raises one for each event folded into a group, carrying the folded entry", async () => {
    const reply = (id: string) => note({ id, type: "reply", groupKey: "reply:x", actorPubkey: OTHER });
    store.dispatch(addNotification(reply("r1")));
    store.dispatch(addNotification(reply("r2")));
    store.dispatch(addNotification(reply("r2"))); // a re-delivery folds nothing
    await settled();

    expect(shown).toHaveBeenCalledTimes(2);
    expect(shown).toHaveBeenLastCalledWith(expect.objectContaining({ id: "r1", count: 2 }), expect.anything());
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
