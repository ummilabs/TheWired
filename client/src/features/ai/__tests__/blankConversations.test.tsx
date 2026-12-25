import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "fake-indexeddb/auto";
import { act, cleanup, render } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";
import type { AIConversation, AIMessage } from "@/types/ai";

vi.mock("../engine/streamRunner", () => ({ runTurn: vi.fn(), stopTurn: vi.fn() }));
vi.mock("../AIMessageList", () => ({ AIMessageList: () => null }));
vi.mock("../AIComposer", () => ({ AIComposer: () => null }));
vi.mock("../AIModelPicker", () => ({ AIModelPicker: () => null }));

import { store } from "@/store";
import { setActiveConversation, setConversations, selectConversationsSorted } from "@/store/slices/aiSlice";
import { login } from "@/store/slices/identitySlice";
import { getConversationsForAccount, putConversation, putMessage } from "@/lib/db/aiConversationStore";
import { getDB } from "@/lib/db/database";
import { AIChatView } from "../AIChatView";
import { loadConversationsForAccount, renameConversationEverywhere, startNewChat } from "../conversationActions";

/** "New chat" used to store a row at once, so the list of anyone who clicked
 *  it now and then holds blank chats, on disk and in this session. */

function conversation(id: string, title: string, updatedAt = 1): AIConversation {
  return { id, title, providerId: null, model: null, createdAt: 1, updatedAt };
}
function message(conversationId: string): AIMessage {
  return {
    id: `${conversationId}-m1`,
    conversationId,
    role: "user",
    parts: [{ type: "text", text: "hello" }],
    status: "complete",
    createdAt: 1,
  };
}
const listed = () => selectConversationsSorted(store.getState()).map((c) => c.id);
const stored = async (account: string) => (await getConversationsForAccount(account)).map((c) => c.id);

beforeEach(async () => {
  const db = await getDB();
  await db.clear("aiConversations");
  await db.clear("aiMessages");
  store.dispatch(login({ pubkey: "me", signerType: "nip07" })); // only the account signed in gets its list
  store.dispatch(setActiveConversation(null));
  store.dispatch(setConversations([]));
});
afterEach(cleanup);

describe("blank chats an older version stored", () => {
  it("are gone after loading; chats with a message or a name of their own stay", async () => {
    await putConversation(conversation("blank-1", "New chat", 5), "me");
    await putConversation(conversation("blank-2", "New chat", 4), "me");
    await putConversation(conversation("asked", "New chat", 3), "me");
    await putMessage(message("asked"), "me");
    await putConversation(conversation("named", "Recipes", 2), "me");
    await putConversation(conversation("theirs", "New chat"), "someone else");

    await loadConversationsForAccount("me");

    expect(listed()).toEqual(["asked", "named"]);
    expect(await stored("me")).toEqual(["asked", "named"]);
    expect(await stored("someone else")).toEqual(["theirs"]); // cleaned when they sign in
  });
});

describe("a blank chat in this session", () => {
  async function show() {
    await putConversation(conversation("asked", "Relays"), "me");
    await putMessage(message("asked"), "me");
    await loadConversationsForAccount("me");
    render(
      <Provider store={store}>
        <MemoryRouter>
          <AIChatView />
        </MemoryRouter>
      </Provider>,
    );
  }
  const open = (id: string | null) =>
    act(async () => {
      store.dispatch(setActiveConversation(id));
    });
  const newChat = () => act(async () => startNewChat());

  it("leaves the list when another one is opened, however often that happens", async () => {
    await show();
    for (let i = 0; i < 3; i++) {
      await newChat();
      expect(listed()).toHaveLength(2);
      await open("asked");
      expect(listed()).toEqual(["asked"]);
    }
    await newChat();
    await open(null); // "Ask AI" about a post opens no conversation yet
    expect(listed()).toEqual(["asked"]);
  });

  it("stays when the person gave it a name", async () => {
    await show();
    await newChat();
    const id = store.getState().ai.activeConversationId!;
    await act(async () => renameConversationEverywhere(id, "Later"));
    await open("asked");
    expect(listed()).toContain(id);
  });

  it("does not take a chat with messages along", async () => {
    await show();
    await open("asked");
    await newChat();
    expect(listed()).toContain("asked");
    expect(await stored("me")).toEqual(["asked"]);
  });
});
