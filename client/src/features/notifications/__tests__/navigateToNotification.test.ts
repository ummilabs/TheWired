import { describe, it, expect, vi } from "vitest";
import { matchRoutes } from "react-router-dom";
import { store } from "@/store";
import type { InAppNotification } from "@/store/slices/notificationSlice";
import { navigateToNotification } from "../navigateToNotification";

const [ME, ALICE, BOB] = ["a", "b", "c"].map((c) => c.repeat(64));

describe("a click on a direct message's entry", () => {
  it.each([
    ["a person", ALICE],
    ["a room created with an id of its own", "9".repeat(64)],
    ["a room known by its people", [ME, ALICE, BOB].join(",")],
    ["a room with an id of any other kind", "50% off / 2026?#1"],
  ])("opens the conversation with %s", (_kind, contextId) => {
    const entry: InAppNotification = { id: "dm-1", type: "dm", title: "", body: "", actorPubkey: ALICE, contextId, timestamp: 1 };
    const navigate = vi.fn();
    navigateToNotification(entry, navigate, store.dispatch);
    expect(store.getState().dm.activeConversation).toBe(contextId);
    // The router reads the same conversation back out of the address.
    const [path] = navigate.mock.calls[0] as [string];
    expect(matchRoutes([{ path: "/dm/:pubkey" }], path)?.[0].params.pubkey).toBe(contextId);
  });
});
