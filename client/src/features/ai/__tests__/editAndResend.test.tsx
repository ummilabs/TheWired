import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AIMessage, PendingWrite, PendingWriteStatus } from "@/types/ai";

vi.mock("../engine/streamRunner", () => ({ runTurn: vi.fn(async () => {}), stopTurn: vi.fn() }));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";
import { getMessagesForConversation, putMessage } from "@/lib/db/aiConversationStore";
import { loadPendingWritesForAccount, putPendingWrite } from "@/lib/db/aiPendingWriteStore";
import { resetAll, store } from "@/store";
import {
  addArtifact,
  addMessage,
  addPendingWrite,
  startAssistantMessage,
  endTurn,
  upsertConversation,
} from "@/store/slices/aiSlice";
import { login } from "@/store/slices/identitySlice";
import { AIMessageBubble } from "../AIMessageBubble";
import { buildSelectionContext } from "../context/aiContext";
import { resendUserMessage } from "../conversationActions";
import { runTurn } from "../engine/streamRunner";

const ME = "a".repeat(64);
let chat = "";
let chats = 0;

/** q1 → a1 → q2 (with a note attached) → a2, in the store and on disk. */
async function conversation(): Promise<void> {
  chat = `chat-${++chats}`;
  store.dispatch(upsertConversation({ id: chat, title: "Plans", providerId: "p", model: "m", createdAt: 1, updatedAt: 1 }));
  const say = (id: string, role: AIMessage["role"], text: string, over: Partial<AIMessage> = {}): AIMessage => ({
    id: `${chat}-${id}`,
    conversationId: chat,
    role,
    parts: [{ type: "text", text }],
    status: "complete",
    createdAt: Number(id.slice(1)) * 10 + (role === "user" ? 0 : 5),
    ...over,
  });
  const messages = [
    say("q1", "user", "first question"),
    say("a1", "assistant", "first answer"),
    say("q2", "user", "second question", {
      context: buildSelectionContext("gm"),
    }),
    say("a2", "assistant", "second answer"),
  ];
  for (const message of messages) {
    store.dispatch(addMessage({ message }));
    await putMessage(message, ME);
  }
}

const message = (id: string): AIMessage => store.getState().ai.messages.entities[`${chat}-${id}`]!;

/** What the chat holds now, in order: "role: text". */
const said = (messages: AIMessage[]) =>
  messages.map((m) => `${m.role}: ${m.parts.map((p) => (p.type === "text" ? p.text : "")).join("")}`);
const inStore = () => {
  const { ai } = store.getState();
  return (ai.messagesByConversation[chat] ?? []).map((id) => ai.messages.entities[id]!);
};
const lastOne = () => inStore().slice(-1);

async function draft(id: string, answer: string, status: PendingWriteStatus): Promise<void> {
  const write: PendingWrite = {
    id: `${chat}-${id}`,
    toolCallId: "call_0",
    conversationId: chat,
    messageId: `${chat}-${answer}`,
    kind: "note",
    summary: "Post a note",
    content: id,
    status,
    createdAt: Date.now(),
  };
  store.dispatch(addPendingWrite(write));
  await putPendingWrite(write, ME);
}

beforeEach(async () => {
  vi.mocked(runTurn).mockClear();
  resetRetainedStateForTests();
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  await conversation();
});

