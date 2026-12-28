/**
 * Disappearing messages leave this device when their time is up: from the
 * store and from the saved copy, while the app runs (on screen or not) and,
 * for the time it was closed, when it starts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const saved = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/db/userStateStore", () => ({
  saveUserState: vi.fn(async (key: string, value: unknown) => {
    saved.set(key, JSON.parse(JSON.stringify(value)));
  }),
  getUserState: vi.fn(async (key: string) => saved.get(key)),
}));

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { addDMMessage } from "@/store/slices/dmSlice";
import { cancelPendingSave, loadDMState, startDMPersistence } from "../dmPersistence";

const ME = "a".repeat(64);
const PEER = "b".repeat(64);
const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);

let sent = 0;
function arrive(content: string, expiresAt?: number) {
  store.dispatch(
    addDMMessage({
      partnerPubkey: PEER,
      myPubkey: ME,
      message: { id: `w${++sent}`, wrapId: `w${sent}`, rumorId: `r${sent}`, senderPubkey: PEER, content, createdAt: now() + sent, expiresAt },
    }),
  );
}
const shown = () => (store.getState().dm.messages[PEER] ?? []).map((m) => m.content);
const onDisk = () => JSON.stringify(saved.get("dm_state"));

function signIn() {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
}

let stop: () => void = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  saved.clear();
  signIn();
  stop = startDMPersistence();
});
afterEach(() => {
  stop();
  cancelPendingSave();
  vi.useRealTimers();
});

describe("disappearing messages", () => {
  it.each(["visible", "hidden"])("go when their time is up, from the store and the saved copy (window %s)", (visibilityState) => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(visibilityState as DocumentVisibilityState);
    arrive("stays");
    arrive("disappears", now() + HOUR);
    vi.advanceTimersByTime((HOUR - 1) * 1000);
    expect(shown()).toEqual(["stays", "disappears"]);
    expect(onDisk()).toContain("disappears");

    vi.advanceTimersByTime(60_000);
    expect(shown()).toEqual(["stays"]);
    expect(onDisk()).toContain("stays");
    expect(onDisk()).not.toContain("disappears");
    vi.restoreAllMocks();
  });

  it("whose time passed while the app was closed are gone before anything can show them", async () => {
    arrive("stays");
    arrive("disappears", now() + HOUR);
    vi.advanceTimersByTime(5000);
    stop();
    expect(onDisk()).toContain("disappears");

    vi.setSystemTime(Date.now() + 2 * HOUR * 1000);
    signIn();
    const seen = new Set<string>();
    const unsubscribe = store.subscribe(() => queueMicrotask(() => shown().forEach((text) => seen.add(text))));
    await loadDMState();
    unsubscribe();
    expect([...seen]).toEqual(["stays"]);

    stop = startDMPersistence();
    arrive("new");
    vi.advanceTimersByTime(5000);
    expect(onDisk()).toContain("new");
    expect(onDisk()).not.toContain("disappears");
  });

  it("are left alone once the account is signed out", () => {
    arrive("disappears", now() + 10);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(shown()).toEqual(["disappears"]);
  });
});
