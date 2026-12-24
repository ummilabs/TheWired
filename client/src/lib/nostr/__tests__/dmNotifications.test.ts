import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { setActiveConversation, setConversationFlag } from "@/store/slices/dmSlice";
import { evaluateDMNotification } from "../notificationEvaluator";

vi.mock("@/features/notifications/osNotify", () => ({ showOsNotification: vi.fn() }));

const ME = "a".repeat(64);
const PEER = "b".repeat(64);
const bell = () => store.getState().notifications.notifications;

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
});
afterEach(() => vi.restoreAllMocks());

describe("evaluateDMNotification", () => {
  it("files the entry under its conversation, with the time the message was sent", () => {
    evaluateDMNotification(PEER, "hi all", "room-1", 1_700_000_000, "r1");
    evaluateDMNotification(PEER, "to you alone", PEER, 1_700_000_000, "r2");
    evaluateDMNotification(PEER, "to you alone", PEER, 1_700_000_000, "r2");
    expect(bell()).toMatchObject([
      { type: "dm", contextId: "room-1", actorPubkey: PEER, body: "hi all", createdAt: 1_700_000_000 },
      { type: "dm", contextId: PEER, actorPubkey: PEER, body: "to you alone" },
    ]);
  });

  it("says nothing about a muted conversation", () => {
    store.dispatch(setConversationFlag({ field: "muted", conversationId: "room-1", on: true }));
    evaluateDMNotification(PEER, "in the muted room", "room-1");
    expect(bell()).toEqual([]);
  });

  it("says nothing about the open conversation while its window is in front", () => {
    store.dispatch(setActiveConversation(PEER));
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    evaluateDMNotification(PEER, "you see this one");
    expect(bell()).toEqual([]);
    focus.mockReturnValue(false);
    evaluateDMNotification(PEER, "another app is in front");
    expect(bell()).toMatchObject([{ body: "another app is in front" }]);
  });
});
