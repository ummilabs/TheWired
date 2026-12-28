/**
 * Imperative conversation actions shared by the chat UI. Mirrors the
 * walletManager style: dispatches to Redux + writes through to IndexedDB, with
 * id/timestamp generation kept out of reducers. Streaming is delegated to
 * `streamRunner`.
 */
import { nanoid } from "nanoid";
import { store } from "@/store";
import {
  upsertConversation,
  setActiveConversation,
  addMessage,
  removeConversation,
  removePendingWrite,
  renameConversation,
  setConversations,
  setConversationMessages,
  setConversationModel,
  setPendingWrites,
  removeMessage,
  evictConversationMessages,
} from "@/store/slices/aiSlice";
import {
  putConversation,
  putMessage,
  deleteBlankConversations,
  deleteConversation as dbDeleteConversation,
  deleteMessage as dbDeleteMessage,
  getConversationsForAccount,
  getMessagesForConversation,
} from "@/lib/db/aiConversationStore";
import { deletePendingWrite, loadPendingWritesForAccount } from "@/lib/db/aiPendingWriteStore";
import type { AIContext, AIConversation, AIMessage } from "@/types/ai";
import { partsToText } from "./engine/buildEngineMessages";
import { chatMessages, chatTarget, clearToSend } from "./engine/sendCheck";
import { runTurn, stopTurn } from "./engine/streamRunner";
import { syncArtifactsForMessage } from "./artifacts/artifactSync";

/** The title of a chat nobody has named or written in. */
const NEW_CHAT_TITLE = "New chat";

function account(): string | null {
  return store.getState().identity.pubkey;
}

/** Load all conversations (and persisted pending writes) for an account into
 *  Redux on login. */
export async function loadConversationsForAccount(pubkey: string): Promise<void> {
  // Tidying up must not cost the person their list.
  await deleteBlankConversations(pubkey, NEW_CHAT_TITLE).catch(() => {});
  const conversations = await getConversationsForAccount(pubkey);
  if (account() !== pubkey) return;
  // A chat that is listed by now was begun while the stored ones were read.
  const { entities } = store.getState().ai.conversations;
  store.dispatch(setConversations([...Object.values(entities), ...conversations.filter((c) => !entities[c.id])]));
  // Drafts awaiting approval survive a reload; stale ones hydrate as expired
  // (unsignable) — audit #98.
  const pendingWrites = await loadPendingWritesForAccount(pubkey);
  if (account() !== pubkey) return;
  store.dispatch(setPendingWrites(pendingWrites));
}

/** A persisted assistant bubble that would neither render content nor survive
 *  serialization: no text, no reasoning, no tool calls. Pre-fix builds persisted
 *  these for failed turns; replayed, each one 400s the conversation (audit #11). */
function isJunkAssistantBubble(m: AIMessage): boolean {
  return (
    m.role === "assistant" &&
    partsToText(m.parts).trim() === "" &&
    !m.reasoning?.trim() &&
    !m.toolCalls?.length
  );
}

/** Lazy-load a conversation's persisted messages (read-first on open). Artifacts
 *  are re-derived from message text (deterministic ids) so they survive reload. */
export async function hydrateConversation(conversationId: string): Promise<void> {
  if (store.getState().ai.hydratedConversations.includes(conversationId)) return;
  const stored = await getMessagesForConversation(conversationId);
  // Scrub junk persisted by pre-fix builds (empty error bubbles) — delete the
  // stored rows so the conversation heals permanently, not just per-hydrate.
  const junk = stored.filter(isJunkAssistantBubble);
  for (const m of junk) void dbDeleteMessage(m.id);
  // A message persisted as "streaming" is a checkpoint from a generation that
  // was interrupted by a reload/crash — no stream is running now, so surface its
  // partial text as a normal (complete) bubble rather than a stuck spinner.
  const messages = stored
    .filter((m) => !isJunkAssistantBubble(m))
    .map((m) => (m.status === "streaming" ? { ...m, status: "complete" as const } : m));
  store.dispatch(setConversationMessages({ conversationId, messages }));
  for (const message of messages) {
    if (message.role === "assistant") syncArtifactsForMessage(message);
  }
}

/** Is this conversation known to hold no messages? A conversation whose
 *  messages were never hydrated may still have history on disk, so only a
 *  hydrated (or just-created) empty one counts. */
function isKnownEmpty(conversationId: string): boolean {
  const s = store.getState().ai;
  return (
    !!s.conversations.entities[conversationId] &&
    s.hydratedConversations.includes(conversationId) &&
    (s.messagesByConversation[conversationId]?.length ?? 0) === 0
  );
}

/** "New chat": when the active conversation is still empty it already IS a
 *  new chat, so keep it instead of piling up blank ones. Returns the id of
 *  the conversation to show. */
export function startNewChat(): string {
  const active = store.getState().ai.activeConversationId;
  if (active && isKnownEmpty(active)) return active;
  return createConversation();
}

/** The person moved on to another conversation. A blank chat they never named
 *  leaves the list; any other only leaves memory, its messages are on disk. */
export function leaveConversation(id: string): void {
  const blank =
    isKnownEmpty(id) && store.getState().ai.conversations.entities[id]?.title === NEW_CHAT_TITLE;
  store.dispatch(blank ? removeConversation(id) : evictConversationMessages(id));
}

/** Create a new empty conversation and make it active. Returns its id. Not
 *  persisted yet: the row reaches IndexedDB with the first message, so an
 *  abandoned blank chat never does. */
