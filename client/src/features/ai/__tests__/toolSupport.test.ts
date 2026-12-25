import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatChunk, ChatOptions, EngineChatMessage } from "../engine/types";

/**
 * Models that can't use tools. The runner, the tool registry and the store are
 * the real ones; the model is scripted, one list of chunks per request.
 */
const h = vi.hoisted(() => ({
  script: [] as ChatChunk[][],
  /** Whether each request offered tools. */
  offered: [] as boolean[],
  onRequest: undefined as undefined | (() => void),
}));

vi.mock("../engine/llmManager", () => ({
  getProvider: (id: string) => ({
    id,
    kind: "openai-compat",
    async *chat(_messages: EngineChatMessage[], opts: ChatOptions) {
      const chunks = h.script[h.offered.length] ?? [{ type: "text", delta: "hi" }, { type: "done" }];
      h.offered.push(!!opts.tools?.length);
      h.onRequest?.();
      for (const chunk of chunks) yield chunk;
    },
  }),
  getProviderConfig: (id: string) => ({ id, label: id, kind: "openai-compat", baseUrl: "x", keyRequired: false }),
  getDefaultProviderAndModel: () => null,
  providerNeedsKey: () => false,
}));
vi.mock("@/lib/db/aiConversationStore", () => ({
  putMessage: vi.fn(async () => {}),
  putConversation: vi.fn(async () => {}),
  deleteMessage: vi.fn(async () => {}),
}));
vi.mock("@/lib/db/aiPendingWriteStore", () => ({ putPendingWrite: vi.fn(async () => {}) }));

import { store } from "@/store";
import { addMessage, upsertConversation } from "@/store/slices/aiSlice";
import { login } from "@/store/slices/identitySlice";
import type { AIMessage } from "@/types/ai";
import { runTurn, stopTurn } from "../engine/streamRunner";
import { canUseTools, forgetModelsWithoutTools, rememberWithoutTools } from "../engine/toolSupport";

let nextId = 0;

/** Ask something in a new conversation with `model`; answers the assistant's messages. */
async function ask(model: string, script: ChatChunk[][], providerId = "ollama"): Promise<AIMessage[]> {
  const id = `c${nextId++}`;
  h.script = script;
  h.offered = [];
  store.dispatch(upsertConversation({ id, title: "t", providerId, model, createdAt: 1, updatedAt: 1 }));
  store.dispatch(
    addMessage({
      message: {
        id: `${id}-u`,
        conversationId: id,
        role: "user",
        parts: [{ type: "text", text: "who is alice" }],
        status: "complete",
        createdAt: 2,
      },
    }),
  );
  await runTurn(id);
  const { messagesByConversation, messages } = store.getState().ai;
  return messagesByConversation[id].map((m) => messages.entities[m]!).filter((m) => m.role === "assistant");
}

const says = (text: string): ChatChunk[] => [{ type: "text", delta: text }, { type: "done" }];
const refuses = (message: string): ChatChunk[] => [{ type: "error", message }];
const calls = (args: string, finishReason = "tool_calls"): ChatChunk[] => [
  { type: "tool_call", toolCalls: [{ id: `t${nextId++}`, name: "get_profile", arguments: args }] },
  { type: "done", finishReason },
];
const textOf = (m: AIMessage) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");

const OLLAMA_REFUSAL =
  '400: {"error":{"message":"registry.ollama.ai/library/gemma3:latest does not support tools","type":"invalid_request_error","param":null,"code":null}}';

beforeEach(() => {
  h.onRequest = undefined;
  localStorage.clear();
  store.dispatch(login({ pubkey: "me", signerType: "nip07" }));
});

