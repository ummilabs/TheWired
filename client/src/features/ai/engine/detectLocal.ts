import type { AIModelInfo } from "@/types/ai";
import { engineFetchWithTimeout } from "./httpFetch";

/**
 * Probe for locally-running engines. Ollama runs an always-on daemon at :11434;
 * LM Studio's server is manual and often off. Short timeouts keep the UI snappy
 * when nothing is there. On the web build these may fail to CORS — that's fine,
 * detection is desktop-first.
 */
export interface DetectedEngine {
  presetId: "ollama" | "lmstudio";
  label: string;
  baseUrl: string;
  models: AIModelInfo[];
}

const PROBE_TIMEOUT_MS = 700;

export async function detectLocalEngines(): Promise<DetectedEngine[]> {
  const [ollama, lmstudio] = await Promise.all([
    detectOllama(),
    detectLmStudio(),
  ]);
  return [ollama, lmstudio].filter((e): e is DetectedEngine => e !== null);
}

/**
 * What the Ollama at an engine's address offers, or null if none answers there.
 * Some of its models run on Ollama's servers. Only this list says so for all of
 * them (`remote_host`); `/v1/models` has no more than their names.
 */
export async function ollamaModels(baseUrl: string): Promise<AIModelInfo[] | null> {
  try {
    const res = await engineFetchWithTimeout(new URL("/api/tags", baseUrl).href, PROBE_TIMEOUT_MS);
    if (!res.ok) return null;
    const json = (await res.json()) as { models?: { name: string; remote_host?: string }[] };
    return (json.models ?? []).map((m) =>
      m.remote_host ? { id: m.name, elsewhere: true } : { id: m.name },
    );
  } catch {
    return null;
  }
}

async function detectOllama(): Promise<DetectedEngine | null> {
  const baseUrl = "http://localhost:11434/v1";
  const models = await ollamaModels(baseUrl);
  return models && { presetId: "ollama", label: "Ollama (local)", baseUrl, models };
}

async function detectLmStudio(): Promise<DetectedEngine | null> {
  try {
    const res = await engineFetchWithTimeout(
      "http://localhost:1234/v1/models",
      PROBE_TIMEOUT_MS,
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: { id: string }[] };
    return {
      presetId: "lmstudio",
      label: "LM Studio (local)",
      baseUrl: "http://localhost:1234/v1",
      models: (json.data ?? []).map((m) => ({ id: m.id })),
    };
  } catch {
    return null;
  }
}
