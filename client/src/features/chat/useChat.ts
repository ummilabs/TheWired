import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useAppSelector, useAppDispatch } from "../../store/hooks";
import { useRetainedState } from "../../hooks/useRetainedState";
import { resolveRelaySet } from "../spaces/relaySet";
import { addEvent, indexChatMessage, hideMessage, removeChatMessage, removeEvent, indexEditedMessage } from "../../store/slices/eventsSlice";
import { selectChatMessages } from "./chatSelectors";
import { parseChannelIdPart } from "../spaces/spaceSelectors";
import { buildChatMessage, buildDeletionEvent, buildModDeletionEvent, buildChatEditEvent, buildPollEvent, type AttachmentMeta } from "../../lib/nostr/eventBuilder";
import { signAndPublish, signWithAccount } from "../../lib/nostr/publish";
import { wasRefused } from "../../lib/nostr/spaceVerdicts";
import { relayManager } from "../../lib/nostr/relayManager";
import { deleteEvent, putEvent } from "../../lib/db/eventStore";
import { EDIT_WINDOW_SECONDS, editsOf } from "./edits";
import { hostVerdict, modDeleteRefusal } from "./modDelete";
import { removePoll } from "../../store/slices/pollsSlice";
import { addRefusedPost, dropRefusedPost, type RefusedPost } from "../../store/slices/spacePostsSlice";
import { updateUserState } from "../../lib/db/userStateStore";
import { EVENT_KINDS, type NostrEvent } from "../../types/nostr";
import type { PollDraft } from "../polls/PollComposer";
import type { RootState } from "../../store";
import { selectIsEncryptedSpace } from "../../store/slices/spaceE2eeSlice";
// The sealing code (and the codec under it) loads with the first message sent
// into an encrypted space, not at startup.
const sealForSpace: typeof import("../spaces/e2ee/sealedChat").sealForSpace = async (unsigned, spaceId) =>
  (await import("../spaces/e2ee/sealedChat")).sealForSpace(unsigned, spaceId);

const NO_REFUSED: RefusedPost[] = [];

/** A message on its way out, shown in the conversation it was written in. */
interface PendingMessage {
  tempId: string;
  content: string;
  conversation: string;
}