describe("an engine that refuses tools for a model", () => {
  it.each([
    ["Ollama", OLLAMA_REFUSAL],
    [
      "OpenRouter",
      '404: {"error":{"message":"No endpoints found that support tool use. To learn more about provider routing, visit: https://openrouter.ai/docs/provider-routing","code":404}}',
    ],
  ])("is asked again without them, and the person is told once: %s", async (_engine, refusal) => {
    const first = await ask("gemma3", [refuses(refusal), says("Alice is a friend.")]);
    expect(h.offered).toEqual([true, false]);
    expect(first).toHaveLength(1);
    expect(textOf(first[0])).toBe("Alice is a friend.");
    expect(first[0]).toMatchObject({ status: "complete", withoutTools: true });
    expect(first[0].error).toBeUndefined();

    // From now on it is asked without tools right away, and nothing more is said.
    const second = await ask("gemma3", [says("Yes.")]);
    expect(h.offered).toEqual([false]);
    expect(second[0].withoutTools).toBeUndefined();
  });

  it("is one that answers with its thoughts first, too", async () => {
    const [answer] = await ask("m", [refuses(OLLAMA_REFUSAL), [{ type: "reasoning", delta: "Hm." }, ...says("Yes.")]]);
    expect(answer.withoutTools).toBe(true);
    expect(canUseTools("ollama", "m")).toBe(false);
  });

  it("only concerns that model", async () => {
    await ask("gemma3", [refuses(OLLAMA_REFUSAL), says("ok")]);
    await ask("qwen3", [says("ok")]);
    expect(h.offered).toEqual([true]);
    await ask("gemma3", [says("ok")], "openrouter");
    expect(h.offered).toEqual([true]);
  });

  it("is given another chance when tools are switched on again", async () => {
    await ask("gemma3", [refuses(OLLAMA_REFUSAL), says("ok")]);
    forgetModelsWithoutTools();
    await ask("gemma3", [says("ok")]);
    expect(h.offered).toEqual([true]);
  });
});

describe("an error that is not about the model's abilities", () => {
  it("is shown when the question fails without tools as well, and nothing is remembered", async () => {
    const [answer] = await ask("m", [
      refuses("400: messages with role 'tool' must follow tool_calls"),
      refuses("500: out of memory"),
    ]);
    expect(h.offered).toEqual([true, false]);
    expect(answer).toMatchObject({ status: "error", error: "500: out of memory" });
    expect(answer.withoutTools).toBeUndefined();
    expect(canUseTools("ollama", "m")).toBe(true);
  });

  it.each([
    // Ollama, about one call of a model that does use tools.
    ["Ollama", "500: tool 'x' not found"],
    ["Ollama", '500: {"error":{"message":"invalid arguments in call to tool \"get_profile\""}}'],
    ["Ollama", '500: {"error":{"message":"tool \"get_note\" is not declared"}}'],
    // OpenRouter, about a chat that is too long.
    [
      "OpenRouter",
      "400: This endpoint's maximum context length is 8192 tokens. However, you requested about 9311 tokens (6200 of text input, 3111 of tool input).",
    ],
  ])("is over without tools, and the model has them again next time: %s, %s", async (_engine, error) => {
    const [answer] = await ask("m", [refuses(error), says("Alice.")]);
    expect(h.offered).toEqual([true, false]);
    expect(answer).toMatchObject({ status: "complete" });
    expect(textOf(answer)).toBe("Alice.");
    expect(answer.withoutTools).toBeUndefined();
    expect(canUseTools("ollama", "m")).toBe(true);
  });

  it.each([
    ["nothing at all", []],
    ["only the end", [{ type: "done" }]],
    ["only what it cost", [{ type: "usage", promptTokens: 5 }, { type: "done" }]],
  ] as [string, ChatChunk[]][])("proves nothing when the second question gets %s", async (_what, chunks) => {
    const [answer] = await ask("m", [refuses(OLLAMA_REFUSAL), chunks]);
    expect(h.offered).toEqual([true, false]);
    expect(answer.withoutTools).toBeUndefined();
    expect(canUseTools("ollama", "m")).toBe(true);
  });

  it("is shown right away when it says nothing about tools", async () => {
    const [answer] = await ask("m", [refuses("401: bad key"), says("never asked for")]);
    expect(h.offered).toEqual([true]);
    expect(answer).toMatchObject({ status: "error", error: "401: bad key" });
  });

  it("is not answered with a second question in the middle of an answer", async () => {
    const [answer] = await ask("m", [
      [{ type: "text", delta: "Let me" }, { type: "error", message: "tool parser crashed" }],
      says("never asked for"),
    ]);
    expect(h.offered).toEqual([true]);
    expect(answer).toMatchObject({ status: "error", error: "tool parser crashed" });
    expect(textOf(answer)).toBe("Let me");
  });

  it("is not answered with a second question after Stop", async () => {
    h.onRequest = () => {
      for (const id of Object.keys(store.getState().ai.streamingByConversation)) stopTurn(id);
    };
    const answers = await ask("m", [refuses(OLLAMA_REFUSAL), says("never asked for")]);
    expect(h.offered).toEqual([true]);
    expect(answers).toHaveLength(0);
    expect(canUseTools("ollama", "m")).toBe(true);
  });
});

