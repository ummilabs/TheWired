import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatChunk } from "../engine/types";

/**
 * Ollama and LM Studio in a packaged app.
 *
 * Both ways a request can take behave as they do there: the HTTP plugin refuses
 * anything but https (its scope in `capabilities/localhost.json`), and
 * `llm_local_request` reaches this computer only, at three fixed routes (what
 * `src-tauri/src/llm/local.rs` allows; its own tests cover the native side).
 */
const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  pluginFetch: vi.fn(),
}));

type Channel = { onmessage: ((event: unknown) => void) | null };

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, args?: unknown) => h.invoke(command, args),
  Channel: class {
    onmessage: ((event: unknown) => void) | null = null;
  },
}));
vi.mock("@tauri-apps/plugin-http", () => ({
  fetch: (url: string, init?: RequestInit) => h.pluginFetch(url, init),
}));

import { store } from "@/store";
import { detectLocalEngines } from "../engine/detectLocal";
import { engineFetch } from "../engine/httpFetch";
import { detectAndAddLocalEngines, loadProvidersForAccount, resetLLMManager } from "../engine/llmManager";
import { makeOpenAICompatProvider } from "../engine/providers/openaiCompat";

interface LocalRequest {
  port: number;
  method: string;
  path: string;
  body: string | null;
  requestId: string;
}
type Answer = (request: LocalRequest, channel: Channel) => Promise<void> | void;

/** Engines "running" on this computer, by port. */
let engines: Record<number, Answer>;
let asked: LocalRequest[];
let cancelled: string[];

const ROUTES = ["GET /api/tags", "GET /v1/models", "POST /v1/chat/completions"];

function says(status: number, ...pieces: string[]): Answer {
  return (_request, channel) => {
    channel.onmessage?.({ event: "head", status });
    for (const text of pieces) channel.onmessage?.({ event: "chunk", text });
    channel.onmessage?.({ event: "end" });
  };
}

/** A native side that took the request and is never heard from again. */
const silent: Answer = () => new Promise<void>(() => {});

const sse = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;

function provider(baseUrl: string) {
  return makeOpenAICompatProvider(
    { id: "p", kind: "openai-compat", label: "Ollama", baseUrl, keyRequired: false },
    () => null,
  );
}

async function collect(chunks: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const chunk of chunks) out.push(chunk);
  return out;
}

const ask = (baseUrl: string, signal?: AbortSignal) =>
  provider(baseUrl).chat([{ role: "user", content: "hi" }], { model: "llama3.2", stream: true, signal });

function desktop(on: boolean): void {
  if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

beforeEach(() => {
  desktop(true);
  engines = {};
  asked = [];
  cancelled = [];
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "llm_request_cancel") {
      cancelled.push(args.requestId as string);
      return null;
    }
    if (command.endsWith("_secret")) return null;
    if (command !== "llm_local_request") throw new Error(`unexpected command ${command}`);
    const { onEvent, ...request } = args as unknown as LocalRequest & { onEvent: Channel };
    asked.push(request);
    if (!ROUTES.includes(`${request.method} ${request.path}`)) {
      throw { code: "not_allowed", message: "The address of an engine is its port and /v1." };
    }
    const engine = engines[request.port];
    if (!engine) throw { code: "network", message: `Nothing answers on port ${request.port}.` };
    await engine(request, onEvent);
    return null;
  });
  h.pluginFetch.mockReset();
  h.pluginFetch.mockImplementation(async (url: string) => {
    if (!url.startsWith("https://")) throw new Error("url not allowed on the configured scope");
    return { ok: true, status: 200, body: null, json: async () => ({ data: [{ id: "cloud-model" }] }) };
  });
});

