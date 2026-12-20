import { describe, it, expect } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { MAX_THREAD_SUBS, setThreadFollow } from "@/store/slices/notificationSlice";
import { FollowThreadButton } from "../FollowThreadButton";

const ROOT = "a".repeat(64);

describe("FollowThreadButton", () => {
  it("follows and unfollows, leaving a stamp other devices can merge", () => {
    const { store } = renderWithProviders(<FollowThreadButton rootId={ROOT} />);
    const button = screen.getByRole("button", { name: /follow thread/i });
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);
    expect(store.getState().notifications.threadSubs[ROOT]).toBeGreaterThan(0);
    const following = screen.getByRole("button", { name: /following/i });
    expect(following.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(following);
    expect(store.getState().notifications.threadSubs[ROOT]).toBeLessThan(0);
  });

  it("cannot follow past the limit", () => {
    const { store } = renderWithProviders(<FollowThreadButton rootId={ROOT} />);
    act(() => {
      for (let i = 1; i <= MAX_THREAD_SUBS; i++) {
        store.dispatch(setThreadFollow({ rootId: i.toString(16).padStart(64, "0"), on: true, at: 1 }));
      }
    });
    expect((screen.getByRole("button", { name: /follow thread/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});