describe("a model whose calls make no sense", () => {
  const NONSENSE = '{"pubkey": {"type": "string"}}';

  it("may try once more, and is then asked without tools", async () => {
    const answers = await ask("tiny", [calls("pubkey=alice"), calls(NONSENSE), says("I don't know Alice.")]);
    expect(h.offered).toEqual([true, true, false]);
    // It was told what was wrong each time.
    expect(answers.map((m) => Object.values(m.toolResults ?? {})[0]?.output)).toEqual([
      expect.stringMatching(/not valid JSON/),
      expect.stringMatching(/"pubkey" of get_profile must be a string/),
      undefined,
    ]);
    expect(answers.map((m) => m.withoutTools)).toEqual([undefined, undefined, true]);
    expect(textOf(answers[2])).toBe("I don't know Alice.");
    expect(canUseTools("ollama", "tiny")).toBe(false);
  });

  it("is asked without tools even where nothing can be stored", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("no space left", "QuotaExceededError");
    });
    try {
      const answers = await ask("tiny", [calls("no"), calls("no"), says("I don't know Alice.")]);
      expect(h.offered).toEqual([true, true, false]);
      expect(answers[2].withoutTools).toBe(true);
    } finally {
      setItem.mockRestore();
    }
  });

  it("keeps its tools when it does better the second time", async () => {
    const good = JSON.stringify({ pubkey: "ab".repeat(32) });
    const answers = await ask("small", [calls(NONSENSE), calls(good), calls(NONSENSE), says("Alice.")]);
    expect(h.offered).toEqual([true, true, true, true]);
    expect(answers.some((m) => m.withoutTools)).toBe(false);
    expect(canUseTools("ollama", "small")).toBe(true);
  });

  it("keeps its tools when a tool ran and failed", async () => {
    await ask("good", [calls('{"pubkey":"alice"}'), calls('{"pubkey":"bob"}'), says("Nobody.")]);
    expect(h.offered).toEqual([true, true, true]);
    expect(canUseTools("ollama", "good")).toBe(true);
  });

  it.each(["length", "max_tokens"])("keeps its tools when its calls were cut off (%s)", async (reason) => {
    const cut = '{"title":"A long read","content":"Once upon a ti';
    await ask("good", [calls(cut, reason), calls(cut, reason), says("That was too long.")]);
    expect(h.offered).toEqual([true, true, true]);
    expect(canUseTools("ollama", "good")).toBe(true);
  });
});

describe("the list of models without tools", () => {
  it("survives a damaged entry in storage", () => {
    for (const damaged of ["{", "7", "null", '{"a":1}', "[1,null]"]) {
      localStorage.setItem("thewired_ai_models_without_tools", damaged);
      expect(canUseTools("ollama", "m")).toBe(true);
      rememberWithoutTools("ollama", "m");
      expect(canUseTools("ollama", "m")).toBe(false);
    }
  });

  it("stays small, dropping the oldest", () => {
    for (let i = 0; i < 101; i++) rememberWithoutTools("ollama", `m${i}`);
    rememberWithoutTools("ollama", "m100");
    expect(canUseTools("ollama", "m0")).toBe(true);
    expect(canUseTools("ollama", "m1")).toBe(false);
    expect(canUseTools("ollama", "m100")).toBe(false);
  });
});
