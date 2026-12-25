import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { Provider } from "react-redux";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import type { Space } from "@/types/space";
import { login } from "@/store/slices/identitySlice";
import { setSpaces } from "@/store/slices/spacesSlice";

const getSigner = vi.hoisted(() => vi.fn(() => null));
vi.mock("@/lib/nostr/loginFlow", () => ({ getSigner }));
const signed = (e: UnsignedEvent, id: string): NostrEvent => ({ ...e, id, sig: "0".repeat(128) });
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: async (e: UnsignedEvent, relays?: string[]) => relayManager.publish(signed(e, "vote"), relays),
}));

import { relayManager } from "@/lib/nostr/relayManager";
import { usePollRelays, useVote } from "../useVote";
import type { ParsedPoll } from "../pollParser";

/** The relays of a poll come from its author, and everybody who sees the poll
 *  asks them for the votes. */

const poll = (relays: string[]): ParsedPoll => ({
  id: "1".repeat(64), pubkey: "a".repeat(64), createdAt: 1, question: "?", options: [], pollType: "singlechoice", relays,
});
const relaysOf = (relays: string[]) => {
  const store = createTestStore();
  const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
  const asked = poll(relays);
  return renderHook(() => usePollRelays(asked), { wrapper }).result.current;
};

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("usePollRelays", () => {
  it("takes the relays that a poll names, once each and only ones outside the local network", () => {
    expect(relaysOf(["wss://a.example/", "wss://a.example", "ws://192.168.1.2", "wss://b.example"])).toEqual(["wss://a.example", "wss://b.example"]);
  });

  it("takes six at most, connected ones first and dead ones last", () => {
    vi.spyOn(relayManager, "isConnected").mockImplementation((url) => url === "wss://r40.example");
    vi.spyOn(relayManager, "isSessionDropped").mockImplementation((url) => url === "wss://r1.example");
    expect(relaysOf(Array.from({ length: 200 }, (_, i) => `wss://r${i}.example`))).toEqual(
      [40, 0, 2, 3, 4, 5].map((i) => `wss://r${i}.example`),
    );
  });
});

describe("a vote", () => {
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    static OPEN = 1;
    readyState = 0;
    events: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    constructor(public url: string) { sockets.push(this); }
    send(data: string) {
      const [type, event] = JSON.parse(data) as [string, NostrEvent];
      if (type === "EVENT") this.events.push(event.id);
    }
    close() { this.readyState = 3; }
  }
  /** Vote, let the poll's relay connect and ask who we are, and post a note afterwards. */
  async function voteThenPost(relay: string, spaceId?: string) {
    sockets.length = 0;
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no nip11")));
    const store = createTestStore();
    store.dispatch(login({ pubkey: "b".repeat(64), signerType: "nip07" }));
    store.dispatch(setSpaces([{ id: "s1", hostRelay: "wss://host.example" } as Space]));
    const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
    const asked = { ...poll([relay]), spaceId };
    const { result } = renderHook(() => useVote(asked), { wrapper });
    await act(() => result.current.castVote(["0"]));
    const ws = sockets.find((s) => s.url === relay)!;
    ws.readyState = FakeSocket.OPEN;
    ws.onopen!();
    ws.onmessage!({ data: JSON.stringify(["AUTH", "c1"]) });
    relayManager.publish(signed({ pubkey: "b".repeat(64), created_at: 1, kind: 1, tags: [], content: "gm" }, "note"));
    await vi.dynamicImportSettled();
    return ws.events;
  }
  afterEach(() => { relayManager.disconnectAll(); getSigner.mockClear(); });

  it("is all that a relay gets which only the poll names: no sign-in, and no other event", async () => {
    expect(await voteThenPost("wss://poll.example")).toEqual(["vote"]);
    expect(getSigner).not.toHaveBeenCalled();
  });

  it("in a space goes to the relay of the space, where the person is signed in", async () => {
    expect(await voteThenPost("wss://host.example", "s1")).toContain("vote");
    expect(getSigner).toHaveBeenCalled();
  });
});
