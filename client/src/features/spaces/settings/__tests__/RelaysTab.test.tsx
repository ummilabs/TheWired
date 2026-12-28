import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { login } from "@/store/slices/identitySlice";
import { setSpaces } from "@/store/slices/spacesSlice";
import type { Space } from "@/types/space";
import { RelaysTab } from "../RelaysTab";

const space = {
  id: "abc123", hostRelay: "wss://host.example", name: "Test", isPrivate: false, adminPubkeys: ["a".repeat(64)], memberPubkeys: [],
  feedPubkeys: [], mode: "read-write", creatorPubkey: "a".repeat(64), createdAt: 0, spaceType: "nip29-native",
  relayUrls: [1, 2, 3, 4, 5].map((n) => `wss://m${n}.example`),
} as Space;

describe("RelaysTab", () => {
  it("takes six mirrors, as many as members read from, and says so", () => {
    const store = createTestStore();
    store.dispatch(login({ pubkey: "a".repeat(64), signerType: "nip07" }));
    store.dispatch(setSpaces([space]));
    renderWithProviders(<RelaysTab spaceId="abc123" />, { store });
    const add = (relay: string) => {
      fireEvent.change(screen.getByPlaceholderText(/relay\.example\.com/), { target: { value: relay } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
    };
    add("m6.example");
    expect(screen.getAllByRole("button", { name: "Remove mirror" })).toHaveLength(6);
    add("m7.example");
    expect(screen.getAllByRole("button", { name: "Remove mirror" })).toHaveLength(6);
    expect(screen.getByText(/at most 6 mirrors/i)).toBeTruthy();
  });
});
