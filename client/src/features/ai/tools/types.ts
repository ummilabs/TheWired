/**
 * Tool registry types. A `ToolDef` is fed to providers as an OpenAI/Anthropic
 * tool schema; on a call we run it locally. READ tools return data (framed as
 * untrusted); WRITE tools NEVER act — they register a PendingWrite for the human
 * gate and return an "awaiting approval" result so the provider's tool contract
 * is satisfied. (master plan §8; agentic-safety research checklist.)
 */
export interface ToolContext {
  conversationId: string;
  /** Assistant message that emitted the tool call. */
  messageId: string;
  /** The originating provider tool-call id (kept on PendingWrites as a field —
   *  never used as their identity, see audit #48). */
  toolCallId: string;
  /** Fires when this call is over: the turn was stopped (Stop, logout), or the
   *  tool ran out of time. Tools that wait for something pass it on, so the
   *  request behind them ends too (audit #94). */
  signal?: AbortSignal;
}

export interface ToolRunResult {
  /** Text fed back to the model as the tool result. */
  output: string;
  /** Explicit failure flag — preferred over sniffing the output for "Error" (a
   *  legitimate result could start with that word). Defaults handled by callers. */
  isError?: boolean;
  /** The call made no sense: no such tool, or arguments that aren't what it
   *  takes. Not set when a tool ran and failed. */
  malformed?: boolean;
  /** Set by write tools — the PendingWrite registered for human approval. */
  pendingWriteId?: string;
}

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema for arguments. */
  parameters: Record<string, unknown>;
  access: "read" | "write";
  run(
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): ToolRunResult | Promise<ToolRunResult>;
}
