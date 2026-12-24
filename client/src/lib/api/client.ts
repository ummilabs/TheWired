import type { EventSigner } from "@ishtarservices/core";
import { buildNip98Header, getSigner } from "./nip98";
import { WIRED_CLIENT_HEADER, wiredClientHeaderValue } from "./clientIdentity";
import { MAX_BACKOFF_SECONDS, requestQueue, type RequestPriority } from "./requestQueue";

import { getApiBaseUrl } from "./apiBase";

export { getApiBaseUrl, setApiBaseUrl } from "./apiBase";

interface RequestOptions {
  method?: string;
  body?: unknown;
  auth?: boolean;
  signal?: AbortSignal;
  priority?: RequestPriority;
  /** NIP-98-sign as this key instead of the account (a shared-project key). */
  signer?: EventSigner;
}

interface ApiResponse<T> {
  data: T;
  meta?: Record<string, unknown>;
}

interface ApiError {
  error: string;
  code: string;
}

export class ApiRequestError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

/**
 * In-flight GET request deduplication.
 * When multiple components request the same URL concurrently, they share a
 * single network request instead of each firing independently.
 * Only applies to GET (read) requests — writes always execute individually.
 * Each entry names its account: a request can still be waiting for its second
 * attempt when another account signs in, and that one must not get its answer.
 */
const inflightGets = new Map<string, { account: unknown; answer: Promise<ApiResponse<unknown>> }>();

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<ApiResponse<T>> {
  const { method = "GET", body, auth = true, signal, priority = "normal", signer } = opts;
  const url = `${getApiBaseUrl()}${path}`;
  // A GET signed by another key is a different request; never share it.
  const dedupe = method === "GET" && !signer;
  const account = getSigner();

  // Deduplicate concurrent GET requests to the same path
  if (dedupe) {
    const inflight = inflightGets.get(path);
    if (inflight && inflight.account === account) return inflight.answer as Promise<ApiResponse<T>>;
  }

  const promise = apiExecute<T>(url, account, { method, body, auth, signal, priority, signer });

  if (dedupe) {
    inflightGets.set(path, { account, answer: promise });
    // The .finally() chain creates a derived promise that also rejects when
    // the original rejects. Swallow it — callers handle errors via `promise`.
    promise.finally(() => inflightGets.delete(path)).catch(() => {});
  }

  return promise;
}

async function apiExecute<T>(
  url: string,
  account: unknown,
  opts: Required<Pick<RequestOptions, "method" | "auth" | "priority">> &
    Pick<RequestOptions, "body" | "signal" | "signer">,
): Promise<ApiResponse<T>> {
  const { method, body, auth, signal, priority, signer } = opts;

  const headers: Record<string, string> = {};
  // The string that is signed is the string that is sent.
  const sent = body ? JSON.stringify(body) : undefined;

  // Only set Content-Type when sending a body — Fastify rejects
  // Content-Type: application/json with an empty body as a parse error (400).
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  // Once for each attempt: the gateway takes a signed event a single time, also
  // when it then refuses the request for being over the limit.
  const sign = async () => {
    headers["Authorization"] = await buildNip98Header(url, method, { signer, body: sent });
    headers[WIRED_CLIENT_HEADER] = wiredClientHeaderValue();
  };

  if (auth) {
    try {
      await sign();
    } catch {
      // No signer available, send unauthenticated
    }
  }

  let repeat = false;
  const send = async (): Promise<ApiResponse<T>> => {
    const response = await fetch(url, {
      method,
      headers,
      body: sent,
      signal,
    });

    if (response.status === 429) {
      // Seconds. Without the header, or with one that is not a number, take
      // the longest pause.
      const wait = Number(response.headers.get("Retry-After")) || MAX_BACKOFF_SECONDS;
      requestQueue.triggerGlobalBackoff(wait);
      repeat = wait <= MAX_BACKOFF_SECONDS;
    }

    if (!response.ok) {
      const err: ApiError = await response.json().catch(() => ({
        error: response.statusText,
        code: "UNKNOWN",
      }));
      throw new ApiRequestError(response.status, err.code, err.error);
    }

    return (await response.json()) as ApiResponse<T>;
  };

  try {
    return await requestQueue.enqueue(send, priority);
  } catch (err) {
    // Only a 429 is sent again, and only once: it means the server did nothing,
    // so a write cannot happen twice. After any other failure it may have acted.
    // A limit that lasts longer than the queue's pause is reported at once: a
    // change made a minute later would surprise the person, or undo a newer one.
    if (!repeat) throw err;
    await requestQueue.enqueue(async () => {}, priority); // the pause is over
    if (headers["Authorization"]) {
      // Not for an account that is gone by now, and never without a signature.
      if (getSigner() !== account) throw err;
      await sign().catch(() => {
        throw err;
      });
    }
    return requestQueue.enqueue(send, priority);
  }
}
