import { renderHook, act } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { RelayListEntry } from "@/types/relay";

// Mock only the NIP-65 lookup; use the real relayManager and spy on its closer.
const fetchRelayListMock = vi.fn();
vi.mock("@/lib/nostr/nip65", () => ({
  fetchRelayList: (pubkey: string, onResult: (e: RelayListEntry[]) => void) =>
    fetchRelayListMock(pubkey, onResult),
}));

import { useAuthorWriteRelays } from "../useProfileNotes";
import { relayManager } from "@/lib/nostr/relayManager";
import { PROFILE_RELAYS } from "@/lib/nostr/constants";

let closeSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fetchRelayListMock.mockReset();
  fetchRelayListMock.mockReturnValue("sub-rl");
  closeSpy = vi.spyOn(relayManager, "closeSubscription").mockImplementation(() => {});
});

afterEach(() => {
  closeSpy.mockRestore();
});

describe("useAuthorWriteRelays (outbox routing)", () => {
  it("returns [] and does not fetch for a null pubkey (own profile)", () => {
    const { result } = renderHook(() => useAuthorWriteRelays(null));
    expect(result.current).toEqual([]);
    expect(fetchRelayListMock).not.toHaveBeenCalled();
  });

  it("returns the author's write relays (write + read+write, never read-only)", () => {
    let cb: ((e: RelayListEntry[]) => void) | undefined;
    fetchRelayListMock.mockImplementation((_pk, onResult) => {
      cb = onResult;
      return "sub-rl";
    });
    const { result } = renderHook(() => useAuthorWriteRelays("author-aaa"));
    expect(result.current).toEqual([]); // nothing until the list arrives
    act(() => {
      cb!([
        { url: "wss://write1", mode: "write" },
        { url: "wss://rw", mode: "read+write" },
        { url: "wss://readonly", mode: "read" },
      ]);
    });
    expect(result.current).toEqual(["wss://write1", "wss://rw"]);
  });

  it("dials six at most of a list that names many, connected ones first, no dead or default ones", () => {
    let cb: ((e: RelayListEntry[]) => void) | undefined;
    fetchRelayListMock.mockImplementation((_pk, onResult) => {
      cb = onResult;
      return "sub-rl";
    });
    const connected = vi.spyOn(relayManager, "isConnected").mockImplementation((url) => url === "wss://r40");
    const dropped = vi.spyOn(relayManager, "isSessionDropped").mockImplementation((url) => url === "wss://r1");
    const named = Array.from({ length: 200 }, (_, i) => `wss://r${i}`);
    const { result } = renderHook(() => useAuthorWriteRelays("author-many"));
    act(() => cb!([...PROFILE_RELAYS, ...named, "wss://r0"].map((url) => ({ url, mode: "write" }))));
    expect(result.current).toEqual(["wss://r40", "wss://r0", "wss://r2", "wss://r3", "wss://r4", "wss://r5"]);
    connected.mockRestore();
    dropped.mockRestore();
  });

  it("serves a cached relay list on a later visit without refetching", () => {
    let cb: ((e: RelayListEntry[]) => void) | undefined;
    fetchRelayListMock.mockImplementation((_pk, onResult) => {
      cb = onResult;
      return "sub-rl";
    });
    const first = renderHook(() => useAuthorWriteRelays("author-bbb"));
    act(() => cb!([{ url: "wss://bobrelay", mode: "write" }]));
    expect(first.result.current).toEqual(["wss://bobrelay"]);
    first.unmount();

    fetchRelayListMock.mockClear();
    const second = renderHook(() => useAuthorWriteRelays("author-bbb"));
    expect(second.result.current).toEqual(["wss://bobrelay"]); // from cache
    expect(fetchRelayListMock).not.toHaveBeenCalled();
  });

  it("asks others of the list on a later visit when the ones it asked are dead", () => {
    let cb: ((e: RelayListEntry[]) => void) | undefined;
    fetchRelayListMock.mockImplementation((_pk, onResult) => {
      cb = onResult;
      return "sub-rl";
    });
    const named = [0, 1, 2, 3, 4, 5, 6].map((i) => `wss://d${i}`);
    const first = renderHook(() => useAuthorWriteRelays("author-dead"));
    act(() => cb!(named.map((url) => ({ url, mode: "write" }))));
    expect(first.result.current).toEqual(named.slice(0, 6));
    first.unmount();

    const dropped = vi.spyOn(relayManager, "isSessionDropped").mockImplementation((url) => url !== "wss://d6");
    fetchRelayListMock.mockClear();
    const second = renderHook(() => useAuthorWriteRelays("author-dead"));
    expect(second.result.current[0]).toBe("wss://d6");
    const picked = second.result.current;
    second.rerender();
    expect(second.result.current).toBe(picked); // one pick per visit: another one would open the feed again
    expect(fetchRelayListMock).not.toHaveBeenCalled();
    dropped.mockRestore();
  });

  it("closes the relay-list subscription on unmount", () => {
    fetchRelayListMock.mockReturnValue("sub-xyz");
    const { unmount } = renderHook(() => useAuthorWriteRelays("author-ccc"));
    unmount();
    expect(closeSpy).toHaveBeenCalledWith("sub-xyz");
  });
});
