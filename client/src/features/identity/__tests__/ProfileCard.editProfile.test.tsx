import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";

vi.mock("@/lib/api/nip05", () => ({
  registerNip05: vi.fn(),
  getMyNip05: vi.fn().mockResolvedValue({ data: null }),
  getNip05Domains: vi.fn().mockResolvedValue(["thewired.app", "soot.win"]),
}));
vi.mock("@/components/ui/ImageUpload", () => ({ ImageUpload: () => null }));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { inputUnder, signedInState } from "@/features/profile/__tests__/nip05SaveHarness";
import { ProfileCard } from "../ProfileCard";

beforeEach(() => {
  renderWithProviders(<ProfileCard />, { preloadedState: signedInState({ name: "alice" }) });
});

// The dialog is fetched on first open, so the startup bundle doesn't carry it.
describe("profile card: Edit Profile", () => {
  it("is not mounted until asked for, opens filled in from the menu, and closes", async () => {
    expect(screen.queryByText("NIP-05 Identifier")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /alice/ }));
    fireEvent.click(await screen.findByText("Edit Profile"));
    await screen.findByText("NIP-05 Identifier");
    expect(inputUnder("Username")).toHaveValue("alice");
    expect(await screen.findByRole("radio", { name: "@soot.win" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("NIP-05 Identifier")).toBeNull());
  });
});
