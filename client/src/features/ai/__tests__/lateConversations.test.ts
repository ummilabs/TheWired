import { describe, it, expect, beforeEach, vi } from "vitest";
import type { AIConversation, PendingWrite } from "@/types/ai";

const db = vi.hoisted(() => ({
  chats: Promise.resolve<unknown[]>([]),
  drafts: Promise.resolve<unknown[]>([]),
}));
vi.mock("@/lib/db/aiConversationStore", async (original) => ({
  ...(await original<object>()),
  getConversationsForAccount: () => db.chats,
}));
vi.mock("@/lib/db/aiPendingWriteStore", async (original) => ({
  ...(await original<object>()),
  loadPendingWritesForAccount: () => db.drafts,
}));
vi.mock("../engine/streamRunner", () => ({ runTurn: vi.fn(), stopTurn: vi.fn() }));

import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { renameConversation } from "@/store/slices/aiSlice";
import { createConversation, loadConversationsForAccount } from "../conversationActions";

const chat: AIConversation = { id: "c1", title: "Mine", providerId: null, model: null, createdAt: 1, updatedAt: 1 };
const draft: PendingWrite = {
  id: "w1",
  toolCallId: "t1",
  conversationId: "c1",
  messageId: "m1",
  kind: "note",
  summary: "Post a public note",
  content: "draft",
  status: "pending",
  createdAt: 1,
};
const listed = () => ({
  chats: store.getState().ai.conversations.ids,
  drafts: Object.keys(store.getState().ai.pendingWrites),
});
const logOut = () => store.dispatch({ type: "store/RESET_ALL" });
const signInAs = (pubkey: string) => store.dispatch(login({ pubkey, signerType: "nip07" }));

let readChats: (rows: unknown[]) => void;
let readDrafts: (rows: unknown[]) => void;

beforeEach(() => {
  db.chats = new Promise((resolve) => (readChats = resolve));
  db.drafts = new Promise((resolve) => (readDrafts = resolve));
  logOut();
  signInAs("me");
});

describe("an account's chats that finish loading late", () => {
  it("are listed while the account is signed in", async () => {
    const loading = loadConversationsForAccount("me");
    readChats([chat]);
    readDrafts([draft]);
    await loading;
    expect(listed()).toEqual({ chats: ["c1"], drafts: ["w1"] });
  });

  it("do not push out a chat that was begun meanwhile, nor change it back", async () => {
    const loading = loadConversationsForAccount("me");
    const begun = createConversation();
    const { entities } = store.getState().ai.conversations;
    store.dispatch(renameConversation({ id: begun, title: "Hello", updatedAt: Date.now() }));
    readChats([chat, entities[begun]]);
    readDrafts([]);
    await loading;
    expect(listed().chats).toEqual([begun, "c1"]);
    expect(store.getState().ai.conversations.entities[begun].title).toBe("Hello");
  });

  it("are not put in front of the next account", async () => {
    const loading = loadConversationsForAccount("me");
    logOut();
    signInAs("other");
    readChats([chat]);
    readDrafts([draft]);
    await loading;
    expect(listed()).toEqual({ chats: [], drafts: [] });
  });

  it("nor are the drafts, when only they were late", async () => {
    const loading = loadConversationsForAccount("me");
    readChats([chat]);
    await vi.waitFor(() => expect(listed().chats).toEqual(["c1"]));
    logOut();
    signInAs("other");
    readDrafts([draft]);
    await loading;
    expect(listed()).toEqual({ chats: [], drafts: [] });
  });

  it("are not listed when nobody is signed in any more", async () => {
    const loading = loadConversationsForAccount("me");
    logOut();
    readChats([chat]);
    readDrafts([draft]);
    await loading;
    expect(listed()).toEqual({ chats: [], drafts: [] });
    db.chats = Promise.resolve([{ ...chat, id: "theirs" }]);
    db.drafts = Promise.resolve([]);
    signInAs("other");
    await loadConversationsForAccount("other");
    expect(listed()).toEqual({ chats: ["theirs"], drafts: [] });
  });
});
