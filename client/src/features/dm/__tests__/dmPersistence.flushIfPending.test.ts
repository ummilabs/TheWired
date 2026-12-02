/**
 * A desktop window closed to the background never unloads its page, so the
 * debounced DM save is also written when the window goes out of sight
 * (`backgroundStartup.ts` calls `flushIfPending`). That happens on every
 * switch to another app, so it must write only what is actually waiting.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({ saveUserState: vi.fn() }));

vi.mock("@/lib/db/userStateStore", () => ({
  saveUserState: h.saveUserState,
  getUserState: vi.fn().mockResolvedValue(undefined),
}));

import { store, resetAll } from "@/store";
import { setConversationFlag } from "@/store/slices/dmSlice";
import { cancelPendingSave, flushIfPending, startDMPersistence } from "../dmPersistence";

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
  vi.useRealTimers();
});

describe("DM persistence: flushIfPending", () => {
  it("writes a waiting save at once", () => {
    store.dispatch(pin());
    expect(savedKeys()).toEqual([]);

    flushIfPending();

    expect(savedKeys()).toEqual(["dm_state"]);
  });

  it("does not write it a second time when the debounce would have fired", () => {
    store.dispatch(pin());
    flushIfPending();
    vi.advanceTimersByTime(10_000);

    expect(savedKeys()).toEqual(["dm_state"]);
  });

  it("writes nothing when nothing is waiting", () => {
    flushIfPending();
    expect(savedKeys()).toEqual([]);

    // Saved by the debounce already: there is nothing left to add.
    store.dispatch(pin());
    vi.advanceTimersByTime(10_000);
    flushIfPending();
    flushIfPending();

    expect(savedKeys()).toEqual(["dm_state"]);
  });
});
