import { describe, it, expect } from "vitest";
import { relaysSlice, addRelay, clearRelayConnections, setDisabledRelays } from "../relaysSlice";
import { feedSlice, setLoaded, setLoadingMore, setLoadMoreError } from "../feedSlice";

describe("relaysSlice — clearRelayConnections", () => {
  it("drops every connection row in one action and keeps the disabled list", () => {
    let state = relaysSlice.reducer(undefined, { type: "init" });
    for (const url of ["wss://a", "wss://b", "wss://c"]) {
      state = relaysSlice.reducer(state, addRelay({ url, status: "connected", mode: "read+write", latencyMs: 1, eventCount: 0 }));
    }
    state = relaysSlice.reducer(state, setDisabledRelays(["wss://off"]));
    state = relaysSlice.reducer(state, clearRelayConnections());
    expect(state.connections).toEqual({});
    expect(state.disabledRelays).toEqual(["wss://off"]);
  });
});

describe("feedSlice — load-more error", () => {
  const contextId = "space:notes";

  it("records why a load more failed without touching hasMore", () => {
    let state = feedSlice.reducer(undefined, setLoaded({ contextId, loadedTo: 5, hasMore: true }));
    state = feedSlice.reducer(state, setLoadMoreError({ contextId, value: "unreachable" }));
    expect(state.meta[contextId]).toMatchObject({ hasMore: true, loadMoreError: "unreachable" });
  });

  it("clears the error when the next attempt starts, not when it ends", () => {
    let state = feedSlice.reducer(undefined, setLoadMoreError({ contextId, value: "timeout" }));
    state = feedSlice.reducer(state, setLoadingMore({ contextId, value: false }));
    expect(state.meta[contextId].loadMoreError).toBe("timeout");
    state = feedSlice.reducer(state, setLoadingMore({ contextId, value: true }));
    expect(state.meta[contextId].loadMoreError).toBeNull();
  });

  it("clears the error when the list goes on after all, or turns out to be complete", () => {
    const failed = feedSlice.reducer(
      feedSlice.reducer(undefined, setLoaded({ contextId, loadedTo: 5, hasMore: true })),
      setLoadMoreError({ contextId, value: "timeout" }),
    );
    const same = feedSlice.reducer(failed, setLoaded({ contextId, loadedTo: 5, hasMore: true }));
    expect(same).toBe(failed);
    for (const next of [{ loadedTo: 4, hasMore: true }, { loadedTo: 5, hasMore: false }]) {
      expect(feedSlice.reducer(failed, setLoaded({ contextId, ...next })).meta[contextId].loadMoreError).toBeNull();
    }
  });
});
