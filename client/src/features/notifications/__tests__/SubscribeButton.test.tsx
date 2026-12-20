import { describe, it, expect } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { MAX_WATCHED, watchPubkey } from "@/store/slices/notificationSlice";
import { SubscribeButton } from "../SubscribeButton";

const ADA = "a".repeat(64);

describe("SubscribeButton", () => {
  it("subscribes and unsubscribes", () => {
    const { store } = renderWithProviders(<SubscribeButton pubkey={ADA} />);
    const button = screen.getByRole("button", { name: "Subscribe" });
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);
    expect(Object.keys(store.getState().notifications.watched)).toEqual([ADA]);
    expect(screen.getByRole("button", { name: "Unsubscribe" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Unsubscribe" }));
    expect(store.getState().notifications.watched).toEqual({});
  });

  it("cannot add someone past the limit, but can still remove", () => {
    const { store } = renderWithProviders(<SubscribeButton pubkey={ADA} />);
    act(() => {
      for (let i = 1; i <= MAX_WATCHED; i++) {
        store.dispatch(watchPubkey({ pubkey: i.toString(16).padStart(64, "0"), at: 1 }));
      }
    });
    expect((screen.getByRole("button", { name: "Subscribe" }) as HTMLButtonElement).disabled).toBe(true);

    const first = "1".padStart(64, "0");
    renderWithProviders(<SubscribeButton pubkey={first} />, { store });
    const remove = screen.getByRole("button", { name: "Unsubscribe" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(false);
    fireEvent.click(remove);
    expect(Object.keys(store.getState().notifications.watched)).toHaveLength(MAX_WATCHED - 1);
  });
});
