/**
 * The check before anything of a chat leaves for a model. Every request of a
 * turn passes it with the messages it carries, and so do the actions that take
 * messages away before they send.
 */
import { store } from "@/store";
import type { AIConversation, AIMessage } from "@/types/ai";
import { askBeforeDMs } from "../context/dmConsent";
import {
  getDefaultProviderAndModel,
  getProvider,
  getProviderConfig,
  providerNeedsKey,
  runsOnThisComputer,
} from "./llmManager";
import type { DefaultChoice } from "./tiers";
import type { LLMProvider } from "./types";

/** What a chat is answered with: its own choice, else the default for new chats. */
export function chatTarget({ providerId, model }: AIConversation): DefaultChoice | null {
  return providerId && model ? { providerId, model } : getDefaultProviderAndModel();
}

/** The messages of a chat that are loaded, in order. */
export function chatMessages(conversationId: string): AIMessage[] {
  const { ai } = store.getState();
  return (ai.messagesByConversation[conversationId] ?? [])
    .map((id) => ai.messages.entities[id])
    .filter((m): m is AIMessage => !!m);
}

const holdsDirectMessages = ({ context }: AIMessage) =>
  context?.kind === "dm" || context?.kind === "dmConversation";

/**
 * The provider these messages may go to now, or why they may not, in words for
 * the person. Direct messages go to a model on another computer only with the
 * person's yes, which this waits for: one place for all the ways a chat about
 * them can come to such a model.
 */
export async function clearToSend(
  target: DefaultChoice | null,
  messages: AIMessage[],
  signal?: AbortSignal,
): Promise<{ provider: LLMProvider } | { problem: string }> {
  if (!target) return { problem: "Choose a model below the message box first." };
  const { providerId, model } = target;
  const provider = getProvider(providerId);
  if (!provider) {
    // Not the default instead: that could send a chat with a local model to the cloud.
    return {
      problem: "The provider this chat uses is no longer set up. Choose another model below the message box.",
    };
  }
  const providerLabel = getProviderConfig(providerId)?.label ?? "this provider";
  if (providerNeedsKey(providerId)) {
    return { problem: `Add an API key for ${providerLabel} in Settings → AI to start chatting.` };
  }
  if (
    messages.some(holdsDirectMessages) &&
    !(await runsOnThisComputer(providerId, model)) &&
    !(await askBeforeDMs({ providerId, providerLabel, model }, signal))
  ) {
    return {
      problem: `Nothing was sent. This chat contains direct messages, and ${model} runs on another computer. Choose a model that runs on this one below the message box, or send again and allow it.`,
    };
  }
  return { provider };
}
