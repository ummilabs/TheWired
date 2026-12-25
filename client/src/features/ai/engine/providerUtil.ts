/**
 * Small helpers shared by the provider adapters (Anthropic + OpenAI-compat) so
 * the error-normalization and content-flattening logic lives in one place.
 */

/** Normalize a thrown value into a user-facing string (Abort → "Cancelled."). */
export function describeError(e: unknown): string {
  if (e instanceof DOMException && e.name === "AbortError") return "Cancelled.";
  return e instanceof Error ? e.message : String(e);
}

/**
 * The arguments of a tool call as the object they have to be, or null if the
 * model wrote something else. A call without arguments has an empty object.
 */
export function toolArguments(json: string): Record<string, unknown> | null {
  if (!json.trim()) return {};
  try {
    const args: unknown = JSON.parse(json);
    return args !== null && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const HALF_AN_EMOJI = /[\u{D800}-\u{DFFF}]/gu;

/**
 * The JSON of a request. The assistant cuts texts to length, now and then
 * through the middle of an emoji, and a strict reader refuses the whole request
 * over the half that is left.
 */
export function requestJSON(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "string" ? v.replace(HALF_AN_EMOJI, "\u{FFFD}") : v,
  );
}

/** Flatten an EngineChatMessage's content (a string, or content parts) to text. */
export function contentToText(
  content: string | { type: string; text?: string }[],
): string {
  if (typeof content === "string") return content;
  return content
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join("");
}
