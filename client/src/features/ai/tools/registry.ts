/**
 * Tool registry + executor. Write tools are only advertised to the model when a
 * signer is present (read-only logins get reads only), and write execution is
 * re-checked at run time (defense in depth). The executor parses model-supplied
 * JSON args and dispatches to the matching ToolDef.
 */
import { store } from "@/store";
import type { ToolDefinition } from "../engine/types";
import type { ToolContext, ToolDef, ToolRunResult } from "./types";
import { READ_TOOLS } from "./readTools";
import { WRITE_TOOLS } from "./writeTools";
import { webSearchTool, isWebSearchConfigured } from "./webSearch";

// web_search is always resolvable by the executor; it's only ADVERTISED to the
// model when configured (see getActiveTools).
const ALL_TOOLS: ToolDef[] = [...READ_TOOLS, webSearchTool, ...WRITE_TOOLS];

function hasSigner(): boolean {
  const s = store.getState().identity;
  return s.signerType !== null && !!s.pubkey;
}

/** Tools to advertise this turn. Writes require a signer; web_search requires
 *  the feature enabled + a key loaded. */
export function getActiveTools(): ToolDef[] {
  const tools: ToolDef[] = [...READ_TOOLS];
  if (isWebSearchConfigured()) tools.push(webSearchTool);
  if (hasSigner()) tools.push(...WRITE_TOOLS);
  return tools;
}

export function toToolDefinitions(tools: ToolDef[]): ToolDefinition[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
}

/** The longest a tool may keep a conversation waiting. Reads answer from memory;
 *  what goes over the network can wait for an answer that never comes. */
export const TOOL_TIMEOUT_MS = 30_000;

/** Result of a call the user stopped. The turn ends with it, but the call needs
 *  a result all the same: history with an unanswered call is refused by providers. */
const STOPPED_RESULT: ToolRunResult = {
  output: "Cancelled — the user stopped this turn while the tool was running.",
  isError: true,
};

/**
 * Run a tool until it answers, the turn is stopped, or its time is up, whichever
 * comes first. The tool's own signal fires in the last two cases; the answer of
 * a tool that carries on regardless goes nowhere.
 */
function runWithinLimits(
  tool: ToolDef,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolRunResult> {
  if (ctx.signal?.aborted) return Promise.resolve(STOPPED_RESULT);
  return new Promise((resolve, reject) => {
    const call = new AbortController();
    const done = () => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onStop);
    };
    const giveUp = (result: ToolRunResult) => {
      done();
      resolve(result);
      call.abort();
    };
    const onStop = () => giveUp(STOPPED_RESULT);
    const timer = setTimeout(
      () =>
        giveUp({
          output: `Error: ${tool.name} did not answer within ${TOOL_TIMEOUT_MS / 1000} seconds and was stopped. Answer without it, or tell the user it is not responding.`,
          isError: true,
        }),
      TOOL_TIMEOUT_MS,
    );
    ctx.signal?.addEventListener("abort", onStop, { once: true });
    void (async () => tool.run(args, { ...ctx, signal: call.signal }))().then(
      (result) => {
        done();
        resolve(result);
      },
      (error: unknown) => {
        done();
        reject(error);
      },
    );
  });
}

/** Execute one tool call. Never throws, and always answers: errors, a stopped
 *  turn and a tool that hangs all come back as tool output. */
export async function runTool(
  name: string,
  argsJson: string,
  ctx: ToolContext,
): Promise<ToolRunResult> {
  const tool = ALL_TOOLS.find((t) => t.name === name);
  if (!tool) return { output: `Error: unknown tool "${name}".`, isError: true };
  if (tool.access === "write" && !hasSigner()) {
    return { output: "Error: writing requires a signer; this account is read-only.", isError: true };
  }
  let args: Record<string, unknown> = {};
  if (argsJson && argsJson.trim()) {
    try {
      args = JSON.parse(argsJson);
    } catch {
      return { output: `Error: arguments for ${name} were not valid JSON.`, isError: true };
    }
  }
  try {
    return await runWithinLimits(tool, args, ctx);
  } catch (e) {
    return {
      output: `Error running ${name}: ${e instanceof Error ? e.message : String(e)}`,
      isError: true,
    };
  }
}
