import { describe, it, expect, beforeEach, vi } from "vitest";
import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";

const clicks = vi.hoisted(() => ({
  handler: null as ((id: string) => void) | null,
  registered: 0,
  stopped: 0,
}));

vi.mock("../osNotify", () => ({
  showOsNotification: vi.fn(),
  onOsNotificationClick: (handler: (id: string) => void) => {
    clicks.handler = handler;
    clicks.registered += 1;
    return () => {
      clicks.stopped += 1;
      clicks.handler = null;
    };
  },
}));

import { store, resetAll } from "@/store";
import { addNotification, removeNotification, type InAppNotification } from "@/store/slices/notificationSlice";
import { useOsNotificationClicks } from "../useOsNotificationClicks";

const ALICE = "a".repeat(64);

function follow(overrides: Partial<InAppNotification> = {}): InAppNotification {
  return {
    id: "follow-1",
    type: "follow",
    title: "New follower",
    body: "Alice followed you",
    actorPubkey: ALICE,
    timestamp: 1,
    ...overrides,
  };
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <Provider store={store}>
    <MemoryRouter initialEntries={["/"]}>{children}</MemoryRouter>
  </Provider>
);

/** The hook under test, plus the current path and a way to move elsewhere. */
function useHarness() {
  useOsNotificationClicks();
  return { path: useLocation().pathname, navigate: useNavigate() };
}

const listed = (id: string) => store.getState().notifications.notifications.find((n) => n.id === id);

beforeEach(() => {
  clicks.handler = null;
  clicks.registered = 0;
  clicks.stopped = 0;
  store.dispatch(resetAll());
});

describe("useOsNotificationClicks", () => {
  it("opens what the clicked notification is about and marks it read", () => {
    store.dispatch(addNotification(follow()));
    const { result } = renderHook(useHarness, { wrapper });
    expect(result.current.path).toBe("/");

    act(() => clicks.handler!("follow-1"));

    expect(result.current.path).toBe(`/profile/${ALICE}`);
    expect(listed("follow-1")?.read).toBe(true);
  });

  it("does nothing for a notification the bell no longer lists", () => {
    store.dispatch(addNotification(follow()));
    store.dispatch(removeNotification("follow-1"));
    const { result } = renderHook(useHarness, { wrapper });

    act(() => clicks.handler!("follow-1"));
    act(() => clicks.handler!("never-existed"));

    expect(result.current.path).toBe("/");
  });

  it("keeps one listener across route changes, and still navigates afterwards", () => {
    store.dispatch(addNotification(follow()));
    const { result } = renderHook(useHarness, { wrapper });

    act(() => result.current.navigate("/settings"));
    act(() => result.current.navigate("/discover"));
    expect(result.current.path).toBe("/discover");
    expect(clicks.registered).toBe(1);
    expect(clicks.stopped).toBe(0);

    act(() => clicks.handler!("follow-1"));

    expect(result.current.path).toBe(`/profile/${ALICE}`);
  });

  it("stops listening when the shell unmounts", () => {
    const { unmount } = renderHook(useHarness, { wrapper });
    expect(clicks.registered).toBe(1);

    unmount();

    expect(clicks.stopped).toBe(1);
  });
});