describe("sending a message again with new words", () => {
  it("replaces it and everything after it, and asks again", async () => {
    store.dispatch(
      addArtifact({ id: `${chat}-a2#0`, conversationId: chat, sourceMessageId: `${chat}-a2`, type: "code", title: "t", content: "c" } as never),
    );
    await resendUserMessage(message("q2"), "  better question ");

    const now = ["user: first question", "assistant: first answer", "user: better question"];
    expect(said(inStore())).toEqual(now);
    await waitFor(async () => expect(said(await getMessagesForConversation(chat))).toEqual(now));
    expect(store.getState().ai.artifacts).toEqual({});
    expect(runTurn).toHaveBeenCalledExactlyOnceWith(chat);
  });

  it("keeps what was attached to it", async () => {
    await resendUserMessage(message("q2"), "better question");
    expect(lastOne()[0].context?.text).toBe("gm");
  });

  it("takes the open drafts of the replaced answers with it, and no others", async () => {
    await draft("earlier", "a1", "pending");
    await draft("open", "a2", "pending");
    await draft("failed", "a2", "error");
    await draft("sending", "a2", "publishing");
    await draft("published", "a2", "done");

    await resendUserMessage(message("q2"), "better question");

    const left = ["earlier", "sending", "published"].map((id) => `${chat}-${id}`);
    expect(store.getState().ai.pendingWriteIdsByConversation[chat]).toEqual(left);
    await waitFor(async () => {
      const stored = (await loadPendingWritesForAccount(ME)).filter((w) => w.conversationId === chat);
      expect(stored.map((w) => w.id).sort()).toEqual([...left].sort());
    });
  });

  it("changes nothing while an answer is being written, or for empty words", async () => {
    const before = said(inStore());
    await resendUserMessage(message("q2"), "   ");
    expect(said(inStore())).toEqual(before);

    store.dispatch(startAssistantMessage({ conversationId: chat, messageId: `${chat}-a3`, createdAt: 99 }));
    await resendUserMessage(message("q2"), "better question");
    expect(said(inStore())).toEqual([...before, "assistant: "]);
    expect(runTurn).not.toHaveBeenCalled();
  });
});

describe("the edit box on a message", () => {
  const show = (id: string) =>
    renderWithProviders(<AIMessageBubble messageId={`${chat}-${id}`} conversationId={chat} isLast={false} />, {
      store: store as never,
    });
  const EDIT = { name: "Edit and send again" };
  const box = () => screen.queryByRole<HTMLTextAreaElement>("textbox", { name: "Edit your message" });

  it("opens with the message in it, and Enter sends it", async () => {
    const user = userEvent.setup();
    show("q2");
    await user.click(screen.getByRole("button", EDIT));
    expect(box()).toHaveFocus();
    expect(box()).toHaveValue("second question");
    // The caret is at the end: typing goes on from there.
    await user.keyboard(", please{Shift>}{Enter}{/Shift}now{Enter}");
    expect(said(lastOne())).toEqual(["user: second question, please\nnow"]);
    expect(runTurn).toHaveBeenCalledOnce();
  });

  it("closes on Escape, changes nothing, and gives the focus back", async () => {
    const user = userEvent.setup();
    show("q2");
    await user.click(screen.getByRole("button", EDIT));
    await user.keyboard(" never mind{Escape}");
    expect(box()).toBeNull();
    expect(screen.getByText("second question")).toBeInTheDocument();
    expect(screen.getByRole("button", EDIT)).toHaveFocus();
    expect(runTurn).not.toHaveBeenCalled();
  });

  it("keeps the words while the row is out of the list, and does not take the focus when it comes back", async () => {
    const user = userEvent.setup();
    const row = show("q2");
    await user.click(screen.getByRole("button", EDIT));
    await user.keyboard(" and more");
    row.unmount();
    show("q2");
    expect(box()).toHaveValue("second question and more");
    expect(box()).not.toHaveFocus();
  });

  it("does not send while an answer is being written", async () => {
    const user = userEvent.setup();
    show("q1");
    await user.click(screen.getByRole("button", EDIT));
    store.dispatch(startAssistantMessage({ conversationId: chat, messageId: `${chat}-a3`, createdAt: 99 }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeDisabled());
    await user.type(box()!, "{Enter}");
    expect(box()).not.toBeNull();
    expect(runTurn).not.toHaveBeenCalled();

    store.dispatch(endTurn(chat));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
  });

  it("is not offered on an answer", () => {
    show("a2");
    expect(screen.queryByRole("button", EDIT)).toBeNull();
  });
});
