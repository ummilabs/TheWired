/** The card that a name or an avatar opens. */
import { describe, it, expect, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";

vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));

import { UserPopoverCard } from "../UserPopoverCard";

describe("UserPopoverCard", () => {
  it("a short card at the bottom of the window shows its whole menu", () => {
    const anchorEl = document.createElement("button");
    anchorEl.getBoundingClientRect = () => new DOMRect(10, window.innerHeight - 20, 50, 16);
    renderWithProviders(<UserPopoverCard pubkey={"ab".repeat(32)} anchorEl={anchorEl} onClose={() => {}} />);
    fireEvent.click(document.querySelector(".lucide-ellipsis")!.closest("button")!);

    // No layout here, so: nothing around the menu clips, and there is room below.
    const menu = screen.getByRole("button", { name: "Report User" }).parentElement!;
    const card = menu.closest<HTMLElement>(".fixed")!;
    for (let el = menu.parentElement!; el !== card.parentElement; el = el.parentElement!) {
      expect(el).not.toHaveClass("overflow-hidden");
    }
    expect(window.innerHeight - parseInt(card.style.top)).toBeGreaterThanOrEqual(240);
  });
});
