/**
 * What the bell says about friend requests and their answers: one id per
 * request, so the next one is announced and a replay of an old one is not.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

// Only the NIP-44 unwrap is stubbed: each rumor goes through the pipeline as it
// would when a relay delivers its wrap.
const unwrap = vi.hoisted(() => vi.fn());
vi.mock("../giftWrap", () => ({ unwrapGiftWrap: (...a: unknown[]) => unwrap(...a) }));
vi.mock("../follow", () => ({ followUser: vi.fn(async () => {}), unfollowUser: vi.fn(async () => {}) }));
vi.mock("@/features/notifications/osNotify", () => ({ showOsNotification: vi.fn() }));

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { declineFriendRequest } from "@/store/slices/friendRequestSlice";
import {
  attentionOf,
  markAllNotificationsRead,
  markNotificationToastShown,
  removeNotification,
  setPreferences,
} from "@/store/slices/notificationSlice";
import { showOsNotification } from "@/features/notifications/osNotify";
import { processIncomingEvent, resetEventPipelineCaches } from "../eventPipeline";

const ME = "a".repeat(64);
const PEER = "b".repeat(64);
const OTHER = "c".repeat(64);
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;

let wraps = 0;
/** A friend rumor arrives. The same rumor sent again is a new wrap. */
async function arrive(type: string, rumorId: string, opts: { at?: number; from?: string; text?: string } = {}) {
  const wrapId = (++wraps).toString(16).padStart(64, "0");
  unwrap.mockResolvedValueOnce({
    sender: opts.from ?? PEER,
    content: opts.text ?? "",
    kind: 14,
    tags: [["p", opts.from === ME ? PEER : ME], ["type", type]],
    wrapId,
    rumorId,
    createdAt: opts.at ?? NOW,
  });
  await processIncomingEvent(
    { id: wrapId, pubkey: "e".repeat(64), created_at: NOW, kind: 1059, tags: [["p", ME]], content: "ciphertext", sig: "0".repeat(128) },
    "wss://relay.example",
  );
  await new Promise((r) => setTimeout(r, 0));
}
const request = (rumorId: string, opts?: Parameters<typeof arrive>[2]) => arrive("friend_request", rumorId, opts);
const accept = (rumorId: string, opts?: Parameters<typeof arrive>[2]) => arrive("friend_request_accept", rumorId, opts);

const bell = () => store.getState().notifications.notifications;

beforeEach(() => {
  vi.mocked(showOsNotification).mockClear();
  store.dispatch(resetAll());
  resetEventPipelineCaches();
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
});

describe("a friend request in the bell", () => {
  it("announces a second request from the same person after the first was dismissed", async () => {
    await request("r1", { at: NOW - 60, text: "hi" });
    store.dispatch(removeNotification(bell()[0].id));
    store.dispatch(declineFriendRequest(PEER));

    await request("r2", { text: "me again" });

    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({ body: "me again", actionType: "accept_friend", actionTarget: PEER });
    expect(bell()[0].read).toBeFalsy();
  });

  it("counts somebody who asks again and again once, and announces them once", async () => {
    store.dispatch(setPreferences({ browserNotifications: true }));
    await request("r0", { at: NOW - 60, text: "hi" });
    store.dispatch(markNotificationToastShown(bell()[0].id));
    for (let i = 1; i <= 30; i++) await request(`r${i}`, { at: NOW - 60 + i, text: `hi ${i}` });

    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({ toastShown: true });
    expect(attentionOf(bell())).toEqual({ count: 1, quiet: false });
    expect(showOsNotification).toHaveBeenCalledTimes(1);
    // The request itself is the newest one.
    expect(store.getState().friendRequests.requests).toMatchObject([{ pubkey: PEER, message: "hi 30" }]);
  });

  it("does not announce a request again that is still waiting for an answer, also after the bell was read", async () => {
    await request("r1", { at: NOW - 60 });
    store.dispatch(markAllNotificationsRead());
    await request("r2");
    expect(attentionOf(bell()).count).toBe(0);
  });

  it("is one entry, counted once, when they ask again after a no and the first was never looked at", async () => {
    store.dispatch(setPreferences({ browserNotifications: true }));
    await request("r1", { at: NOW - 60 });
    store.dispatch(markNotificationToastShown(bell()[0].id));
    store.dispatch(declineFriendRequest(PEER));
    await request("r2");
    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({ toastShown: true });
    expect(attentionOf(bell()).count).toBe(1);
    expect(showOsNotification).toHaveBeenCalledTimes(1);
  });

  it("keeps the requests of two people apart", async () => {
    await request("r1");
    await request("r2", { from: OTHER });
    expect(bell().map((n) => n.actorPubkey)).toEqual([PEER, OTHER]);
  });

  it("does not bring a dismissed request back when a relay sends it again", async () => {
    await request("r1");
    store.dispatch(removeNotification(bell()[0].id));
    await request("r1");
    expect(bell()).toHaveLength(0);
  });

  it("says nothing about an older request that arrives after the newer one", async () => {
    await request("r2", { text: "newest" });
    await request("r1", { at: NOW - DAY, text: "oldest" });
    expect(bell().map((n) => n.body)).toEqual(["newest"]);
    expect(bell()[0].count ?? 1).toBe(1);
  });
});

describe("the answer to my request in the bell", () => {
  it("is announced once, and stays dismissed when a relay sends it again", async () => {
    await request("mine", { from: ME, at: NOW - 60 });
    await accept("a1");
    expect(bell()).toHaveLength(1);
    expect(attentionOf(bell()).count).toBe(1);

    store.dispatch(removeNotification(bell()[0].id));
    await accept("a1");
    expect(bell()).toHaveLength(0);
  });

  it("from long ago (a new device reading the history) is listed as read", async () => {
    await request("mine", { from: ME, at: NOW - 30 * DAY });
    await accept("a1", { at: NOW - 29 * DAY });
    expect(bell()).toHaveLength(1);
    expect(bell()[0]).toMatchObject({ read: true, silent: true });
    expect(attentionOf(bell())).toEqual({ count: 0, quiet: false });
  });
});
