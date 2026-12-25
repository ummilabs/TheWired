/** What is caught up on when a relay comes back. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  back: (_relayUrl: string) => {},
  replay: vi.fn(),
  catchUp: vi.fn(),
  reread: vi.fn(),
  refusedBySetting: (_spaceId: string) => {},
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: {
    setGlobalCallbacks: vi.fn(),
    onReconnect: (cb: (relayUrl: string) => void) => {
      h.back = cb;
      return () => {};
    },
  },
}));
vi.mock("@/lib/nostr/publishOutbox", () => ({
  publishOutbox: { replay: h.replay, handleOK: vi.fn(), setHostVerdictHandler: vi.fn() },
}));
vi.mock("@/lib/nostr/kickHandler", () => ({ handlePotentialKick: vi.fn() }));
vi.mock("@/features/dm/dmPersistence", () => ({ wireSelfWrapOutboxAcks: vi.fn() }));
vi.mock("@/store/thunks/spaceConfigSync", () => ({ catchUpAfterReconnect: h.catchUp, scheduleSpaceConfigSync: h.reread }));
vi.mock("@/lib/nostr/spaceVerdicts", () => ({
  wireSpaceVerdicts: (reread: (spaceId: string) => void) => {
    h.refusedBySetting = reread;
  },
}));

import { store } from "@/store";
import { wireRelayStatusBridge } from "../relayBridge";

beforeEach(() => {
  vi.clearAllMocks();
  wireRelayStatusBridge();
});

describe("a relay that comes back", () => {
  it("unconfirmed posts go out again, and the open space is read again", () => {
    h.back("wss://somewhere.example");
    expect(h.replay).toHaveBeenCalledTimes(1);
    // Which relay counts, and what is read: spaceConfigSync.test.ts.
    expect(h.catchUp).toHaveBeenCalledTimes(1);
    expect(h.catchUp).toHaveBeenCalledWith("wss://somewhere.example", store);
  });
});

describe("a message the space's settings refused", () => {
  it("has the limits of that space read again", () => {
    h.refusedBySetting("cellar");
    expect(h.reread).toHaveBeenCalledTimes(1);
    expect(h.reread).toHaveBeenCalledWith("cellar", ["channels", "roles"], store.dispatch);
  });
});
