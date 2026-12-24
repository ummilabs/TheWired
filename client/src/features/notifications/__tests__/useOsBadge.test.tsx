import { describe, it, expect, beforeEach, vi } from "vitest";
import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { Provider } from "react-redux";

vi.mock("../osBadge", () => ({ setOsBadge: vi.fn(() => Promise.resolve()) }));

import { store, resetAll } from "@/store";
import {
  addNotification,
  markAllNotificationsRead,
  setPreferences,
  type InAppNotification,
} from "@/store/slices/notificationSlice";
import { setOsBadge } from "../osBadge";
import { useOsBadge } from "../useOsBadge";

const badge = vi.mocked(setOsBadge);

function note(id: string): InAppNotification {
  return { id, type: "dm", title: "New direct message", body: "hi", timestamp: 1 };
}

const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;

beforeEach(() => {
  badge.mockClear();
  store.dispatch(resetAll());
});

describe("useOsBadge", () => {
  it("follows the bell's unread count", () => {
    renderHook(() => useOsBadge(), { wrapper });
    expect(badge).toHaveBeenLastCalledWith({ count: 0, quiet: false });

    act(() => {
      store.dispatch(addNotification(note("a")));
      store.dispatch(addNotification(note("b")));
    });
    expect(badge).toHaveBeenLastCalledWith({ count: 2, quiet: false });

    act(() => {
      store.dispatch(markAllNotificationsRead());
    });
    expect(badge).toHaveBeenLastCalledWith({ count: 0, quiet: false });
  });

  it("counts loud notifications and shows quiet ones as a dot", () => {
    renderHook(() => useOsBadge(), { wrapper });

    act(() => {
      store.dispatch(addNotification({ ...note("r1"), type: "reaction", quiet: true, silent: true }));
    });
    expect(badge).toHaveBeenLastCalledWith({ count: 0, quiet: true });

    act(() => {
      store.dispatch(addNotification(note("a")));
    });
    expect(badge).toHaveBeenLastCalledWith({ count: 1, quiet: true });
  });

  it("counts every event folded into a loud group", () => {
    renderHook(() => useOsBadge(), { wrapper });

    act(() => {
      store.dispatch(addNotification({ ...note("r1"), type: "reply", groupKey: "reply:x" }));
      store.dispatch(addNotification({ ...note("r2"), type: "reply", groupKey: "reply:x" }));
    });
    expect(badge).toHaveBeenLastCalledWith({ count: 2, quiet: false });
  });

  it("shows no badge while notifications are switched off", () => {
    store.dispatch(addNotification(note("a")));
    renderHook(() => useOsBadge(), { wrapper });
    expect(badge).toHaveBeenLastCalledWith({ count: 1, quiet: false });

    act(() => {
      store.dispatch(setPreferences({ enabled: false }));
    });
    expect(badge).toHaveBeenLastCalledWith({ count: 0, quiet: false });
  });

  it("clears the badge when the shell unmounts", () => {
    store.dispatch(addNotification(note("a")));
    const { unmount } = renderHook(() => useOsBadge(), { wrapper });
    expect(badge).toHaveBeenLastCalledWith({ count: 1, quiet: false });

    unmount();

    expect(badge).toHaveBeenLastCalledWith({ count: 0, quiet: false });
  });
});
