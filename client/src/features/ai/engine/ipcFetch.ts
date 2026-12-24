/**
 * `fetch` for engines on this computer, carried over IPC: the native side makes
 * the HTTP call and streams the answer back. In a packaged app the HTTP plugin
 * is not allowed to reach loopback, and with this it does not need to be.
 *
 * Two native commands answer the same way:
 *   - `llm_request`: the built-in engine. Its address and key are known to the
 *     native side only (`managedEngine.ts`).
 *   - `llm_local_request`: an engine the person runs, such as Ollama or LM
 *     Studio. This side names a port and one of three fixed routes; the native
 *     side decides the rest (`src-tauri/src/llm/local.rs`).
 */
import { Channel, invoke } from "@tauri-apps/api/core";
import { nanoid } from "nanoid";
import type { ManagedEngineError, ManagedErrorCode } from "@/types/ai";

const ERROR_CODES: readonly ManagedErrorCode[] = [
  "unsupported_platform",
  "insufficient_memory",
  "insufficient_disk",
  "hash_mismatch",
  "engine_invalid",
  "network",
  "cancelled",
  "not_installed",
  "unknown_model",
  "busy",
  "startup_failed",
  "port_unavailable",
  "crashed",
  "not_running",
  "model_mismatch",
  "not_allowed",
  "unexpected_response",
  "io",
];

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Normalize whatever an engine command rejected with into a typed error. */
export function toManagedError(e: unknown): ManagedEngineError {
  if (e && typeof e === "object") {
    const raw = e as Record<string, unknown>;
    const code = ERROR_CODES.find((c) => c === raw.code);
    if (code && typeof raw.message === "string") {
      return {
        code,
        message: raw.message,
        neededBytes: num(raw.needed_bytes),
        availableBytes: num(raw.available_bytes),
      };
    }
    if (e instanceof Error) return { code: "io", message: e.message };
  }
  return { code: "io", message: typeof e === "string" ? e : "Something went wrong." };
}

type RawProxyEvent =
  | { event: "head"; status: number }
  | { event: "chunk"; text: string }
  | { event: "end" };

/** An abort looks the same here as from a real `fetch`. */
function abortError(): DOMException {
  return new DOMException("The request was aborted.", "AbortError");
}

/**
 * Only the method, the path of `url` and the body are passed on: headers stay
 * here, and which host a request goes to is not this side's choice. `args` is
 * what `command` wants besides those.
 */
export async function ipcFetch(
  command: "llm_request" | "llm_local_request",
  args: Record<string, unknown>,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  if (signal?.aborted) throw abortError();

  const requestId = nanoid();
  const stopNative = () => {
    void invoke("llm_request_cancel", { requestId }).catch(() => {});
  };

  return new Promise<Response>((resolve, reject) => {
    /** The answer is over for this side: read to its end, failed or stopped. */
    let settled = false;
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      },
      // The reader wants no more of it (an answer that is no event stream).
      cancel() {
        settled = true;
        stopNative();
      },
    });
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
      body.error(error);
    };

    const encoder = new TextEncoder();
    const channel = new Channel<RawProxyEvent>();
    channel.onmessage = (event) => {
      if (settled) return;
      if (event.event === "head") {
        try {
          resolve(new Response(stream, { status: event.status }));
        } catch (e) {
          // A status that no answer has, or none with a body.
          fail(e);
          stopNative();
        }
      } else if (event.event === "chunk") body.enqueue(encoder.encode(event.text));
      else {
        settled = true;
        body.close();
      }
    };

    // Stop takes effect on this side at once, whether or not the native side has
    // anything to say about it.
    const onAbort = () => {
      fail(abortError());
      stopNative();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    void invoke<void>(command, {
      ...args,
      requestId,
      method: (init?.method ?? "GET").toUpperCase(),
      path: new URL(url).pathname,
      body: typeof init?.body === "string" ? init.body : null,
      onEvent: channel,
    })
      .catch((e: unknown) => fail(new Error(toManagedError(e).message)))
      .finally(() => signal?.removeEventListener("abort", onAbort));
  });
}
