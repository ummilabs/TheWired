/**
 * HTTP transport for LLM engines.
 *
 *   - Desktop, an engine on this computer (Ollama, LM Studio, …): over IPC. In a
 *     packaged app the HTTP plugin may fetch over https only, so the native side
 *     makes the call and decides what may be asked (`ipcFetch.ts`). `tauri dev`,
 *     where the plugin could reach loopback, takes the same path on purpose: what
 *     works there works in a release.
 *   - Desktop, everything else (cloud APIs, web search): the native HTTP plugin,
 *     which bypasses browser CORS and sends arbitrary headers.
 *   - Web: the browser's `fetch`.
 */
import { ipcFetch } from "./ipcFetch";
import { isLoopbackUrl } from "./tiers";

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function engineFetch(
  url: string,
  init?: RequestInit,
): Promise<Response> {
  if (!isTauri()) return fetch(url, init);

  const target = new URL(url);
  if (target.protocol === "http:" && isLoopbackUrl(url)) {
    return ipcFetch("llm_local_request", { port: Number(target.port) || 80 }, url, init);
  }
  if (target.protocol !== "https:") {
    throw new Error("Use an https:// address, or http://localhost for an engine on this computer.");
  }
  const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
  return tauriFetch(url, init);
}

/** Fetch with a hard timeout (used for local-engine detection probes). */
export async function engineFetchWithTimeout(
  url: string,
  ms: number,
  init?: RequestInit,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await engineFetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
