import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatChunk, EngineChatMessage } from "../engine/types";

/**
 * A tool that never answers. The runner, the tool registry and the store are
 * the real ones; the model is scripted, and the web search goes out to a server
 * that takes the request and says nothing, and that ignores being called off.
 */
const h = vi.hoisted(() => ({
  script: [] as ChatChunk[][],
  seen: [] as EngineChatMessage[][],
  searches: [] as AbortSignal[],
}));

vi.mock("../engine/llmManager", () => ({
  getProvider: () => ({
    id: "p",
    kind: "openai-compat",
    async *chat(messages: EngineChatMessage[]) {
      h.seen.push(messages);
      for (const chunk of h.script[h.seen.length - 1] ?? [{ type: "done" }]) yield chunk;
    },
  }),
  getProviderConfig: () => ({ id: "p", label: "Test", kind: "openai-compat", baseUrl: "x", keyRequired: false }),
  getDefaultProviderAndModel: () => ({ providerId: "p", model: "m" }),
  providerNeedsKey: () => false,
}));
vi.mock("../engine/httpFetch", () => ({
  engineFetch: (_url: string, init: RequestInit) => {
    h.searches.push(init.signal!);
    return new Promise<Response>(() => {});
  },
}));
vi.mock("@/lib/nostr/secretStore", () => ({
  getSecret: async () => null,
  setSecret: async () => {},
  deleteSecret: async () => {},
  webSearchKeySecret: (pubkey: string) => `ai_websearch_key_${pubkey}`,
}));
vi.mock("@/lib/db/aiConversationStore", () => ({
  putMessage: vi.fn(async () => {}),
  putConversation: vi.fn(async () => {}),
  deleteMessage: vi.fn(async () => {}),
}));
vi.mock("@/lib/db/aiPendingWriteStore", () => ({ putPendingWrite: vi.fn(async () => {}) }));

import { store } from "@/store";
import { addMessage, setPrefs, upsertConversation } from "@/store/slices/aiSlice";
import { login } from "@/store/slices/identitySlice";
import { DEFAULT_AI_PREFS } from "../aiPrefs";
import { runTurn, stopTurn } from "../engine/streamRunner";
import { TOOL_TIMEOUT_MS, runTool } from "../tools/registry";
import { setWebSearchKey } from "../tools/webSearch";

const SEARCH: ChatChunk[] = [
  {
    type: "tool_call",
    toolCalls: [{ id: "t1", name: "web_search", arguments: '{"query":"nostr news"}' }],
  },
  { type: "done" },
];

function conversation(id: string): string {
  store.dispatch(
    upsertConversation({ id, title: "t", providerId: "p", model: "m", createdAt: 1, updatedAt: 1 }),
  );
  store.dispatch(
    addMessage({
      message: {
        id: `${id}-u`,
        conversationId: id,
        role: "user",
        parts: [{ type: "text", text: "what is new" }],
        status: "complete",
        createdAt: 2,
      },
    }),
  );
  return id;
}

function answers(conversationId: string) {
  const { messagesByConversation, messages } = store.getState().ai;
  return messagesByConversation[conversationId]
    .map((id) => messages.entities[id]!)
    .filter((m) => m.role === "assistant");
}

const last = <T>(items: T[]): T => items[items.length - 1];
const drafts = () => Object.values(store.getState().ai.pendingWrites);

beforeEach(async () => {
  h.script = [];
  h.seen = [];
  h.searches = [];
  store.dispatch(login({ pubkey: "me", signerType: "nip07" }));
  store.dispatch(setPrefs({ ...DEFAULT_AI_PREFS, webSearchEnabled: true }));
  await setWebSearchKey("me", "key");
});

afterEach(() => vi.useRealTimers());

describe("a tool that never answers", () => {
  it("does not outlive Stop", async () => {
    const id = conversation("stopped");
    h.script = [SEARCH, [{ type: "text", delta: "never asked for" }, { type: "done" }]];
    const turn = runTurn(id);
    await vi.waitFor(() => expect(h.searches).toHaveLength(1));

    stopTurn(id);
    await turn;

    expect(h.searches[0].aborted).toBe(true);
    expect(h.seen).toHaveLength(1);
    // The call has a result, so the conversation can go on afterwards.
    expect(answers(id)).toHaveLength(1);
    expect(answers(id)[0].toolResults?.t1).toEqual({
      ok: false,
      output: expect.stringMatching(/cancelled/i),
    });
    expect(store.getState().ai.streamingByConversation[id]).toBeUndefined();
  });

  it("is given up on after its time, and the model is told", async () => {
    vi.useFakeTimers();
    const id = conversation("timed-out");
    h.script = [SEARCH, [{ type: "text", delta: "The search is not responding." }, { type: "done" }]];
    const turn = runTurn(id);
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_MS - 1);
    expect(h.searches).toHaveLength(1);
    expect(h.searches[0].aborted).toBe(false);
    expect(h.seen).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await turn;

    expect(h.searches[0].aborted).toBe(true);
    expect(last(h.seen[1])).toMatchObject({
      role: "tool",
      toolCallId: "t1",
      content: expect.stringMatching(/^Error: web_search did not answer within 30 seconds/),
    });
    expect(last(answers(id)).parts).toEqual([
      { type: "text", text: "The search is not responding." },
    ]);
    expect(store.getState().ai.streamingByConversation[id]).toBeUndefined();
  });

  it("is not started once the turn is over", async () => {
    const result = await runTool("web_search", '{"query":"nostr"}', {
      conversationId: "c",
      messageId: "m",
      toolCallId: "t",
      signal: AbortSignal.abort(),
    });
    expect(result).toMatchObject({ isError: true, output: expect.stringMatching(/cancelled/i) });
    expect(h.searches).toHaveLength(0);
  });
});

describe("a write that finishes after it was called off", () => {
  it("leaves no draft to sign", async () => {
    const { WRITE_TOOLS } = await import("../tools/writeTools");
    const publishNote = WRITE_TOOLS.find((t) => t.name === "publish_note")!;
    const call = { conversationId: "late", messageId: "m", toolCallId: "t" };

    expect(() => publishNote.run({ content: "gm" }, { ...call, signal: AbortSignal.abort() })).toThrow(
      /stopped/,
    );
    expect(drafts()).toHaveLength(0);

    // The same call in time drafts the note, and only drafts it.
    publishNote.run({ content: "gm" }, { ...call, signal: new AbortController().signal });
    expect(drafts()).toEqual([
      expect.objectContaining({ ...call, kind: "note", content: "gm", status: "pending" }),
    ]);
  });
});
