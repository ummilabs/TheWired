import { Fragment, useEffect, useLayoutEffect, useRef, useCallback, useState, useMemo } from "react";
import { useStore } from "react-redux";
import { addedLater, type DMRoomAdded } from "@ishtarservices/core";
import { useProfile } from "@/features/profile/useProfile";
import { Nip05Handle } from "@/features/profile/Nip05Handle";
import { useUserPopover } from "@/features/profile/UserPopoverContext";
import { Avatar } from "@/components/ui/Avatar";
import { DMMessage } from "./DMMessage";
import type { RetryChange } from "./DMUnsentChanges";
import { DMInput } from "./DMInput";
import { UnreadDivider } from "@/components/chat/UnreadDivider";
import { useUnreadDividerFade } from "@/components/chat/useUnreadDividerFade";
import { VirtualMessageList, type VirtualMessageListHandle } from "@/components/virtual/VirtualMessageList";
import { isNearBottom } from "@/lib/virtual/bottomPin";
import { windowInFront } from "@/lib/nostr/notificationEvaluator";
import { useWindowInFront } from "@/hooks/useWindowInFront";
import { useJumpHighlight } from "@/hooks/useJumpHighlight";
import { useDMConversation } from "./useDMConversation";
import { sendDM, sendDMFile, resendDM, editDM, deleteDMForEveryone, reactToDM, removeDMReaction, retryDMChange, sendTyping, sendReceipt } from "./dmService";
import { useFileUpload, type UploadedAttachment } from "@/hooks/useFileUpload";
import { useFriends } from "./useFriends";
import { expireTyping } from "@/store/slices/dmSlice";
import { Users } from "lucide-react";
import { usePlaybackBarSpacing } from "@/hooks/usePlaybackBarSpacing";
import { useRetainedState } from "@/hooks/useRetainedState";
import type { RootState } from "@/store";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { markConversationRead, clearDMUnreadDivider, roomTitle } from "@/store/slices/dmSlice";
import type { DMMessage as DMMessageType } from "@/store/slices/dmSlice";
import { markDMNotificationsRead } from "@/store/slices/notificationSlice";
import { getDisplayName } from "./dmUtils";
import { takeJump, useRequestedJump } from "./messageJump";
import { AlertCircle, ArrowLeft, ChevronDown, Phone, Video, X, Pencil, ArrowDown, Reply, Search, Zap } from "lucide-react";
import { useCall } from "@/features/calling/useCall";
import { useZap } from "@/features/wallet/WalletProvider";
import { SearchPanel } from "@/features/search/SearchPanel";
import type { MessageSearchResult } from "@/features/search/useMessageSearch";
import { ItemBoundary } from "@/components/ui/ErrorBoundary";

interface DMConversationProps {
  partnerPubkey: string;
  onBack: () => void;
}

/** Threshold in px: if the user is within this distance of the bottom, we auto-scroll */
const SCROLL_BOTTOM_THRESHOLD = 60;

/** Format a unix timestamp as a date separator label */
function formatDateLabel(ts: number): string {
  const date = new Date(ts * 1000);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86400000);
  const msgDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());

  if (msgDate.getTime() === today.getTime()) return "Today";
  if (msgDate.getTime() === yesterday.getTime()) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
}

/** Check whether two timestamps fall on different calendar days */
function isDifferentDay(ts1: number, ts2: number): boolean {
  const d1 = new Date(ts1 * 1000);
  const d2 = new Date(ts2 * 1000);
  return (
    d1.getFullYear() !== d2.getFullYear() ||
    d1.getMonth() !== d2.getMonth() ||
    d1.getDate() !== d2.getDate()
  );
}

/** One row of the conversation: a message and what is drawn above it. */
interface DMRow {
  msg: DMMessageType;
  isGrouped: boolean;
  showDateSeparator: boolean;
  /** Who was brought into the room with this message, or after the last one. */
  added: DMRoomAdded[];
  addedAfter?: DMRoomAdded[];
}

