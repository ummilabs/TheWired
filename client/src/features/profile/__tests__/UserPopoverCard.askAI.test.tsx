/**
 * "Ask AI" on the profile card. The card closes at once; what the model gets is
 * built a moment later, when the card is gone.
 */
import { useState } from "react";
import { describe, it, expect, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { useLocation } from "react-router-dom";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { FEATURE_AI, setFeatureEnabled } from "@/store/slices/featuresSlice";

vi.mock("../useProfile", () => {
  const known = { profile: { name: "Luna" }, loading: false };
  return { useProfile: () => known };
});
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));
vi.mock("@/features/ai/context/sendToAI", () => ({ sendToAI: vi.fn() }));

import { sendToAI } from "@/features/ai/context/sendToAI";
import { UserPopoverCard } from "../UserPopoverCard";

const PK = "a".repeat(64);

function Page() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <output>{useLocation().pathname}</output>
      {open && <UserPopoverCard pubkey={PK} anchorEl={document.body} onClose={() => setOpen(false)} />}
    </>
  );
}

describe("Ask AI on the profile card", () => {
  it("opens the assistant with this person, after the card has closed", async () => {
    const store = createTestStore();
    store.dispatch(setFeatureEnabled({ feature: FEATURE_AI, enabled: true }));
    renderWithProviders(<Page />, { store, route: "/discover" });

    fireEvent.click(screen.getByTitle("Ask AI about this account"));
    expect(screen.queryByTitle("Ask AI about this account")).toBeNull();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/^\/$/));
    expect(vi.mocked(sendToAI).mock.calls).toEqual([[expect.objectContaining({ kind: "profile", refs: { pubkeys: [PK], eventIds: [] } })]]);
  });
});
