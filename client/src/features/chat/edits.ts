// A chat message that was changed: one more kind 9 by its author that names it
// (`["e", <id>, "", "edit"]`, buildChatEditEvent). Both events are kept;
// whatever shows a message shows its author's latest edit.

import { withEditTags } from "@/lib/content/contentWarning";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";

/** How long an own message can be changed: as long as a direct message. Only
 *  what the app offers; an edit that arrives counts whatever its age. */
export const EDIT_WINDOW_SECONDS = 24 * 60 * 60;

/** The message an edit changes; undefined for anything else. */
export const editedBy = (event: Pick<NostrEvent, "kind" | "tags">): string | undefined =>
  event.kind === EVENT_KINDS.CHAT_MESSAGE
    ? event.tags.find((t) => t[0] === "e" && t[3] === "edit")?.[1]
    : undefined;

/** Of two edits of one message, is `a` the later one? */
export const isLaterEdit = (a: NostrEvent, b: NostrEvent): boolean =>
  a.created_at !== b.created_at ? a.created_at > b.created_at : a.id > b.id;

/** The author's edits of a message among these events. */
export const editsOf = (
  events: Iterable<NostrEvent | undefined>,
  message: Pick<NostrEvent, "id" | "pubkey">,
): NostrEvent[] => {
  const found: NostrEvent[] = [];
  for (const e of events) if (e && e.pubkey === message.pubkey && editedBy(e) === message.id) found.push(e);
  return found;
};

/** The message as it reads now: its edit's words, and a warning from either. */
export const asItReads = (
  message: NostrEvent,
  { entities, editedMessages }: {
    entities: Readonly<Record<string, NostrEvent | undefined>>;
    editedMessages: Readonly<Record<string, string>>;
  },
): NostrEvent => {
  const edit = entities[editedMessages[message.id]];
  return edit ? { ...withEditTags(message, edit.tags), content: edit.content } : message;
};
