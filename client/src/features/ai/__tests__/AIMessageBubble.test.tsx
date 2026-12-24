import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { addMessage } from "@/store/slices/aiSlice";
import type { AIMessage } from "@/types/ai";

vi.mock("../conversationActions", () => ({ regenerateLastTurn: vi.fn(), resendUserMessage: vi.fn() }));

import { AIMessageBubble } from "../AIMessageBubble";

function show(over: Partial<AIMessage>) {
  const store = createTestStore();
  const message: AIMessage = {
    id: "m1",
    conversationId: "c1",
    role: "assistant",
    parts: [{ type: "text", text: "Alice is a friend." }],
    status: "complete",
    createdAt: 1,
    ...over,
  };
  store.dispatch(addMessage({ message }));
  renderWithProviders(<AIMessageBubble messageId="m1" conversationId="c1" isLast />, { store });
}

describe("what a reply says about itself", () => {
  const WITHOUT_TOOLS = /can't use tools, so it answers without them/;

  it("that the model can't use tools, where that was found out", () => {
    show({ withoutTools: true });
    expect(screen.getByText(WITHOUT_TOOLS)).toBeInTheDocument();
  });

  it("nothing about tools otherwise", () => {
    show({});
    expect(screen.queryByText(WITHOUT_TOOLS)).toBeNull();
  });

  it("both that, and that it was cut off", () => {
    show({ withoutTools: true, finishReason: "length" });
    expect(screen.getByText(WITHOUT_TOOLS)).toBeInTheDocument();
    expect(screen.getByText(/was cut off/)).toBeInTheDocument();
  });
});
