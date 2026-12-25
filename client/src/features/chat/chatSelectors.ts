import { createSelector } from "@reduxjs/toolkit";
import type { RootState } from "../../store";
import { stableArray } from "../../store/eventSelectors";
import type { NostrEvent } from "../../types/nostr";

/** Enriched chat message with edit resolution */
export interface ChatMessageView {
  event: NostrEvent;
  isEdited: boolean;
  displayContent: string;
  /** The edit's own tags: a content warning may have come with the edit. */
  editTags: string[][] | undefined;
}

/** The view last built for each event, so a row that did not change keeps its
 *  object and the list around it can compare equal. */
const views = new WeakMap<NostrEvent, ChatMessageView>();

function viewOf(event: NostrEvent, edit: NostrEvent | undefined): ChatMessageView {
  const isEdited = !!edit;
  const displayContent = edit?.content ?? event.content;
  const editTags = edit?.tags;
  const known = views.get(event);
  if (
    known &&
    known.isEdited === isEdited &&
    known.displayContent === displayContent &&
    known.editTags === editTags
  ) {
    return known;
  }
  const view = { event, isEdited, displayContent, editTags };
  views.set(event, view);
  return view;
}

const selectChannelMessageIds = ({ spaces, events }: RootState) =>
  spaces.activeSpaceId && spaces.activeChannelId ? events.chatMessages[spaces.activeChannelId] : undefined;
const selectSpaceMessageIds = ({ spaces, events }: RootState) =>
  spaces.activeSpaceId ? events.chatMessages[spaces.activeSpaceId] : undefined;

/** Select chat message events for the active channel, sorted by time ascending.
 *  The array and its rows keep their identity while other events stream in. */
export const selectChatMessages = createSelector(
  [
    selectChannelMessageIds,
    selectSpaceMessageIds,
    (state: RootState) => state.events.entities,
    (state: RootState) => state.events.editedMessages,
    (state: RootState) => state.events.deletedMessageIds,
  ],
  (channelMessages, spaceMessages, entities, editedMessages, deletedMessageIds): ChatMessageView[] => {
    // Merge channel-scoped and space-level messages.
    // Events can land under either key depending on whether channels were loaded
    // when the event arrived (bg sub races channel loading on join).
    const messageIds = channelMessages && spaceMessages
      ? [...new Set([...channelMessages, ...spaceMessages])]
      : channelMessages ?? spaceMessages ?? [];
    return messageIds
      .filter((id) => !deletedMessageIds[id] && !!entities[id])
      // Resolve edit: check if there's an edit event for this message
      .map((id) => viewOf(entities[id], entities[editedMessages[id]]))
      .sort((a, b) => a.event.created_at - b.event.created_at);
  },
  stableArray,
);

/** Get the reply target from a chat message's q tag */
export function getReplyTarget(event: NostrEvent): string | undefined {
  return event.tags.find((t) => t[0] === "q")?.[1];
}