function PersonName({ pubkey }: { pubkey: string }) {
  const { profile } = useProfile(pubkey);
  return getDisplayName(profile, pubkey);
}

function AddedLines({ added, me }: { added?: DMRoomAdded[]; me: string | null }) {
  return added?.map(({ at, by, who }) => (
    <ItemBoundary key={`${at}:${by}`} id={`${at}:${by}`} label="dm-room-added" noun="line" className="mx-4 my-1">
      <AddedLine by={by} who={who} me={me} />
    </ItemBoundary>
  ));
}

/** "luna added marcus and zara" */
function AddedLine({ by, who, me }: { by: string; who: string[]; me: string | null }) {
  return (
    <p className="px-6 py-1.5 text-center text-xs text-muted">
      {by === me ? "You" : <PersonName pubkey={by} />} added{" "}
      {who.map((pubkey, i) => (
        <Fragment key={pubkey}>
          {i > 0 && (i < who.length - 1 ? ", " : " and ")}
          <PersonName pubkey={pubkey} />
        </Fragment>
      ))}
    </p>
  );
}

const dmRowKey = (row: DMRow) => row.msg.wrapId;

export function DMConversation({ partnerPubkey, onBack }: DMConversationProps) {
  const dispatch = useAppDispatch();
  const messages = useDMConversation(partnerPubkey);
  const contact = useAppSelector((s) => s.dm.contacts.find((c) => c.pubkey === partnerPubkey));
  const isRoom = !!contact?.isRoom;
  // The id of a room is nobody's key: relays are not asked for its profile.
  const { profile } = useProfile(isRoom ? null : partnerPubkey);
  const { openUserPopover } = useUserPopover();
  const headerAvatarRef = useRef<HTMLButtonElement>(null);
  // The message list is virtualized: only the rows around the viewport are
  // mounted.
  const listRef = useRef<VirtualMessageListHandle>(null);
  const [showScrollButton, setShowScrollButton] = useState(false);

  // One view shows every conversation in turn. What is being written, attached,
  // answered or edited belongs to the person it was started for, and waits there.
  const conversation = `dm:${partnerPubkey}`;

  // File upload — owned here so dropZoneRef covers the entire DM view.
  // DM attachments are AES-GCM encrypted before upload (kind 15).
  const upload = useFileUpload({ context: { kind: "dm" }, encrypt: true, scope: conversation });
  const { restoreAttachments } = upload;
  const friends = useFriends();
  const friendSet = useMemo(() => new Set(friends), [friends]);
  const myPubkey = useAppSelector((s) => s.identity.pubkey);

  // Typing indicator (kind-20014 rumors): names of peers typing right now.
  const typingMap = useAppSelector((s) => s.dm.typing[partnerPubkey]);
  useEffect(() => {
    if (!typingMap) return;
    const t = setInterval(() => dispatch(expireTyping(Math.floor(Date.now() / 1000))), 1000);
    return () => clearInterval(t);
  }, [typingMap, dispatch]);
  const typingPubkeys = useMemo(() => (typingMap ? Object.keys(typingMap) : []), [typingMap]);

  // Opening a conversation marks it read (setActiveConversation). A message
  // that arrives later is read once it can be seen: the window is in front and
  // the list is at its end. The unread count, the synced read cursor, the bell
  // and the read receipts all wait for that.
  const inFront = useWindowInFront();
  const currentUnread = useAppSelector((s) => {
    const c = s.dm.contacts.find((c) => c.pubkey === partnerPubkey);
    return c?.unreadCount ?? 0;
  });
  const markReadIfSeen = useCallback(() => {
    const list = listRef.current;
    const scroller = list?.scroller();
    // A list too short to scroll never reports reaching its end.
    const atEnd = !list || !scroller || list.isAtBottom() || isNearBottom(scroller, SCROLL_BOTTOM_THRESHOLD);
    if (!atEnd || !windowInFront()) return;
    dispatch(markConversationRead(partnerPubkey));
    dispatch(markDMNotificationsRead(partnerPubkey));
  }, [partnerPubkey, dispatch]);
  // Before the paint, so a message read on arrival never flashes a count. The
  // count is a trigger of its own: restoreDMState can load a stale one after
  // this component mounted.
  useLayoutEffect(markReadIfSeen, [markReadIfSeen, messages, currentUnread, inFront]);

  // Read receipts (kind-20015): once per incoming rumor, when it was read.
  const receiptedRef = useRef<Set<string>>(new Set());
  const receiptInFlightRef = useRef<Set<string>>(new Set());
  const receiptPartnerRef = useRef(partnerPubkey);
  useEffect(() => {
    if (!inFront || currentUnread > 0) return;
    // Reset only when the conversation actually changes (not on every effect
    // run — StrictMode replays effects, which must not clear the in-flight set).
    if (receiptPartnerRef.current !== partnerPubkey) {
      receiptPartnerRef.current = partnerPubkey;
      receiptedRef.current = new Set();
      receiptInFlightRef.current = new Set();
    }
    const fresh = messages
      .filter(
        (m) =>
          m.senderPubkey !== myPubkey &&
          m.rumorId &&
          !receiptedRef.current.has(m.rumorId) &&
          !receiptInFlightRef.current.has(m.rumorId),
      )
      .map((m) => m.rumorId!);
    if (fresh.length === 0) return;
    // Mark as receipted only once a receipt actually went out: a peer who
    // becomes a friend later (or a toggle flipped on) still gets one. The
    // in-flight set stops a re-render (or StrictMode's double effect) from
    // publishing the same receipt twice while the first is still signing.
    for (const id of fresh) receiptInFlightRef.current.add(id);
    void sendReceipt(partnerPubkey, "read", fresh).then((sent) => {
      for (const id of fresh) receiptInFlightRef.current.delete(id);
      if (sent) for (const id of fresh) receiptedRef.current.add(id);
    });
  }, [messages, partnerPubkey, myPubkey, friends, inFront, currentUnread]);
  // The composer lifts itself above the floating player (DMInput), so the
  // message list needs no extra bottom room of its own.
  const { inputMarginClass } = usePlaybackBarSpacing();

  // Unread divider: count captured by setActiveConversation before clearing
  const unreadCount = useAppSelector(
    (s) => s.dm.unreadDividers[partnerPubkey],
  );

  const displayName = getDisplayName(profile, partnerPubkey);
  const { startCall, isInCall } = useCall();
  const { openZap } = useZap();
  const [editingMessage, setEditingMessage] = useRetainedState<DMMessageType | null>(`editing:${conversation}`, null);
  const [replyTo, setReplyTo] = useRetainedState<DMMessageType | null>(`reply:${conversation}`, null);
  const [sendError, setSendError] = useRetainedState<string | null>(`error:${conversation}`, null);

  const [searchOpen, setSearchOpen] = useState(false);

  // The reply and edit banners hold a copy of the message, which goes when the
  // message does. Before the paint: a conversation opened again must not show
  // it once more.
  useLayoutEffect(() => {
    const ifHere = (held: DMMessageType | null) =>
      held && messages.some((m) => m.wrapId === held.wrapId && !m.isDeleted) ? held : null;
    setReplyTo(ifHere);
    setEditingMessage(ifHere);
  }, [messages, setReplyTo, setEditingMessage]);

  // Reply jump navigation state
  const [highlightedWrapId, highlight] = useJumpHighlight();
  const [jumpBackWrapId, setJumpBackWrapId] = useState<string | null>(null);

  const handleSearchJump = useCallback((result: MessageSearchResult) => {
    if (!result.wrapId) return;
    // The hit may be far outside the rendered window: the list goes there.
    if (!listRef.current?.scrollToKey(result.wrapId)) return;
    highlight(result.wrapId);
  }, [highlight]);

  const scrollToMessage = useCallback((targetWrapId: string, sourceWrapId?: string) => {
    if (!listRef.current?.scrollToKey(targetWrapId)) return;

    if (sourceWrapId) {
      setJumpBackWrapId(sourceWrapId);
    }

    highlight(targetWrapId);
  }, [highlight]);

  const handleJumpBack = useCallback(() => {
    if (!jumpBackWrapId) return;
    if (!listRef.current?.scrollToKey(jumpBackWrapId)) return;
    highlight(jumpBackWrapId);
    setJumpBackWrapId(null);
  }, [jumpBackWrapId, highlight]);

  // A hit of the sidebar's search. A list that opens with it starts there
  // (`initialRow`); one that is open already goes there.
  const jump = useRequestedJump(partnerPubkey);
  const listedConversation = useRef<string | null>(null);
  const [openedAtHit, setOpenedAtHit] = useState<string | null>(null);
  useEffect(() => {
    const wasOpen = listedConversation.current === partnerPubkey;
    listedConversation.current = messages.length > 0 ? partnerPubkey : null;
    if (!jump || !takeJump(jump)) return;
    if (!wasOpen) setOpenedAtHit(jump.wrapId);
    else if (!listRef.current?.scrollToKey(jump.wrapId)) return;
    highlight(jump.wrapId);
  }, [jump, partnerPubkey, messages, highlight]);

  // Compute divider position: insert before the first unread message
  const dividerIndex = unreadCount && unreadCount > 0 && messages.length > 0
    ? Math.max(0, messages.length - unreadCount)
    : -1;
  const dividerWrapId = dividerIndex >= 0 ? messages[dividerIndex].wrapId : null;

  // Scroll positioning is the list's: on open it starts on the unread divider
  // (near the top, so the new messages are visible below it) or at the
  // bottom; after that a new message is followed only while the reader is at
  // the bottom, and attachments decrypting or media loading keep the newest
  // message in view while they are there. Older messages arriving above leave
  // the reader's place untouched.
  const handleAtBottomChange = useCallback(
    (atBottom: boolean) => {
      setShowScrollButton(!atBottom);
      if (atBottom) markReadIfSeen();
    },
    [markReadIfSeen],
  );

  // Reset scroll tracking when partner changes
  useEffect(() => {
    setShowScrollButton(false);
  }, [partnerPubkey]);

  // A list that opens up in history never leaves its end, so it does not say
  // that it is away from it. Look once the jump has landed.
  useEffect(() => {
    if (!openedAtHit) return;
    const landed = setTimeout(() => {
      setOpenedAtHit(null);
      const scroller = listRef.current?.scroller();
      if (scroller) setShowScrollButton(!isNearBottom(scroller, SCROLL_BOTTOM_THRESHOLD));
    }, 250);
    return () => clearTimeout(landed);
  }, [openedAtHit]);

  // Clear notification bell on mount and partner change
  useEffect(() => {
    dispatch(markDMNotificationsRead(partnerPubkey));
  }, [partnerPubkey, dispatch]);

  const handleDividerFaded = useCallback(() => {
    dispatch(clearDMUnreadDivider(partnerPubkey));
  }, [dispatch, partnerPubkey]);
  // The divider's row unmounts when scrolled away, so the list keeps its clock.
  const dividerRemainingMs = useUnreadDividerFade(dividerWrapId !== null, partnerPubkey, handleDividerFaded);

  const store = useStore<RootState>();
  const handleSend = useCallback(
    async (content: string, emojiTags?: string[][], encrypted: UploadedAttachment[] = []) => {
      // Every part goes out from the account that wrote the message. The rest
      // from another one would tell its reader that both are the same person.
      const send = <T,>(part: () => Promise<T>) => {
        if (store.getState().identity.pubkey !== myPubkey) throw new Error("Another account was opened.");
        return part();
      };
      // Reply anchor = the target's rumorId (shared by both parties); wrapId
      // only for legacy rows that never stored one.
      const reply = replyTo ? { wrapId: replyTo.wrapId, rumorId: replyTo.rumorId } : undefined;
      setReplyTo(null);
      setSendError(null);
      // What has not gone out yet, and so goes back into the composer on a failure.
      let text = content;
      let files = encrypted;
      try {
        // Each part goes where the last one is: the room can get another id in between.
        let to = partnerPubkey;
        if (files.length === 0) await send(() => sendDM(to, text, reply, emojiTags));
        // kind-15 file messages; the text (if any) goes as a reply to the first one.
        while (files.length > 0) {
          const file = await send(() => sendDMFile(to, files[0].dmFile!, { replyTo: reply }));
          files = files.slice(1);
          to = file?.conversationId ?? to;
          if (text) to = (await send(() => sendDM(to, text, file, emojiTags))) ?? to;
          text = "";
        }
        // Scroll to bottom after sending
        requestAnimationFrame(() => {
          listRef.current?.scrollToBottom();
        });
      } catch (err) {
        console.error("Failed to send DM:", err);
        const what = files.length < encrypted.length ? "Only a part was sent. The rest" : "Message not sent. It";
        setSendError(`${what} is back in the message box. ${err instanceof Error ? err.message : ""}`);
        // One text cannot answer two messages: then it answers none.
        setReplyTo((now) => (now && replyTo && now.wrapId !== replyTo.wrapId ? null : (now ?? replyTo)));
        restoreAttachments(files);
        if (text) throw err;
      }
    },
    [store, myPubkey, partnerPubkey, replyTo, setReplyTo, setSendError, restoreAttachments],
  );

  const handleEditSubmit = useCallback(
    async (message: DMMessageType, newContent: string) => {
      setEditingMessage(null);
      setSendError(null);
      try {
        const rumorId = message.rumorId ?? message.wrapId;
        await editDM(partnerPubkey, rumorId, newContent, message.createdAt);
      } catch (err) {
        console.error("Failed to edit DM:", err);
        setSendError(`Edit not saved. ${err instanceof Error ? err.message : ""}`);
        setEditingMessage((now) => now ?? message);
      }
    },
    [partnerPubkey, setEditingMessage, setSendError],
  );

  const handleDeleteForEveryone = useCallback(
    async (message: DMMessageType) => {
      try {
        const rumorId = message.rumorId ?? message.wrapId;
        await deleteDMForEveryone(partnerPubkey, rumorId);
      } catch (err) {
        console.error("Failed to delete DM:", err);
      }
    },
    [partnerPubkey],
  );

  /** Send a failed own message again (a new message; the failed row goes). */
  const handleResend = useCallback(
    async (message: DMMessageType) => {
      try {
        await resendDM(partnerPubkey, message.wrapId);
      } catch (err) {
        console.error("Failed to resend DM:", err);
      }
    },
    [partnerPubkey],
  );

  /** Send a change to a message again that did not reach the other side. */
  const handleRetryChange = useCallback<RetryChange>(
    async (message, change) => {
      try {
        await retryDMChange(partnerPubkey, message.wrapId, change);
      } catch (err) {
        console.error("Failed to resend a DM change:", err);
      }
    },
    [partnerPubkey],
  );

  /** Add or remove our emoji reaction on a DM (typed NIP-17 rumor). */
  const handleReact = useCallback(
    async (message: DMMessageType, emoji: string, remove: boolean) => {
      if (!message.rumorId) return; // legacy rows can't be anchored cross-party
      try {
        if (remove) await removeDMReaction(partnerPubkey, message.rumorId, emoji);
        else await reactToDM(partnerPubkey, message.rumorId, emoji);
      } catch (err) {
        console.error("Failed to react to DM:", err);
      }
    },
    [partnerPubkey],
  );

  const scrollToBottom = useCallback(() => {
    listRef.current?.scrollToBottom("smooth");
  }, []);

  // Precompute grouping & date separator info for messages
  const { since, openedAt } = contact ?? {};
  const messageLayout = useMemo<DMRow[]>(() => {
    const joined = addedLater({ participants: [], since, openedAt });
    const rows = messages.map((msg, i): DMRow => {
      const prev = i > 0 ? messages[i - 1] : null;
      const added = joined.splice(0, joined.filter((a) => a.at <= msg.createdAt).length);
      const showDateSeparator = !prev || isDifferentDay(prev.createdAt, msg.createdAt);
      const isGrouped = !showDateSeparator && !added.length && prev?.senderPubkey === msg.senderPubkey;
      return { msg, isGrouped, showDateSeparator, added };
    });
    // The message that names somebody new can be dated before the others.
    if (rows.length > 0) rows[rows.length - 1].addedAfter = joined;
    return rows;
  }, [messages, since, openedAt]);

  const renderRow = useCallback(
    ({ msg, isGrouped, showDateSeparator, added, addedAfter }: DMRow) => (
      <div
        data-wrap-id={msg.wrapId}
        className={highlightedWrapId === msg.wrapId ? "animate-highlight-flash rounded" : ""}
      >
        {/* Date separator */}
        {showDateSeparator && (
          <div className="flex items-center gap-3 px-6 py-3">
            <div className="flex-1 border-t border-border" />
            <span className="text-[10px] font-semibold uppercase tracking-wider text-faint">
              {formatDateLabel(msg.createdAt)}
            </span>
            <div className="flex-1 border-t border-border" />
          </div>
        )}
        {/* Unread divider */}
        {msg.wrapId === dividerWrapId && <UnreadDivider fadeAfterMs={dividerRemainingMs()} />}
        <AddedLines added={added} me={myPubkey} />
        <ItemBoundary id={msg.wrapId} label="dm-message" noun="message" className="mx-4 my-1">
          <DMMessage
            message={msg}
            partnerPubkey={partnerPubkey}
            isGrouped={isGrouped}
            isRoom={isRoom}
            senderIsFriend={friendSet.has(msg.senderPubkey)}
            // A copy: each edit is a new one, also of the same message again.
            onEdit={(m) => setEditingMessage({ ...m })}
            onDeleteForEveryone={handleDeleteForEveryone}
            onReply={(m) => { setReplyTo(m); setEditingMessage(null); }}
            onReact={handleReact}
            onResend={handleResend}
            onRetryChange={handleRetryChange}
            allMessages={messages}
            onJumpToMessage={(targetWrapId) => scrollToMessage(targetWrapId, msg.wrapId)}
          />
        </ItemBoundary>
        <AddedLines added={addedAfter} me={myPubkey} />
      </div>
    ),
    [
      highlightedWrapId,
      dividerWrapId,
      dividerRemainingMs,
      partnerPubkey,
      myPubkey,
      isRoom,
      friendSet,
      handleDeleteForEveryone,
      handleReact,
      handleResend,
      handleRetryChange,
      messages,
      scrollToMessage,
      setEditingMessage,
      setReplyTo,
    ],
  );

  return (
    <div ref={upload.dropZoneRef} className="relative flex flex-1 flex-col overflow-hidden">
      {/* Drag overlay — covers the entire DM view */}
      {upload.dragOver && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center border-2 border-dashed border-primary/40 bg-primary/[0.06] backdrop-blur-[1px]">
          <div className="rounded-xl bg-surface/80 px-6 py-4 text-center shadow-lg border border-primary/20">
            <p className="text-sm font-medium text-primary">Drop files to attach</p>
            <p className="mt-1 text-xs text-muted">Images, videos, audio, or PDFs</p>
          </div>
        </div>
      )}

      {/* Header */}
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
        <button
          onClick={onBack}
          className="rounded-lg p-1 text-muted hover:text-heading hover:bg-surface-hover transition-colors"
        >
          <ArrowLeft size={18} />
        </button>
        {isRoom ? (
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
            <Users size={15} />
          </div>
        ) : (
          <button
            ref={headerAvatarRef}
            type="button"
            onClick={() => {
              if (headerAvatarRef.current) openUserPopover(partnerPubkey, headerAvatarRef.current);
            }}
            className="shrink-0 rounded-full transition-opacity hover:opacity-80"
            title={displayName}
            data-testid="dm-header-avatar"
          >
            <Avatar src={profile?.picture} alt={displayName} size="sm" />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold leading-tight text-heading">
            {contact?.isRoom ? roomTitle(contact) : displayName}
          </div>
          {typingPubkeys.length > 0 ? (
            <div className="text-xs text-primary truncate" data-testid="dm-typing">
              {isRoom ? `${typingPubkeys.length} typing…` : "typing…"}
            </div>
          ) : isRoom ? (
            <div className="text-xs text-muted truncate">{(contact?.participants?.length ?? 0) + 1} participants · encrypted room</div>
          ) : (
            // One line, and nothing of an address that is too long for it: what
            // does not fit goes to the next line, out of sight. Cut off, it
            // would lose the end of its domain.
            <div className="flex h-4 flex-wrap content-start overflow-hidden before:h-4 before:content-[''] empty:hidden">
              <Nip05Handle pubkey={partnerPubkey} nip05={profile?.nip05} className="text-[11px] leading-4" />
            </div>
          )}
        </div>
        <div className="flex items-center gap-1">
          {searchOpen ? (
            <SearchPanel
              mode="dm"
              partnerPubkey={partnerPubkey}
              onClose={() => setSearchOpen(false)}
              onJumpToMessage={handleSearchJump}
            />
          ) : (
            <button
              onClick={() => setSearchOpen(true)}
              className="rounded-md p-1.5 text-muted hover:text-heading hover:bg-surface-hover transition-colors"
              title="Search conversation"
            >
              <Search size={16} />
            </button>
          )}
          {!isRoom && (
          <>
          <button
            onClick={() => startCall(partnerPubkey, "audio")}
            disabled={isInCall}
            className="rounded-md p-1.5 text-muted hover:text-heading hover:bg-surface-hover transition-colors disabled:opacity-50"
            title="Voice call"
          >
            <Phone size={16} />
          </button>
          <button
            onClick={() => startCall(partnerPubkey, "video")}
            disabled={isInCall}
            className="rounded-md p-1.5 text-muted hover:text-heading hover:bg-surface-hover transition-colors disabled:opacity-50"
            title="Video call"
          >
            <Video size={16} />
          </button>
          <button
            onClick={() => openZap({ recipientPubkey: partnerPubkey, displayName })}
            className="rounded-md p-1.5 text-muted hover:text-warning hover:bg-surface-hover transition-colors"
            title="Send a zap"
          >
            <Zap size={16} />
          </button>
          </>
          )}
        </div>
      </div>

      {/* Messages */}
      {messages.length === 0 ? (
        <div className="flex-1 overflow-y-auto py-4">
          <div className="flex h-full items-center justify-center">
            <div className="text-center">
              <p className="text-sm text-muted">No messages yet</p>
              <p className="mt-1 text-xs text-faint">
                Messages are end-to-end encrypted
              </p>
            </div>
          </div>
        </div>
      ) : (
        <VirtualMessageList
          handleRef={listRef}
          items={messageLayout}
          itemKey={dmRowKey}
          renderItem={renderRow}
          listKey={partnerPubkey}
          className="flex-1"
          testId="dm-message-list"
          atBottomThreshold={SCROLL_BOTTOM_THRESHOLD}
          initialRow={
            jump
              ? { key: jump.wrapId, align: "center" }
              : // Divider near the top, nudged down so it isn't flush with the edge.
                dividerWrapId !== null && dividerIndex > 0
                ? { key: dividerWrapId, align: "start", offset: -40 }
                : null
          }
          onAtBottomChange={handleAtBottomChange}
          heightScope="dm"
          estimatedItemHeight={64}
          paddingTop={16}
          paddingBottom={16}
        />
      )}

      {/* Jump back button */}
      {jumpBackWrapId && (
        <button
          onClick={handleJumpBack}
          className={`absolute right-4 z-10 flex items-center gap-1.5 rounded-full bg-primary/90 px-3 py-1.5 text-xs font-medium text-white shadow-lg hover:bg-primary transition-colors animate-fade-in-up ${inputMarginClass ? "bottom-28" : "bottom-20"}`}
        >
          <ArrowDown size={12} />
          Jump back
        </button>
      )}

      {/* Scroll to bottom button */}
      {showScrollButton && !jumpBackWrapId && (
        <button
          onClick={scrollToBottom}
          className={`absolute right-4 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-surface border border-border shadow-lg text-muted hover:text-heading hover:bg-surface-hover transition-all animate-fade-in-up ${inputMarginClass ? "bottom-28" : "bottom-20"}`}
          title="Scroll to bottom"
        >
          <ChevronDown size={18} />
        </button>
      )}

      {sendError && (
        <div role="alert" className="flex items-center gap-2 border-t border-border px-4 py-2 text-xs text-red-400">
          <AlertCircle size={14} className="shrink-0" />
          <span className="flex-1">{sendError}</span>
          <button onClick={() => setSendError(null)} className="text-muted hover:text-soft">
            Dismiss
          </button>
        </div>
      )}

      {/* Reply indicator */}
      {replyTo && !editingMessage && (
        <div className="flex items-center gap-2 border-t border-border bg-panel px-4 py-2">
          <div className="h-4 w-0.5 rounded-full bg-primary" />
          <Reply size={12} className="text-primary shrink-0" />
          <span className="text-xs text-soft min-w-0 flex-1 truncate">
            Replying to{" "}
            <span className="text-primary-soft">
              {(replyTo.editedContent ?? replyTo.content).slice(0, 50)}
            </span>
          </span>
          <button
            onClick={() => setReplyTo(null)}
            className="ml-auto text-muted hover:text-body transition-colors"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Edit banner */}
      {editingMessage && (
        <div className="flex items-center gap-2 border-t border-border bg-panel px-4 py-2">
          <div className="h-4 w-0.5 rounded-full bg-amber-400" />
          <Pencil size={12} className="text-amber-400 shrink-0" />
          <div className="min-w-0 flex-1">
            <span className="text-xs text-soft">Editing message</span>
            <p className="text-xs text-muted truncate">
              {(editingMessage.editedContent ?? editingMessage.content).slice(0, 60)}
            </p>
          </div>
          <button
            onClick={() => setEditingMessage(null)}
            className="ml-auto text-muted hover:text-body transition-colors"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Input */}
      <DMInput
        key={conversation}
        conversation={conversation}
        onSend={handleSend}
        onTyping={() => void sendTyping(partnerPubkey)}
        attachments={upload.attachments}
        onRemoveAttachment={upload.removeAttachment}
        onRetryAttachment={upload.retryAttachment}
        onClearAttachments={upload.clearAttachments}
        onOpenFilePicker={upload.openFilePicker}
        onAddFiles={upload.addFiles}
        fileInputRef={upload.fileInputRef}
        onFileInputChange={upload.handleFileInputChange}
        isUploading={upload.isUploading}
        hasAttachments={upload.hasAttachments}
        editingMessage={editingMessage}
        onEditSubmit={handleEditSubmit}
        onEditCancel={() => setEditingMessage(null)}
      />
    </div>
  );
}