export function createConversation(): string {
  const now = Date.now();
  const conversation: AIConversation = {
    id: nanoid(),
    title: NEW_CHAT_TITLE,
    providerId: null,
    model: null,
    createdAt: now,
    updatedAt: now,
  };
  store.dispatch(upsertConversation(conversation));
  store.dispatch(setActiveConversation(conversation.id));
  store.dispatch(
    setConversationMessages({ conversationId: conversation.id, messages: [] }),
  );
  return conversation.id;
}

/** Add a user message and run the assistant turn. An optional "Ask AI" context
 *  is attached to the message — shown as a chip and framed as untrusted data
 *  when the turn is sent to the model. */
export async function sendUserMessage(
  conversationId: string,
  text: string,
  context?: AIContext,
): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) return;
  const acc = account();
  const now = Date.now();

  const message: AIMessage = {
    id: nanoid(),
    conversationId,
    role: "user",
    parts: [{ type: "text", text: trimmed }],
    status: "complete",
    createdAt: now,
    ...(context ? { context } : {}),
  };
  store.dispatch(addMessage({ message, bumpUpdatedAt: now }));
  if (acc) void putMessage(message, acc);

  // Auto-title from the first user message.
  const convo = store.getState().ai.conversations.entities[conversationId];
  if (convo && (!convo.title || convo.title === NEW_CHAT_TITLE)) {
    const title = trimmed.replace(/\s+/g, " ").slice(0, 60);
    store.dispatch(renameConversation({ id: conversationId, title, updatedAt: now }));
  }
  // First message = first write of the conversation row (createConversation
  // persists nothing); later messages re-put the bumped updatedAt.
  const current = store.getState().ai.conversations.entities[conversationId];
  if (acc && current) void putConversation(current, acc);

  await runTurn(conversationId);
}

/** Set the provider + model for a conversation and persist it. */
export function setConversationModelEverywhere(
  conversationId: string,
  providerId: string,
  model: string,
): void {
  store.dispatch(setConversationModel({ conversationId, providerId, model }));
  // A still-empty chat is not on disk yet; its first message carries the
  // choice along with it.
  if (isKnownEmpty(conversationId)) return;
  const acc = account();
  const updated = store.getState().ai.conversations.entities[conversationId];
  if (acc && updated) void putConversation(updated, acc);
}

export async function deleteConversationEverywhere(id: string): Promise<void> {
  stopTurn(id); // abort an in-flight turn before its state vanishes (audit #12)
  store.dispatch(removeConversation(id));
  await dbDeleteConversation(id);
}

/**
 * Why a question that carries these messages can't be answered now; null when it
 * can. For actions that take something away before they send.
 */
async function whyNotAnswered(conversationId: string, messages: AIMessage[]): Promise<string | null> {
  const chat = store.getState().ai.conversations.entities[conversationId];
  const cleared = await clearToSend(chat ? chatTarget(chat) : null, messages);
  if ("problem" in cleared) return cleared.problem;
  // The check may have waited for the person. By now the chat can be closed or
  // deleted, or an answer be on its way: it writes into the messages that would go.
  const { ai } = store.getState();
  if (!messages.every((m) => ai.messages.entities[m.id])) return "This chat is no longer open.";
  if (ai.streamingByConversation[conversationId]) return "Wait until the answer is finished.";
  return null;
}

/**
 * Answer the last question once more. The old answer goes only when there can be
 * a new one: if there can't, this resolves to the reason.
 */
export async function regenerateLastTurn(conversationId: string): Promise<string | null> {
  const messages = chatMessages(conversationId);
  const last = messages[messages.length - 1];
  if (!last) return null;
  if (last.role === "assistant") {
    // One without any content is no loss, and the turn itself says what is wrong.
    const problem = isJunkAssistantBubble(last) ? null : await whyNotAnswered(conversationId, messages);
    if (problem) return problem;
    store.dispatch(removeMessage({ conversationId, messageId: last.id }));
    void dbDeleteMessage(last.id);
  }
  void runTurn(conversationId);
  return null;
}

/**
 * Send a message again with new words. The message and everything after it are
 * replaced, with the drafts that were proposed there. A draft that is out, or on
 * its way, stays listed: it cannot be taken back.
 *
 * Nothing goes before it is clear that there can be an answer: if there can't,
 * this resolves to the reason.
 */
export async function resendUserMessage(message: AIMessage, text: string): Promise<string | null> {
  if (!text.trim()) return "Write something first.";
  const { conversationId } = message;
  const messages = chatMessages(conversationId);
  const before = messages.slice(0, messages.findIndex((m) => m.id === message.id));
  const problem = await whyNotAnswered(conversationId, [...before, message]);
  if (problem) return problem;

  const { ai } = store.getState();
  const ids = ai.messagesByConversation[conversationId] ?? [];
  const replaced = ids.slice(ids.indexOf(message.id));
  for (const id of ai.pendingWriteIdsByConversation[conversationId] ?? []) {
    const { messageId, status } = ai.pendingWrites[id];
    if (!replaced.includes(messageId) || status === "publishing" || status === "done") continue;
    store.dispatch(removePendingWrite(id));
    void deletePendingWrite(id);
  }
  for (const messageId of replaced) {
    store.dispatch(removeMessage({ conversationId, messageId }));
    void dbDeleteMessage(messageId);
  }
  void sendUserMessage(conversationId, text, message.context);
  return null;
}

export async function renameConversationEverywhere(
  id: string,
  title: string,
): Promise<void> {
  const now = Date.now();
  store.dispatch(renameConversation({ id, title: title.slice(0, 80), updatedAt: now }));
  const acc = account();
  const updated = store.getState().ai.conversations.entities[id];
  if (acc && updated) void putConversation(updated, acc);
}
