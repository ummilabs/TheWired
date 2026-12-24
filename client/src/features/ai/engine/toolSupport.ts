/**
 * Models that cannot use tools, found out by trying. Many small models can't:
 * the engine refuses a request that offers tools, or the model answers with
 * calls no tool can make sense of. What was found is kept on this computer, so
 * from then on the model is asked without tools right away.
 */
import type { ChatChunk, ChatOptions, EngineChatMessage, LLMProvider } from "./types";

const STORAGE_KEY = "thewired_ai_models_without_tools";
/** People try many models and drop most of them; the oldest is forgotten first. */
const MAX_REMEMBERED = 100;

function remembered(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

const keyOf = (providerId: string, model: string) => `${providerId} ${model}`;

export function canUseTools(providerId: string, model: string): boolean {
  return !remembered().includes(keyOf(providerId, model));
}

export function rememberWithoutTools(providerId: string, model: string): void {
  const key = keyOf(providerId, model);
  const keys = [...remembered().filter((k) => k !== key), key].slice(-MAX_REMEMBERED);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(keys));
  } catch {
    /* storage unavailable: it is found out again next time */
  }
}

/** Let every model try tools again (a newer version of a model may have learned). */
export function forgetModelsWithoutTools(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* storage unavailable: nothing was kept */
  }
}

/**
 * Ollama says "<model> does not support tools", OpenRouter "No endpoints found
 * that support tool use", others something else again. So any error about tools
 * is taken as a hint; an answer to the same question without them is the proof.
 */
const ABOUT_TOOLS = /\b(tools?|function[ _-]?call(s|ing)?)\b/i;

/**
 * Put a question to a model. If it is refused because tools were offered, ask
 * again without them. `onCannot` is called when that second question is answered.
 */
export async function* chatOfferingTools(
  provider: LLMProvider,
  messages: EngineChatMessage[],
  opts: ChatOptions,
  onCannot: () => void,
): AsyncIterable<ChatChunk> {
  let refused = false;
  let first = true;
  for await (const chunk of provider.chat(messages, opts)) {
    refused =
      first &&
      chunk.type === "error" &&
      ABOUT_TOOLS.test(chunk.message) &&
      !!opts.tools?.length &&
      !opts.signal?.aborted;
    if (refused) break;
    first = false;
    yield chunk;
  }
  if (!refused) return;

  first = true;
  for await (const chunk of provider.chat(messages, { ...opts, tools: undefined })) {
    if (first && chunk.type !== "error") onCannot();
    first = false;
    yield chunk;
  }
}
