/**
 * A desktop window closed to the background never unloads its page, so the
 * debounced DM save must also be written when the window goes out of sight.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({ saveUserState: vi.fn() }));

vi.mock("@/lib/db/userStateStore", () => ({
  saveUserState: h.saveUserState,
  getUserState: vi.fn().mockResolvedValue(undefined),
}));

import { store, resetAll } from "@/store";
import { setConversationFlag } from "@/store/slices/dmSlice";
import { cancelPendingSave, startDMPersistence } from "../dmPersistence";

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

/** Any change the DM slice counts as one to persist. */
function pin() {
  return setConversationFlag({ field: "pinned", conversationId: "a".repeat(64), on: true });
}

function savedKeys(): string[] {
  return h.saveUserState.mock.calls.map((call) => call[0] as string);
}

let stop: () => void = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  h.saveUserState.mockReset();
  h.saveUserState.mockResolvedValue(undefined);
  store.dispatch(resetAll());
  stop = startDMPersistence();
});

afterEach(() => {
  stop();
  cancelPendingSave();
  setVisibility("visible");
  vi.useRealTimers();
});

describe("DM persistence when the window is hidden", () => {
  it("writes a waiting save at once", () => {
    store.dispatch(pin());
    expect(savedKeys()).toEqual([]);

    setVisibility("hidden");

    expect(savedKeys()).toEqual(["dm_state"]);
  });

  it("does not write it a second time when the debounce would have fired", () => {
    store.dispatch(pin());
    setVisibility("hidden");
    vi.advanceTimersByTime(10_000);

    expect(savedKeys()).toEqual(["dm_state"]);
  });

  it("writes nothing when nothing is waiting", () => {
    setVisibility("hidden");
    expect(savedKeys()).toEqual([]);

    // Saved by the debounce already: hiding afterwards has nothing to add.
    store.dispatch(pin());
    vi.advanceTimersByTime(10_000);
    setVisibility("visible");
    setVisibility("hidden");

    expect(savedKeys()).toEqual(["dm_state"]);
  });

  it("stops listening when persistence stops", () => {
    store.dispatch(pin());
    stop();
    setVisibility("hidden");

    expect(savedKeys()).toEqual([]);
  });
});
