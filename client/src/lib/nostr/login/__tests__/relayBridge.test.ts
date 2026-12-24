/** What is caught up on when a relay comes back. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Space } from "@/types/space";

const h = vi.hoisted(() => ({
  back: (_relayUrl: string) => {},
  replay: vi.fn(),
  reread: vi.fn(),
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
vi.mock("@/store/thunks/spaceConfigSync", () => ({ scheduleSpaceConfigSync: h.reread }));

import { resetAll, store } from "@/store";
import { setActiveSpace, setSpaces } from "@/store/slices/spacesSlice";
import { wireRelayStatusBridge } from "../relayBridge";

const space = (id: string, hostRelay: string) => ({ id, hostRelay, name: id }) as Space;

beforeEach(() => {
  vi.clearAllMocks();
  store.dispatch(resetAll());
  store.dispatch(setSpaces([space("cellar", "wss://host.example"), space("attic", "wss://other.example")]));
  wireRelayStatusBridge();
});

describe("a relay that comes back", () => {
  it("unconfirmed posts go out again, whichever relay it is", () => {
    h.back("wss://somewhere.example");
    expect(h.replay).toHaveBeenCalledTimes(1);
    expect(h.reread).not.toHaveBeenCalled();
  });

  it("the open space's limits are read again when it is that space's own", () => {
    store.dispatch(setActiveSpace("cellar"));
    h.back("wss://other.example");
    expect(h.reread).not.toHaveBeenCalled();
    h.back("wss://host.example");
    expect(h.reread).toHaveBeenCalledTimes(1);
    expect(h.reread).toHaveBeenCalledWith("cellar", ["channels", "roles"], store.dispatch);
  });
});