afterEach(() => {
  resetLLMManager();
  desktop(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("local engines in the desktop app", () => {
  it("finds a running Ollama and LM Studio, which the page itself may not reach", async () => {
    engines[11434] = says(200, '{"models":[{"name":"lla', 'ma3.2:latest"}]}');
    engines[1234] = says(200, '{"data":[{"id":"qwen3-8b"}]}');

    expect(await detectLocalEngines()).toEqual([
      expect.objectContaining({
        presetId: "ollama",
        baseUrl: "http://localhost:11434/v1",
        models: [{ id: "llama3.2:latest" }],
      }),
      expect.objectContaining({
        presetId: "lmstudio",
        baseUrl: "http://localhost:1234/v1",
        models: [{ id: "qwen3-8b" }],
      }),
    ]);
    expect(asked.map((r) => [r.port, r.method, r.path, r.body]).sort()).toEqual([
      [11434, "GET", "/api/tags", null],
      [1234, "GET", "/v1/models", null],
    ]);
    expect(h.pluginFetch).not.toHaveBeenCalled();
  });

  it("tells which of Ollama's models run on another computer, and uses none of them unasked", async () => {
    engines[11434] = (request, channel) => {
      const list =
        request.path === "/api/tags"
          ? { models: [{ name: "mine:latest", remote_host: "https://ollama.com:443" }, { name: "qwen3:8b" }] }
          : { data: [{ id: "mine:latest" }, { id: "qwen3:8b" }] };
      return says(200, JSON.stringify(list))(request, channel);
    };
    const models = [{ id: "mine:latest", elsewhere: true }, { id: "qwen3:8b" }];
    expect((await detectLocalEngines())[0].models).toEqual(models);

    await loadProvidersForAccount("me");
    expect(await detectAndAddLocalEngines()).toBe(1);
    const [added] = Object.values(store.getState().ai.providers);
    expect(added.defaultModel).toBe("qwen3:8b");
    // The list the chat reads has it too, though `/v1/models` says nothing of it.
    await vi.waitFor(() => expect(store.getState().ai.providerStatus[added.id]?.models).toEqual(models));
  });

  it("finds nothing when nothing runs", async () => {
    expect(await detectLocalEngines()).toEqual([]);
  });

  it("gives up looking after a moment, and calls the request off", async () => {
    vi.useFakeTimers();
    engines[11434] = silent;
    const found = detectLocalEngines();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await found).toEqual([]);
    const ollama = asked.find((r) => r.port === 11434)!;
    expect(cancelled).toEqual([ollama.requestId]);
  });

  it("chats: the port comes from the address, the answer streams back", async () => {
    engines[11500] = says(200, sse({ content: "Hel" }), sse({ content: "lo" }), "data: [DONE]\n\n");
    const chunks = await collect(ask("http://127.0.0.1:11500/v1"));
    expect(chunks).toEqual([
      { type: "text", delta: "Hel" },
      { type: "text", delta: "lo" },
      { type: "done", finishReason: undefined },
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ port: 11500, method: "POST", path: "/v1/chat/completions" });
    expect(JSON.parse(asked[0].body!)).toMatchObject({ model: "llama3.2", stream: true });
    // Neither a host nor a header is handed over: those are not the page's to pick.
    expect(Object.keys(asked[0]).sort()).toEqual(["body", "method", "path", "port", "requestId"]);
  });

  it("stops at once, even when the native side has nothing more to say", async () => {
    engines[11434] = (_request, channel) => {
      channel.onmessage?.({ event: "head", status: 200 });
      channel.onmessage?.({ event: "chunk", text: sse({ content: "thinking" }) });
      return new Promise<void>(() => {});
    };
    const stop = new AbortController();
    const chunks: ChatChunk[] = [];
    for await (const chunk of ask("http://localhost:11434/v1", stop.signal)) {
      chunks.push(chunk);
      stop.abort();
    }
    expect(chunks).toEqual([
      { type: "text", delta: "thinking" },
      { type: "error", message: "Cancelled." },
    ]);
    expect(cancelled).toEqual([asked[0].requestId]);
  });

  it("stops before the first word too", async () => {
    engines[11434] = silent;
    const stop = new AbortController();
    const answer = collect(ask("http://localhost:11434/v1", stop.signal));
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    stop.abort();
    expect(await answer).toEqual([{ type: "error", message: "Cancelled." }]);
    expect(cancelled).toEqual([asked[0].requestId]);
  });

  it("asks nothing when it was stopped before it began", async () => {
    const stop = new AbortController();
    stop.abort();
    expect(await collect(ask("http://localhost:11434/v1", stop.signal))).toEqual([
      { type: "error", message: "Cancelled." },
    ]);
    expect(asked).toEqual([]);
  });

  it("shows an engine's own reason for refusing", async () => {
    engines[11434] = says(404, '{"error":{"message":"model not found"}}');
    const [chunk] = await collect(ask("http://localhost:11434/v1"));
    expect(chunk).toEqual({
      type: "error",
      message: '404: {"error":{"message":"model not found"}}',
    });
  });

  it("says what is wrong with an address that leads nowhere", async () => {
    expect(await provider("http://localhost:11434/v1").testConnection()).toEqual({
      ok: false,
      error: "Nothing answers on port 11434.",
    });
    expect(await provider("http://localhost:11434").testConnection()).toEqual({
      ok: false,
      error: "The address of an engine is its port and /v1.",
    });
  });

  it("fails, and does not wait forever, when an answer has a status that none can have", async () => {
    for (const status of [204, 999]) {
      engines[11434] = says(status, "{}");
      await expect(engineFetch("http://localhost:11434/api/tags")).rejects.toThrow();
      expect(cancelled).toEqual([asked[asked.length - 1].requestId]);
      cancelled = [];
    }
  });

  it("drops the rest of an answer its reader has given up on", async () => {
    engines[11434] = (_request, channel) => {
      channel.onmessage?.({ event: "head", status: 200 });
      return new Promise<void>(() => {});
    };
    const response = await engineFetch("http://localhost:11434/v1/models");
    await response.body!.cancel();
    expect(cancelled).toEqual([asked[0].requestId]);
  });

  it("leaves cloud providers on the HTTP plugin", async () => {
    expect(await provider("https://api.example.com/v1").listModels()).toEqual([{ id: "cloud-model" }]);
    expect(h.pluginFetch).toHaveBeenCalledWith("https://api.example.com/v1/models", expect.anything());
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it.each(["http://192.168.1.20:11434/v1", "http://localhost.example.com:11434/v1", "localhost:11434/v1"])(
    "asks neither the native side nor the plugin for %s",
    async (baseUrl) => {
      expect(await provider(baseUrl).testConnection()).toEqual({
        ok: false,
        error: expect.stringContaining("https://"),
      });
      expect(h.invoke).not.toHaveBeenCalled();
      expect(h.pluginFetch).not.toHaveBeenCalled();
    },
  );
});

describe("local engines in the browser", () => {
  it("asks them directly, as before", async () => {
    desktop(false);
    const browserFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ models: [], data: [{ id: "m" }] }),
    }));
    vi.stubGlobal("fetch", browserFetch);
    expect((await detectLocalEngines()).map((e) => e.presetId)).toEqual(["ollama", "lmstudio"]);
    expect(browserFetch).toHaveBeenCalledWith("http://localhost:11434/api/tags", expect.anything());
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.pluginFetch).not.toHaveBeenCalled();
  });
});
