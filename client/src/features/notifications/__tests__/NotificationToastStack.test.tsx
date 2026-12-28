import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { NotificationToastStack } from "../NotificationToast";
import {
  addNotification,
  notificationSlice,
  clearAllNotifications,
  removeNotification,
  setPreferences,
  type InAppNotification,
} from "@/store/slices/notificationSlice";
import { profileCache } from "@/lib/nostr/profileCache";

const PEER = "b".repeat(64);

function makeNotif(overrides: Partial<InAppNotification> = {}): InAppNotification {
  return {
    id: "n1",
    type: "dm",
    title: "New DM",
    body: "hello there",
    timestamp: Date.now(),
    ...overrides,
  };
}

describe("NotificationToastStack", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders a toast when a new notification is added", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    act(() => {
      store.dispatch(addNotification(makeNotif({ id: "n1", body: "hi-new" })));
    });
    expect(screen.queryByText("hi-new")).not.toBeNull();
  });

  it("marks the notification as toastShown in Redux after surfacing", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    act(() => {
      store.dispatch(addNotification(makeNotif({ id: "n1" })));
    });
    const n = store.getState().notifications.notifications.find((x) => x.id === "n1");
    expect(n?.toastShown).toBe(true);
  });

  it("does NOT toast restored notifications that have toastShown=true", () => {
    renderWithProviders(<NotificationToastStack />, {
      preloadedState: {
        notifications: {
          ...notificationSlice.getInitialState(),
          notifications: [makeNotif({ id: "restored", body: "should-not-show", toastShown: true })],
          preferences: { ...notificationSlice.getInitialState().preferences, browserNotifications: false },
        },
      },
    });
    expect(screen.queryByText("should-not-show")).toBeNull();
  });

  it("does NOT re-fire toast for the same notification after it has been surfaced once", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    act(() => {
      store.dispatch(addNotification(makeNotif({ id: "n1", body: "first" })));
    });
    expect(screen.queryByText("first")).not.toBeNull();

    // Auto-dismiss the persistent DM toast
    act(() => {
      vi.advanceTimersByTime(5_001);
    });
    expect(screen.queryByText("first")).toBeNull();

    // Force a re-render by dispatching an unrelated state update — toast must not return
    act(() => {
      store.dispatch(addNotification(makeNotif({ id: "n2", body: "second" })));
    });
    expect(screen.queryByText("first")).toBeNull();
    expect(screen.queryByText("second")).not.toBeNull();
  });

  it("auto-dismisses ephemeral (follow) toasts after 5s and keeps persistent types in Redux", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    act(() => {
      store.dispatch(
        addNotification(makeNotif({ id: "f1", type: "follow", body: "followed-you" })),
      );
    });
    expect(screen.queryByText("followed-you")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(5_001);
    });
    expect(screen.queryByText("followed-you")).toBeNull();
    // "follow" without an action is persistent — bell should still show it.
    const stillPresent = store
      .getState()
      .notifications.notifications.some((n) => n.id === "f1");
    expect(stillPresent).toBe(true);
  });

  it("removes an in-flight toast when notifications are cleared from Redux", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    act(() => {
      store.dispatch(addNotification(makeNotif({ id: "n1", body: "in-flight" })));
    });
    expect(screen.queryByText("in-flight")).not.toBeNull();

    act(() => {
      store.dispatch(clearAllNotifications());
    });
    expect(screen.queryByText("in-flight")).toBeNull();
  });

  it("removes an in-flight toast when removeNotification is dispatched (e.g. acted on)", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    act(() => {
      store.dispatch(addNotification(makeNotif({ id: "n1", body: "act-on-me" })));
    });
    expect(screen.queryByText("act-on-me")).not.toBeNull();

    act(() => {
      store.dispatch(removeNotification("n1"));
    });
    expect(screen.queryByText("act-on-me")).toBeNull();
  });

  it("renders multiple stacked toasts", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    act(() => {
      store.dispatch(addNotification(makeNotif({ id: "a", body: "alpha" })));
      store.dispatch(addNotification(makeNotif({ id: "b", body: "beta" })));
      store.dispatch(addNotification(makeNotif({ id: "c", body: "gamma" })));
    });
    expect(screen.queryByText("alpha")).not.toBeNull();
    expect(screen.queryByText("beta")).not.toBeNull();
    expect(screen.queryByText("gamma")).not.toBeNull();
  });

  it("shows nothing during Do Not Disturb, while the bell keeps the entry", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    act(() => {
      store.dispatch(setPreferences({ dnd: true }));
      store.dispatch(addNotification(makeNotif({ id: "n1", body: "shh" })));
    });
    expect(screen.queryByText("shh")).toBeNull();
    expect(store.getState().notifications.notifications.map((n) => n.id)).toEqual(["n1"]);
  });

  it("pops up nothing for a quiet entry, which the bell lists and marks as dealt with", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    act(() => {
      store.dispatch(addNotification(makeNotif({ id: "q1", type: "post", quiet: true, body: "a-quiet-post" })));
    });
    expect(screen.queryByText("a-quiet-post")).toBeNull();
    const listed = store.getState().notifications.notifications.find((x) => x.id === "q1");
    expect(listed?.toastShown).toBe(true);
  });

  it("drops feedback on the person's own action when it cannot be shown", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    act(() => {
      store.dispatch(setPreferences({ dnd: true }));
      store.dispatch(addNotification(makeNotif({ id: "zap-sent", type: "zap", ephemeral: true, body: "sent" })));
    });
    expect(store.getState().notifications.notifications).toHaveLength(0);
  });

  it("shows a group again when it folds in a live event, with the group's words", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    const reply = (id: string) => makeNotif({ id, type: "reply", groupKey: "reply:x", actorPubkey: "a".repeat(64), body: id });
    act(() => {
      store.dispatch(addNotification(reply("r1")));
    });
    expect(screen.queryByText("r1")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(screen.queryByText("r1")).toBeNull();

    act(() => {
      store.dispatch(addNotification(reply("r2")));
    });
    expect(screen.queryByText("2 replies to your note")).not.toBeNull();
  });

  it.each<[string, Partial<InAppNotification>]>([
    ["a received zap", { type: "zap", detail: "21" }],
    ["a friend request's answer", { type: "friend_request" }],
    ["a friend request", { type: "friend_request", actionType: "accept_friend", actionTarget: PEER }],
  ])("%s stays unread in the bell when its toast runs out or is closed; opening it marks it read", (_, overrides) => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    const raise = (id: string) =>
      act(() => {
        store.dispatch(addNotification(makeNotif({ id, actorPubkey: PEER, ...overrides })));
      });
    const readState = () => store.getState().notifications.notifications.map((n) => [n.id, !!n.read]);

    raise("ran-out");
    act(() => {
      vi.advanceTimersByTime(16_000);
    });
    raise("closed");
    act(() => screen.getByLabelText("Dismiss notification").click());
    expect(screen.queryByLabelText("Dismiss notification")).toBeNull();
    expect(readState()).toEqual([["ran-out", false], ["closed", false]]);

    raise("opened");
    act(() => (screen.getByLabelText("Dismiss notification").closest(".cursor-pointer") as HTMLElement).click());
    expect(readState()).toEqual([["ran-out", false], ["closed", false], ["opened", true]]);
  });

  it("names the person who sent a friend request once their profile arrives, a short npub until then", () => {
    const { store } = renderWithProviders(<NotificationToastStack />);
    act(() => {
      store.dispatch(
        addNotification(
          makeNotif({ id: "fr", type: "friend_request", title: "Friend request", body: "hi", actorPubkey: PEER, actionType: "accept_friend", actionTarget: PEER }),
        ),
      );
    });
    expect(screen.queryByText(/^npub1\S+ sent you a friend request$/)).not.toBeNull();

    act(() => {
      profileCache.handleProfileEvent({
        id: "e".repeat(64),
        pubkey: PEER,
        kind: 0,
        created_at: 1_700_000_000,
        tags: [],
        content: JSON.stringify({ name: "Ada" }),
        sig: "0".repeat(128),
      });
    });
    expect(screen.queryByText("Ada sent you a friend request")).not.toBeNull();
    expect(screen.queryByText("hi")).not.toBeNull();
  });
});