export function useChat() {
  const dispatch = useAppDispatch();
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const activeSpaceId = useAppSelector((s) => s.spaces.activeSpaceId);
  const activeChannelId = useAppSelector((s) => s.spaces.activeChannelId);
  const hostRelay = useAppSelector(
    (s) => s.spaces.list.find((sp) => sp.id === s.spaces.activeSpaceId)?.hostRelay,
  );
  // The space's full relay set (authority + mirrors, M9): publish to all and
  // read from any, so the space survives the authority relay going offline.
  const relayUrlsKey = useAppSelector((s) =>
    (s.spaces.list.find((sp) => sp.id === s.spaces.activeSpaceId)?.relayUrls ?? []).join(","),
  );
  const relayTargets = useMemo(
    () => (hostRelay ? resolveRelaySet({ hostRelay, relayUrls: relayUrlsKey ? relayUrlsKey.split(",") : [] }) : []),
    [hostRelay, relayUrlsKey],
  );
  const messages = useAppSelector(selectChatMessages);
  // End-to-end encrypted space (docs/E2EE_SPACES.md): chat goes out sealed.
  const encrypted = useAppSelector(selectIsEncryptedSpace(activeSpaceId));

  // One view shows every channel in turn. What is being sent, answered or
  // edited belongs to the channel it was started in, and waits there.
  const channelKey = activeChannelId ?? activeSpaceId;
  const conversation = `chat:${channelKey}`;
  const [allPending, setPendingMessages] = useState<PendingMessage[]>([]);
  const pendingMessages = useMemo(
    () => allPending.filter((m) => m.conversation === conversation),
    [allPending, conversation],
  );
  // What the space's relay refused here (lib/nostr/spaceVerdicts.ts).
  const refusedPosts = useAppSelector((s) => (channelKey ? s.spacePosts.refused[channelKey] : undefined) ?? NO_REFUSED);
  const [replyTo, setReplyTo] = useRetainedState<{
    eventId: string;
    pubkey: string;
  } | null>(`reply:${conversation}`, null);
  const [editingMessage, setEditingMessage] = useRetainedState<{ event: NostrEvent; displayContent: string } | null>(
    `editing:${conversation}`,
    null,
  );
  // Both hold a copy of the message, which goes when the message is deleted.
  // Before the paint: a channel opened again must not show it once more.
  const replyGone = useAppSelector((s) => !!replyTo && !!s.events.deletedMessageIds[replyTo.eventId]);
  const editGone = useAppSelector((s) => !!editingMessage && !!s.events.deletedMessageIds[editingMessage.event.id]);
  useLayoutEffect(() => {
    if (replyGone) setReplyTo(null);
    if (editGone) setEditingMessage(null);
  }, [replyGone, editGone, setReplyTo, setEditingMessage]);

  /** Rejects when the message did not go out, so that its text is not lost. */
  const sendMessage = useCallback(
    async (content: string, mentionPubkeys?: string[], attachments?: AttachmentMeta[], emojiTags?: string[][]) => {
      if (!pubkey || !activeSpaceId || !content.trim()) return;

      const tempId = `temp_${Date.now()}_${Math.random().toString(36).slice(2)}`;

      // Optimistic: show immediately
      setPendingMessages((prev) => [
        ...prev,
        { tempId, content, conversation },
      ]);
      setReplyTo(null);

      try {
        // Extract the channel-specific ID (after the "spaceId:" prefix)
        const channelIdPart = parseChannelIdPart(activeChannelId) || undefined;

        const unsigned = buildChatMessage(
          pubkey,
          activeSpaceId,
          content,
          replyTo ?? undefined,
          channelIdPart,
          attachments,
          emojiTags,
        );

        // Add p-tags for mentioned pubkeys
        if (mentionPubkeys && mentionPubkeys.length > 0) {
          const existingPTags = new Set(
            unsigned.tags.filter((t) => t[0] === "p").map((t) => t[1]),
          );
          for (const pk of mentionPubkeys) {
            if (!existingPTags.has(pk)) {
              unsigned.tags.push(["p", pk]);
            }
          }
        }

        // Ensure every relay in the space's set is in the connection pool —
        // `relayManager.publish` silently drops targets that aren't in
        // `connections`, which would make the publish a no-op for any host that
        // isn't a bootstrap relay or in the user's NIP-65 list. Publish-to-all
        // (M9): the message lands on the authority + every mirror.
        for (const url of relayTargets) {
          relayManager.connect(url, "read+write");
        }

        if (encrypted) {
          // Attachments would upload in the clear; they return with encrypted
          // blobs. The sealed event's local pipeline pass indexes the message,
          // so nothing is hand-dispatched here.
          if (attachments?.length) throw new Error("Attachments aren't available in encrypted spaces yet.");
          await signAndPublish(
            await sealForSpace(unsigned, activeSpaceId),
            relayTargets.length ? relayTargets : undefined,
          );
        } else {
          const signed = await signAndPublish(
            unsigned,
            relayTargets.length ? relayTargets : undefined,
          );

          // Add to store — index by channel composite key for per-channel scoping
          if (!wasRefused(signed.id)) {
            dispatch(addEvent(signed));
            dispatch(
              indexChatMessage({ groupId: activeChannelId ?? activeSpaceId, eventId: signed.id }),
            );
          }
        }
      } catch (err) {
        console.error("[chat] sendMessage failed", err);
        // One text cannot answer two messages: then it answers none.
        setReplyTo((now) => (now && replyTo && now.eventId !== replyTo.eventId ? null : (now ?? replyTo)));
        throw err;
      } finally {
        setPendingMessages((prev) =>
          prev.filter((m) => m.tempId !== tempId),
        );
      }
    },
    [pubkey, activeSpaceId, activeChannelId, conversation, replyTo, setReplyTo, relayTargets, encrypted, dispatch],
  );

  /** Publish a NIP-88 poll into the active channel. The local pipeline pass in
   *  signAndPublish indexes it into the chat timeline — no hand-dispatch. */
  const sendPoll = useCallback(
    async (draft: PollDraft) => {
      if (!pubkey || !activeSpaceId) return;

      try {
        const channelIdPart = parseChannelIdPart(activeChannelId) || undefined;
        const unsigned = buildPollEvent(pubkey, draft.question, draft.options, {
          pollType: draft.pollType,
          endsAt: draft.endsAt,
          relays: relayTargets,
          spaceId: activeSpaceId,
          channelId: channelIdPart,
        });

        for (const url of relayTargets) {
          relayManager.connect(url, "read+write");
        }
        await signAndPublish(
          unsigned,
          relayTargets.length ? relayTargets : undefined,
        );
      } catch (err) {
        console.error("[chat] sendPoll failed", err);
      }
    },
    [pubkey, activeSpaceId, activeChannelId, relayTargets],
  );

  /** Send something the relay refused once more: the same words, tags and
   *  files, dated now. It may be refused again, and then it is back. */
  const resendRefused = useCallback(
    async (post: RefusedPost) => {
      if (!pubkey || !activeSpaceId || !channelKey) return;
      const { id, kind, tags, content } = post.event;
      const unsigned = { pubkey, kind, tags, content, created_at: Math.floor(Date.now() / 1000) };
      dispatch(dropRefusedPost(id));
      try {
        for (const url of relayTargets) relayManager.connect(url, "read+write");
        await signAndPublish(
          encrypted ? await sealForSpace(unsigned, activeSpaceId) : unsigned,
          relayTargets.length ? relayTargets : undefined,
        );
      } catch (err) {
        // Not signed, so not sent either: nothing written may get lost.
        dispatch(addRefusedPost({ channelKey, post }));
        throw err;
      }
    },
    [pubkey, activeSpaceId, channelKey, relayTargets, encrypted, dispatch],
  );

  const discardRefused = useCallback((eventId: string) => dispatch(dropRefusedPost(eventId)), [dispatch]);

  /** Hide a message locally (delete for me) */
  const deleteMessageForMe = useCallback(
    async (eventId: string) => {
      dispatch(hideMessage(eventId));
      // Persist to IndexedDB
      await updateUserState<Record<string, true>>("deletedMessageIds", (ids) => ({ ...ids, [eventId]: true }));
    },
    [dispatch],
  );

  /** The edits of a message that are here. They hold its words, so a deletion
   *  names them too, or the relay would keep what it was changed to. */
  const loadedEdits = useCallback(
    (eventId: string) =>
      dispatch((_: unknown, getState: () => RootState) => {
        const { entities } = getState().events;
        const message = entities[eventId];
        return message ? editsOf(Object.values(entities), message) : [];
      }),
    [dispatch],
  );

  /** Publish a kind:5 deletion event (delete for everyone) */
  const deleteMessageForEveryone = useCallback(
    async (eventId: string, kind: number = EVENT_KINDS.CHAT_MESSAGE) => {
      if (!pubkey || !activeSpaceId) return;
      const unsigned = buildDeletionEvent(
        pubkey,
        { eventIds: [eventId, ...loadedEdits(eventId).map((e) => e.id)] },
        undefined,
        [String(kind)],
      );
      // Add h-tag so the deletion event matches the space's subscription filter
      unsigned.tags.push(["h", activeSpaceId]);
      await signAndPublish(unsigned, relayTargets.length ? relayTargets : undefined);
      // Also hide locally
      dispatch(hideMessage(eventId));
      if (activeChannelId) {
        dispatch(removeChatMessage({ contextId: activeChannelId, eventId }));
      }
    },
    [pubkey, activeSpaceId, relayTargets, dispatch, activeChannelId, loadedEdits],
  );

  /** Publish a kind:9005 moderator deletion event. Only the space's host relay
   *  knows who may moderate, so its verdict decides: the message is hidden once
   *  that relay accepts, and a refusal throws (nothing is hidden) instead of
   *  removing the message on this screen alone. */
  const modDeleteMessage = useCallback(
    async (eventId: string) => {
      if (!pubkey || !activeSpaceId) return;
      if (!hostRelay) throw new Error("This space has no relay to delete from.");
      const signed = await signWithAccount(buildModDeletionEvent(pubkey, activeSpaceId, [eventId, ...loadedEdits(eventId).map((e) => e.id)]));
      for (const url of relayTargets) relayManager.connect(url, "read+write");
      const results = await relayManager.publishWithConfirmation(signed, relayTargets);
      const verdict = hostVerdict(results, hostRelay);
      if (!verdict) throw new Error("The space's relay didn't answer. Try again.");
      if (!verdict.success) throw new Error(modDeleteRefusal(verdict.message));

      dispatch(hideMessage(eventId));
      dispatch(removeEvent(eventId));
      // A no-op unless it was a poll. The relay's echo of this 9005 finds the
      // entity already gone, so the inbound path won't clear the votes for us.
      dispatch(removePoll(eventId));
      if (activeChannelId) {
        dispatch(removeChatMessage({ contextId: activeChannelId, eventId }));
      }
      deleteEvent(eventId).catch(() => {});
      putEvent(signed).catch(() => {});
    },
    [pubkey, activeSpaceId, hostRelay, relayTargets, dispatch, activeChannelId, loadedEdits],
  );

  /** Edit a chat message (within a day). Rejects when the edit did not
   *  go out; the message is then still being edited. */
  const editMessage = useCallback(
    async (originalEvent: NostrEvent, newContent: string) => {
      if (!pubkey || !activeSpaceId) return;

      // Only the app holds to this; the relay takes an edit at any age.
      const age = Math.floor(Date.now() / 1000) - originalEvent.created_at;
      if (age > EDIT_WINDOW_SECONDS) throw new Error("A message can be changed for 24 hours.");

      const channelIdPart = parseChannelIdPart(activeChannelId) || undefined;
      const unsigned = buildChatEditEvent(
        pubkey,
        activeSpaceId,
        originalEvent.id,
        newContent,
        channelIdPart,
        Math.max(originalEvent.created_at, ...loadedEdits(originalEvent.id).map((e) => e.created_at)),
      );

      setEditingMessage(null);
      try {
        if (encrypted) {
          // The edit is sealed like any message; the pipeline applies it.
          await signAndPublish(
            await sealForSpace(unsigned, activeSpaceId),
            relayTargets.length ? relayTargets : undefined,
          );
          return;
        }
        const signed = await signAndPublish(unsigned, relayTargets.length ? relayTargets : undefined);
        if (!wasRefused(signed.id)) {
          dispatch(addEvent(signed));
          dispatch(indexEditedMessage({ originalId: originalEvent.id, editEventId: signed.id }));
        }
      } catch (err) {
        setEditingMessage((now) => now ?? editingMessage);
        throw err;
      }
    },
    [pubkey, activeSpaceId, activeChannelId, editingMessage, setEditingMessage, relayTargets, encrypted, dispatch, loadedEdits],
  );

  // Edit goes away on time: the list does not re-render on its own, so a timer
  // renews `canEdit` when the next own message leaves the window.
  const [expiries, setExpiries] = useState(0);
  useEffect(() => {
    const now = Math.floor(Date.now() / 1000);
    const next = messages.find(({ event }) => event.pubkey === pubkey && now - event.created_at <= EDIT_WINDOW_SECONDS);
    if (!next) return;
    const expiresAt = (next.event.created_at + EDIT_WINDOW_SECONDS + 1) * 1000;
    const timer = setTimeout(() => setExpiries((n) => n + 1), expiresAt - Date.now());
    return () => clearTimeout(timer);
  }, [messages, pubkey, expiries]);

  /** Check if an event is within the edit window (chat messages only —
   *  NIP-88 polls have no edit semantics). Changes with `expiries`, so rows
   *  that memoize on it ask again. */
  const canEdit = useCallback(
    (event: NostrEvent) => {
      if (event.kind !== EVENT_KINDS.CHAT_MESSAGE) return false;
      if (event.pubkey !== pubkey) return false;
      const age = Math.floor(Date.now() / 1000) - event.created_at;
      return age <= EDIT_WINDOW_SECONDS;
    },
    [pubkey, expiries],
  );

  return {
    conversation,
    messages,
    pendingMessages,
    refusedPosts,
    resendRefused,
    discardRefused,
    replyTo,
    setReplyTo,
    sendMessage,
    sendPoll,
    relayTargets,
    editingMessage,
    setEditingMessage,
    deleteMessageForMe,
    deleteMessageForEveryone,
    modDeleteMessage,
    editMessage,
    canEdit,
  };
}
