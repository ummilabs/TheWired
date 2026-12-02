/**
 * A desktop window closed to the background never unloads its page, so the
 * debounced notification save is also written when the window goes out of
 * sight (`backgroundStartup.ts` calls `flushIfPending`). That happens on
 * every switch to another app, so it must write only what is actually waiting.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({ saveUserState: vi.fn() }));

vi.mock("@/lib/db/userStateStore", () => ({
  saveUserState: h.saveUserState,
  getUserState: vi.fn().mockResolvedValue(undefined),
}));

import { store, resetAll } from "@/store";
import { addNotification } from "@/store/slices/notificationSlice";
import { cancelPendingSave, flushIfPending, startNotificationPersistence } from "../notificationPersistence";

function savedKeys(): string[] {
  return h.saveUserState.mock.calls.map((call) => call[0] as string);
}

let next = 0;
function notify() {
  next += 1;
  return addNotification({ id: `n${next}`, type: "dm", title: "DM", body: "hello", timestamp: next });
}

let stop: () => void = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  h.saveUserState.mockReset();
  h.saveUserState.mockResolvedValue(undefined);
  store.dispatch(resetAll());
  stop = startNotificationPersistence();
  // Starting persistence schedules nothing by itself; the first store change does.
  store.dispatch(notify());
  vi.advanceTimersByTime(10_000);
  h.saveUserState.mockClear();
});

afterEach(() => {
  stop();
  cancelPendingSave();
  vi.useRealTimers();
});

describe("notification persistence: flushIfPending", () => {
  it("writes a waiting save at once", () => {
    store.dispatch(notify());
    expect(savedKeys()).toEqual([]);

    flushIfPending();

    expect(savedKeys()).toContain("notification_items");
    expect(savedKeys()).toContain("notification_unread_state");
  });

  it("does not write it a second time when the debounce would have fired", () => {
    store.dispatch(notify());
    flushIfPending();
    const written = savedKeys().length;
    vi.advanceTimersByTime(10_000);

    expect(savedKeys()).toHaveLength(written);
  });

  it("writes nothing when nothing is waiting", () => {
    flushIfPending();
    flushIfPending();
    expect(savedKeys()).toEqual([]);
  });
});
