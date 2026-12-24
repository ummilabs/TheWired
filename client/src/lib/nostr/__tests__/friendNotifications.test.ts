/**
 * What the bell says about friend requests and their answers: one id per
 * request, so the next one is announced and a replay of an old one is not.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../follow", () => ({ followUser: vi.fn(async () => {}), unfollowUser: vi.fn(async () => {}) }));
vi.mock("../friendRequest", () => ({ acceptFriendRequestAction: vi.fn(async () => {}) }));
vi.mock("@/features/notifications/osNotify", () => ({ showOsNotification: vi.fn() }));

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { declineFriendRequest } from "@/store/slices/friendRequestSlice";
import { attentionOf, markNotificationToastShown, removeNotification } from "@/store/slices/notificationSlice";
import { createFriendWrapHandlers } from "../pipeline/friendWraps";
import type { PipelineContext } from "../pipeline/types";

const ME = "a".repeat(64);
const PEER = "b".repeat(64);
const OTHER = "c".repeat(64);
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;

const { handleFriendRequestWrap, handleFriendAcceptWrap } = createFriendWrapHandlers({
  dispatch: store.dispatch,
  getState: store.getState,
} as unknown as PipelineContext);

let wraps = 0;
/** One delivery of a friend rumor. The same rumor sent again is a new wrap. */
function delivery(rumorId: string, opts: { at?: number; from?: string; text?: string } = {}) {
  return {
    sender: opts.from ?? PEER,
    content: opts.text ?? "",
    tags: [["p", ME]],
    wrapId: `wrap-${++wraps}`,
    rumorId,
    createdAt: opts.at ?? NOW,
  };
}

const bell = () => store.getState().notifications.notifications;

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
});

describe("a friend request in the bell", () => {
  it("announces a second request from the same person after the first was dismissed", () => {
    handleFriendRequestWrap(delivery("r1", { at: NOW - 60, text: "hi" }), ME);
    store.dispatch(removeNotification(bell()[0].id));
    store.dispatch(declineFriendRequest(PEER));

    handleFriendRequestWrap(delivery("r2", { text: "me again" }), ME);

    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({ body: "me again", actionType: "accept_friend", actionTarget: PEER });
    expect(bell()[0].read).toBeFalsy();
  });

  it("keeps one entry for someone who asks again while the first is unread, and shows it again", () => {
    handleFriendRequestWrap(delivery("r1", { at: NOW - 60, text: "hi" }), ME);
    store.dispatch(markNotificationToastShown(bell()[0].id));
    handleFriendRequestWrap(delivery("r2", { text: "me again" }), ME);

    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({ body: "me again", toastShown: false });
  });

  it("keeps the requests of two people apart", () => {
    handleFriendRequestWrap(delivery("r1"), ME);
    handleFriendRequestWrap(delivery("r2", { from: OTHER }), ME);
    expect(bell().map((n) => n.actorPubkey)).toEqual([PEER, OTHER]);
  });

  it("does not bring a dismissed request back when a relay sends it again", () => {
    handleFriendRequestWrap(delivery("r1"), ME);
    store.dispatch(removeNotification(bell()[0].id));
    handleFriendRequestWrap(delivery("r1"), ME);
    expect(bell()).toHaveLength(0);
  });

  it("says nothing about an older request that arrives after the newer one", () => {
    handleFriendRequestWrap(delivery("r2", { text: "newest" }), ME);
    handleFriendRequestWrap(delivery("r1", { at: NOW - DAY, text: "oldest" }), ME);
    expect(bell().map((n) => n.body)).toEqual(["newest"]);
    expect(bell()[0].count ?? 1).toBe(1);
  });
});

describe("the answer to my request in the bell", () => {
  it("is announced once, and stays dismissed when a relay sends it again", () => {
    handleFriendAcceptWrap(delivery("a1"), ME);
    expect(bell()).toHaveLength(1);
    expect(attentionOf(bell()).count).toBe(1);

    store.dispatch(removeNotification(bell()[0].id));
    handleFriendAcceptWrap(delivery("a1"), ME);
    expect(bell()).toHaveLength(0);
  });

  it("from long ago (a new device reading the history) is listed as read", () => {
    handleFriendAcceptWrap(delivery("a1", { at: NOW - 29 * DAY }), ME);
    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({ read: true, silent: true });
    expect(attentionOf(bell())).toEqual({ count: 0, quiet: false });
  });
});
