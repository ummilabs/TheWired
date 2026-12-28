/**
 * The desktop app can keep running after its window is closed. The native
 * close handler asks first when a call is live, so it has to know when one
 * is, and its "end the call" answer has to end it before the window goes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  applyStored: vi.fn(async () => true),
  reportLiveSession: vi.fn(async (_kind: string | null) => {}),
  endRequest: null as null | (() => void),
  stopListening: vi.fn(),
  endSessions: vi.fn(async () => {}),
  saves: [] as string[],
}));

vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("../backgroundMode", () => ({
  applyStoredKeepRunningInBackground: h.applyStored,
  reportLiveSession: h.reportLiveSession,
  onEndLiveSessionRequest: (onRequest: () => void) => {
    h.endRequest = onRequest;
    return h.stopListening;
  },
}));
vi.mock("@/features/dm/dmPersistence", () => ({ flushIfPending: () => h.saves.push("dms") }));
vi.mock("@/features/drafts/draftStorage", () => ({ flushDrafts: () => h.saves.push("drafts") }));
vi.mock("@/features/notifications/notificationPersistence", () => ({
  flushIfPending: () => h.saves.push("notifications"),
}));
vi.mock("@/features/music/librarySync", () => ({
  drainMusicLibrarySync: async () => {
    h.saves.push("music: publish");
  },
  flushMusicLibrarySync: () => h.saves.push("music: persist"),
}));
vi.mock("@/features/calling/accountChangeMedia", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/calling/accountChangeMedia")>()),
  endMediaSessionsForAccountChange: h.endSessions,
}));

import { store } from "@/store";
import { startBackgroundMode } from "../backgroundStartup";
import { startOutgoingCall, endCall } from "@/store/slices/callSlice";
import { setConnectedRoom, setConnecting, disconnectRoom } from "@/store/slices/voiceSlice";
import { setSidebarExpanded } from "@/store/slices/uiSlice";

const call = () =>
  startOutgoingCall({
    partnerPubkey: "c".repeat(64),
    callType: "audio",
    roomId: "room",
    roomSecretKey: "secret",
    e2ee: true,
  });
const room = () =>
  setConnectedRoom({
    room: { spaceId: "space", channelId: "channel" } as never,
    token: "token",
    serverUrl: "wss://sfu.test",
  });

const reported = () => h.reportLiveSession.mock.calls.map((c) => c[0]);

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

let stop: () => void = () => {};
function start() {
  stop = startBackgroundMode();
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

beforeEach(() => {
  store.dispatch({ type: "store/RESET_ALL" });
  h.applyStored.mockClear();
  h.reportLiveSession.mockClear();
  h.endSessions.mockReset();
  h.endSessions.mockResolvedValue(undefined);
  h.stopListening.mockClear();
  h.endRequest = null;
  h.saves = [];
});

afterEach(() => {
  stop();
  setVisibility("visible");
});

describe("startBackgroundMode", () => {
  it("hands over the stored setting and says nothing is live", async () => {
    start();
    expect(h.applyStored).toHaveBeenCalledTimes(1);
    expect(reported()).toEqual([null]);
  });

  it("starts once, however often it is called", () => {
    start();
    startBackgroundMode();
    startBackgroundMode();
    expect(h.applyStored).toHaveBeenCalledTimes(1);
    expect(reported()).toEqual([null]);

    store.dispatch(call());
    expect(reported()).toEqual([null, "call"]);
  });

  it("stops reporting, listening and saving when stopped", () => {
    start();
    stop();
    expect(h.stopListening).toHaveBeenCalledTimes(1);

    store.dispatch(call());
    expect(reported()).toEqual([null]);

    setVisibility("hidden");
    expect(h.saves).toEqual([]);
  });

  // A window closed to the background never unloads its page.
  it("writes what is waiting to be saved each time the window goes out of sight", () => {
    start();
    expect(h.saves).toEqual([]);

    setVisibility("hidden");
    expect(h.saves).toEqual(["dms", "drafts", "notifications", "music: publish", "music: persist"]);

    setVisibility("visible");
    expect(h.saves).toHaveLength(5);

    setVisibility("hidden");
    expect(h.saves).toHaveLength(10);
  });

  it("reports a call from the moment it rings until it ends", async () => {
    start();

    store.dispatch(call());
    expect(reported()).toEqual([null, "call"]);

    store.dispatch(endCall());
    expect(reported()).toEqual([null, "call", null]);
  });

  it("reports a voice channel, also while it is still connecting", async () => {
    start();

    store.dispatch(setConnecting(true));
    expect(reported()).toEqual([null, "voice"]);

    // Connected: still a voice channel, so nothing new to say.
    store.dispatch(room());
    expect(reported()).toEqual([null, "voice"]);

    store.dispatch(disconnectRoom());
    expect(reported()).toEqual([null, "voice", null]);
  });

  it("says nothing when unrelated state changes", async () => {
    start();
    store.dispatch(setSidebarExpanded(false));
    store.dispatch(setSidebarExpanded(true));
    expect(reported()).toEqual([null]);
  });

  it("ends every session when asked to, then reports where things stand", async () => {
    start();
    store.dispatch(call());
    h.endSessions.mockImplementation(async () => {
      store.dispatch(endCall());
    });

    h.endRequest?.();
    await settle();

    expect(h.endSessions).toHaveBeenCalledTimes(1);
    // The last report is the answer the native side hides the window on.
    expect(reported().slice(-1)).toEqual([null]);
  });

  it("answers even when nothing changed, so the native side is not left waiting", async () => {
    start();
    h.reportLiveSession.mockClear();

    h.endRequest?.();
    await settle();

    expect(reported()).toEqual([null]);
  });

  it("reports the call as still live when it could not be ended", async () => {
    start();
    store.dispatch(call());
    h.endSessions.mockRejectedValue(new Error("stuck"));
    h.reportLiveSession.mockClear();

    h.endRequest?.();
    await settle();

    expect(reported()).toEqual(["call"]);
  });
});
