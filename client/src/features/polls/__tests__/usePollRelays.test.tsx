import type { ReactNode } from "react";
import { renderHook } from "@testing-library/react";
import { Provider } from "react-redux";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { relayManager } from "@/lib/nostr/relayManager";
import { usePollRelays } from "../useVote";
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

afterEach(() => { vi.restoreAllMocks(); });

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
