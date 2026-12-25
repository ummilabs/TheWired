import { createSelector, createSlice, original, type PayloadAction } from "@reduxjs/toolkit";
import { summarizeContent } from "../../lib/content/contentPreview";
import { login } from "./identitySlice";
import {
  emptyDMReadState,
  mergeDMReadState,
  setDMFlag as coreSetDMFlag,
  setDMExpireAfter as coreSetDMExpireAfter,
  isDMFlagSet,
  fitRoom,
  roomAfter,
  sortDate,
  CLOCK_SLACK_SEC,
  MUTED_FOREVER,
  type DMRoom,
  type DMRoomMessage,
} from "@ishtarservices/core";
import type {
  DMExpireAfter,
  DMFileMeta,
  DMReadStateRecordV2,
  DMReceiptStatus,
} from "@ishtarservices/shared-types";

/** Own message delivery, matching the mobile app: `pending` until a relay
 *  answers OK for the recipient's wrap, `sent` once one does, `failed` when
 *  every relay refused or none answered in time. Absent = sent (history rows,
 *  rows from before this field). */
export type DMSendStatus = "pending" | "sent" | "failed";

/** A change of ours to a message that is not known to have reached the other
 *  side: an edit, a delete for everyone, a reaction or its removal. */
export interface DMUnsentChange {
  type: "edit" | "delete" | "react" | "unreact";
  /** The reaction. */
  emoji?: string;
  /** The self-wrap of the attempt; absent when it was never built. */
  wrapId?: string;
  /** No relay that counts took it. Absent while one may still answer. */
  failed?: boolean;
}

export interface DMMessage {
  id: string;
  senderPubkey: string;
  content: string;
  /** The date it is sorted by: when it was sent, or when it arrived if its own
   *  date was too far ahead (core's `sortDate`). */
  createdAt: number;
  /** The date it came with, where that is not `createdAt`. */
  sentAt?: number;
  /** The room this message may belong to (core's `DMPlace.claims`): it named
   *  that room, although nobody in there had named its sender. It moves there
   *  when somebody does. On one of mine that is addressed to a room's id and to
   *  nobody else, it is that id. */
  roomClaim?: string;
  wrapId: string;
  /** The rumor ID — used to reference this message for edits/deletes */
  rumorId?: string;
  /** Edited content (replaces display of `content`) */
  editedContent?: string;
  /** Timestamp when the message was edited */
  editedAt?: number;
  /** Whether this message was remotely deleted */
  isDeleted?: boolean;
  /**
   * The reply anchor: the rumor's `q` tag value. Current clients (web + mobile)
   * write the target message's *rumorId* — the only id both parties share
   * (each side holds a different gift-wrap id for the same rumor). Messages
   * from older clients carry a wrapId here instead, so readers resolve
   * rumorId-first, wrapId-fallback (`resolveDMReplyTarget`). Field name kept
   * for persistence compatibility.
   */
  replyToWrapId?: string;
  /** NIP-30 emoji tags for custom emojis in this message */
  emojiTags?: string[][];
  /**
   * Emoji reactions: unicode emoji → reactor pubkeys. Delivered as kind-7
   * rumors (or legacy `dm_reaction` typed rumors) anchored on this message's
   * rumorId. At most MAX_DM_REACTION_EMOJI distinct emoji.
   */
  reactions?: Record<string, string[]>;
  /** Rumor kind: 14 text (default) or 15 encrypted file. */
  kind?: number;
  /** kind-15 encrypted attachment (docs/DM_WIRE_CONTRACT.md §3.4). Content is
   *  empty for file messages; captions travel as a separate reply. */
  attachment?: DMFileMeta;
  /** The gift wrap's own (randomized) created_at — the relay's timestamp, the
   *  input to NIP-77 reconciliation. Absent on rows persisted before wire v1. */
  wrapCreatedAt?: number;
  /** Seal/wrap `expiration` (disappearing messages): deleted locally at expiry. */
  expiresAt?: number;
  /** The self-wrap failed to publish: this message may never reach our other
   *  devices (docs/DM_WIRE_CONTRACT.md §1). */
  syncWarning?: boolean;
  /** Own messages sent from this device: see DMSendStatus. */
  status?: DMSendStatus;
  /** The relay whose OK settled `status: "sent"` (the platform relay or one of
   *  the recipient's kind-10050 relays). Debugging aid; absent on history rows. */
  sentVia?: string;
  /** Sent (one of the recipient's inbox relays accepted) but the platform relay
   *  did not: the recipient's phone gets no push for it, and a recipient who
   *  reads only the platform relay never sees it. */
  pushMissed?: boolean;
  /** Our changes to this message that are not known to have been delivered. */
  unsent?: DMUnsentChange[];
  /** Friends who acknowledged this rumor (kind-20015 receipts). */
  deliveredTo?: string[];
  readBy?: string[];
}

/** Distinct emoji cap per DM message (matches the mobile client). */
export const MAX_DM_REACTION_EMOJI = 16;
/** Reactions that arrived before their target message, keyed by rumorId. */
const MAX_PENDING_DM_REACTION_TARGETS = 500;
/** How far ahead of ours the clock of an honest sender may be, in seconds. */
const CLOCK_SKEW_SEC = 60;
/** Wraps with a shared-project key that are remembered. */
const MAX_KEY_WRAPS = 200;
/** Anchors with a parked edit/delete at once (oldest evicted). Exported for tests. */
export const MAX_PENDING_DM_CONTROL_TARGETS = 500;
/** People with a parked entry under one anchor: a room's size (oldest evicted).
 *  Only the author's applies, and nobody knows the author yet. */
export const MAX_PENDING_DM_CONTROL_SENDERS = 10;

/** An edit or delete whose anchor message has not arrived yet (the wrap
 *  backlog is served in random order). Replayed by addDMMessage, persisted
 *  with the slice — unlike a reaction, a lost edit or delete is visible.
 *  `editedAt` is the time the edit was written (its rumor's created_at),
 *  `expiresAt` when the message it changes disappears. */
export type PendingDMControl = { sender: string; expiresAt?: number } & (
  | { type: "edit"; content: string; editedAt: number }
  | { type: "delete" }
);

interface PendingDMReaction {
  emoji: string;
  reactor: string;
  remove: boolean;
}

/** A conversation row. `pubkey` is the CONVERSATION ID: the peer's pubkey for
 *  1:1, the room id (`g` tag or sorted-participant key) for rooms — the field
 *  name is kept for persistence compatibility. */
export interface DMContact extends Partial<DMRoom> {
  pubkey: string;
  lastMessageAt: number;
  lastMessagePreview: string;
  unreadCount: number;
  /** A conversation of several people. What core's `DMRoom` holds is on the row
   *  then, so the list of its people is saved together with its messages. */
  isRoom?: boolean;
}

/** A row as it is saved. `people` is a room's list once more: an earlier
 *  version, which somebody can go back to, writes its own to `participants`. */
export type SavedDMContact = DMContact & { people?: string[] };

/** Pin / archive / mute / disappearing timers — the v2 read-state record's
 *  flag maps (docs/DM_WIRE_CONTRACT.md §6), keyed by conversation id. */
export interface DMFlags {
  pinned: Record<string, number>;
  archived: Record<string, number>;
  muted: Record<string, number>;
  expireAfter: Record<string, DMExpireAfter>;
  updatedAt: number;
}

export type DMFlagField = "pinned" | "archived" | "muted";

function flagsToRecord(flags: DMFlags, lastRead: Record<string, number>): DMReadStateRecordV2 {
  return { v: 2, lastRead, pinned: flags.pinned, archived: flags.archived, muted: flags.muted, expireAfter: flags.expireAfter, updatedAt: flags.updatedAt };
}
function recordToFlags(rec: DMReadStateRecordV2): DMFlags {
  return { pinned: rec.pinned, archived: rec.archived, muted: rec.muted, expireAfter: rec.expireAfter, updatedAt: rec.updatedAt };
}

/** What a room is called. Its list holds everybody but me. */
export function roomTitle({ subject, participants = [] }: Pick<DMContact, "subject" | "participants">): string {
  return subject || `Room · ${participants.length + 1} people`;
}

/** Is a conversation currently pinned / archived / muted? */
export function isConversationFlagged(
  flags: DMFlags,
  field: DMFlagField,
  conversationId: string,
  now: number = Math.floor(Date.now() / 1000),
): boolean {
  return isDMFlagSet(flagsToRecord(flags, {}), field, conversationId, now);
}

/** The conversation's disappearing-messages timer in seconds (0 = off). */
export function conversationExpireAfter(flags: DMFlags, conversationId: string): number {
  return flags.expireAfter[conversationId]?.s ?? 0;
}

export { MUTED_FOREVER };

interface DMState {
  /** Who is signed in: tells my messages from other people's. */
  myPubkey: string | null;
  contacts: DMContact[];
  messages: Record<string, DMMessage[]>;
  activeConversation: string | null;
  processedWrapIds: string[];
  /** O(1) lookup mirror of processedWrapIds */
  processedWrapIdSet: Record<string, true>;
  /** Those of them that brought a shared-project key. */
  keyWrapIds: string[];
  /** Captured unread count when opening a conversation, for divider positioning */
  unreadDividers: Record<string, number>;
  /** Per-conversation timestamp of last read, synced to relays via NIP-78 */
  lastReadTimestamps: Record<string, number>;
  /** Monotonic counter bumped on every mutation — drives persistence fingerprint */
  mutationCounter: number;
  /** Reactions whose target rumor hasn't arrived yet (cold start delivers
   *  newest-first). Drained by addDMMessage. In-memory only. */
  pendingReactions: Record<string, PendingDMReaction[]>;
  /** Edits / deletes whose target rumor hasn't arrived yet, by anchor rumor id.
   *  Drained by addDMMessage. Persisted (dmPersistence). */
  pendingControl: Record<string, PendingDMControl[]>;
  /** conversationId → pubkey → unix seconds the "typing" hint expires. In-memory only. */
  typing: Record<string, Record<string, number>>;
  /** Pin / archive / mute / disappearing timers (synced via the read-state record). */
  flags: DMFlags;
}

const initialState: DMState = {
  myPubkey: null,
  contacts: [],
  messages: {},
  activeConversation: null,
  processedWrapIds: [],
  processedWrapIdSet: {},
  keyWrapIds: [],
  unreadDividers: {},
  lastReadTimestamps: {},
  mutationCounter: 0,
  pendingReactions: {},
  pendingControl: {},
  typing: {},
  flags: recordToFlags(emptyDMReadState()),
};

/** Build a friendly one-line message preview: summarize noisy refs/URLs, then truncate */
function truncatePreview(text: string, max = 50): string {
  const summary = summarizeContent(text);
  return summary.length > max ? summary.slice(0, max) + "..." : summary;
}

/** The message an edit, delete or reaction points at: by rumor id, else by
 *  wrap id (legacy messages). */
function findAnchor(state: DMState, partnerPubkey: string, anchor: string): DMMessage | undefined {
  const msgs = state.messages[partnerPubkey];
  return msgs?.find((m) => m.rumorId === anchor) ?? msgs?.find((m) => m.wrapId === anchor);
}

/** A message by its wrap, in whatever conversation it is by now. */
function findByWrap(state: DMState, wrapId: string): DMMessage | undefined {
  // Looked for in the plain data: a draft of every message would be slow.
  for (const [id, msgs] of Object.entries(original(state)!.messages)) {
    const at = msgs.findIndex((m) => m.wrapId === wrapId);
    if (at >= 0) return state.messages[id][at];
  }
}

/** Is this somebody else's message, newer than the read cursor? */
function isUnread(state: DMState, conversationId: string, m: DMMessage, myPubkey: string | null): boolean {
  return m.senderPubkey !== myPubkey && m.createdAt > (state.lastReadTimestamps[conversationId] ?? 0);
}

/** A conversation counts no more than the messages that are here and unread. */
function capUnread(state: DMState, contact: DMContact, msgs: DMMessage[], myPubkey: string | null): void {
  if (!contact.unreadCount) return;
  const unread = msgs.filter((m) => isUnread(state, contact.pubkey, m, myPubkey)).length;
  contact.unreadCount = Math.min(contact.unreadCount, unread);
}

/** All that is in this conversation has been seen: nothing is unread, and the
 *  read cursor covers it. */
function markAllRead(state: DMState, id: string): void {
  const contact = state.contacts.find((c) => c.pubkey === id);
  // The time of the newest message somebody else wrote: my own says nothing
  // about what I have seen. And not the clock: what arrives late, or comes from
  // a device with a slow clock, is still newer than the cursor. A date further
  // ahead than clocks drift is made up, and must not mark what follows it as
  // read.
  const msgs = state.messages[id] ?? [];
  let i = msgs.length - 1;
  while (i >= 0 && msgs[i].senderPubkey === state.myPubkey) i--;
  const newest = msgs[i]?.createdAt ?? 0;
  const now = Math.floor(Date.now() / 1000);
  const at = newest <= now + CLOCK_SKEW_SEC ? newest : now;
  const moves = at > (state.lastReadTimestamps[id] ?? 0);
  if (moves) state.lastReadTimestamps[id] = at;
  if (moves || contact?.unreadCount) state.mutationCounter += 1;
  if (contact) contact.unreadCount = 0;
}

/** Drop the unsent changes this one makes moot: a delete all of them, an edit
 *  the edit before it, a reaction or its removal the last one of its emoji. */
function dropUnsent(msg: DMMessage, by: Pick<DMUnsentChange, "type" | "emoji">): void {
  const left = msg.unsent?.filter((c) => by.type !== "delete" && c.emoji !== by.emoji);
  if (left?.length) msg.unsent = left;
  else delete msg.unsent;
}

/** An attempt to send a change got its answer. One that a newer attempt has
 *  replaced is no longer listed: its answer says nothing. */
function settleChange(state: DMState, partnerPubkey: string, rumorId: string, wrapId: string, ok: boolean): void {
  const msg = findAnchor(state, partnerPubkey, rumorId);
  const change = msg?.unsent?.find((c) => c.wrapId === wrapId);
  if (!msg || !change) return;
  if (ok) dropUnsent(msg, change);
  else change.failed = true;
  state.mutationCounter += 1;
}

/** Record a gift-wrap id as processed. Returns false if it was already seen
 *  (so edit/delete wraps — like messages — apply at most once). Bounded-eviction
 *  mirrors addDMMessage. */
function markWrapProcessed(state: DMState, wrapId: string): boolean {
  if (state.processedWrapIdSet[wrapId]) return false;
  state.processedWrapIds.push(wrapId);
  state.processedWrapIdSet[wrapId] = true;
  if (state.processedWrapIds.length > 5000) {
    const evicted = state.processedWrapIds.splice(0, state.processedWrapIds.length - 3000);
    for (const id of evicted) delete state.processedWrapIdSet[id];
  }
  return true;
}

/** Is it this computer's clock that is behind? It is when a message of mine is
 *  here that was sent later than now. Then the dates of other people's messages
 *  that are ahead are right as well. */
export const isClockSlow = (messages: DMState["messages"], me: string | null, now: number): boolean =>
  Object.values(messages).some((msgs) => msgs.some((m) => m.senderPubkey === me && m.createdAt > now + CLOCK_SLACK_SEC));

/** The wraps of what we sent and do not know to have gone out. */
const selectUnsettledWraps = createSelector(
  (state: DMState) => state.messages,
  (messages) =>
    new Set(
      Object.values(messages).flatMap((msgs) =>
        msgs.flatMap((m) => [...(m.status && m.status !== "sent" ? [m.wrapId] : []), ...(m.unsent ?? []).map((c) => c.wrapId)]),
      ),
    ),
);

/** Nothing is left to do with this wrap, whoever sends it again. Two are opened
 *  once more: one of ours while we do not know that it went out, since a relay
 *  that gives it back has stored it, and one with a shared-project key, since
 *  the key may have been lost here. */
export const isWrapDone = (state: DMState, wrapId: string): boolean =>
  !!state.processedWrapIdSet[wrapId] && !selectUnsettledWraps(state).has(wrapId) && !state.keyWrapIds.includes(wrapId);

/** Is this change to a message seen for the first time? A relay that gives one
 *  of ours back has stored it, so it was sent: like a message (addDMMessage). */
function isNewChange(state: DMState, c: { partnerPubkey: string; rumorId: string; wrapId?: string }): boolean {
  if (!c.wrapId || markWrapProcessed(state, c.wrapId)) return true;
  settleChange(state, c.partnerPubkey, c.rumorId, c.wrapId, true);
  return false;
}

/** Apply one reaction add/remove to a message. Returns whether anything changed.
 *  Adds are reactor-deduped and capped at MAX_DM_REACTION_EMOJI distinct emoji
 *  (an emoji already on the message still accepts new reactors). */
function applyDMReaction(
  msg: DMMessage,
  emoji: string,
  reactor: string,
  remove: boolean,
): boolean {
  if (remove) {
    const list = msg.reactions?.[emoji];
    if (!list) return false;
    const next = list.filter((p) => p !== reactor);
    if (next.length === list.length) return false;
    if (next.length > 0) {
      msg.reactions![emoji] = next;
    } else {
      delete msg.reactions![emoji];
      if (Object.keys(msg.reactions!).length === 0) delete msg.reactions;
    }
    return true;
  }
  const reactions = msg.reactions ?? (msg.reactions = {});
  let list = reactions[emoji];
  if (!list) {
    if (Object.keys(reactions).length >= MAX_DM_REACTION_EMOJI) return false;
    list = reactions[emoji] = [];
  }
  if (list.includes(reactor)) return false;
  list.push(reactor);
  return true;
}

/** Queue a reaction for a rumor we haven't seen yet (bounded, oldest evicted). */
function bufferPendingReaction(state: DMState, rumorId: string, r: PendingDMReaction): void {
  const list = state.pendingReactions[rumorId] ?? (state.pendingReactions[rumorId] = []);
  list.push(r);
  const keys = Object.keys(state.pendingReactions);
  if (keys.length > MAX_PENDING_DM_REACTION_TARGETS) {
    for (const k of keys.slice(0, keys.length - MAX_PENDING_DM_REACTION_TARGETS)) {
      delete state.pendingReactions[k];
    }
  }
}

/** Add to an anchor's parked list what matters of it: one entry per person,
 *  the delete if there is one, else the newest edit. */
function parkControl(list: PendingDMControl[], c: PendingDMControl): void {
  const i = list.findIndex((p) => p.sender === c.sender);
  const have = list[i];
  if (!have) {
    list.push(c);
    if (list.length > MAX_PENDING_DM_CONTROL_SENDERS) list.shift();
  } else if (have.type === "edit" && (c.type === "delete" || c.editedAt >= have.editedAt)) {
    list[i] = c;
  }
}

/** Park an edit/delete for a rumor we haven't seen yet (bounded, oldest anchor evicted). */
function bufferPendingControl(state: DMState, rumorId: string, c: PendingDMControl): void {
  parkControl(state.pendingControl[rumorId] ?? (state.pendingControl[rumorId] = []), c);
  const keys = Object.keys(state.pendingControl);
  if (keys.length > MAX_PENDING_DM_CONTROL_TARGETS) {
    for (const k of keys.slice(0, keys.length - MAX_PENDING_DM_CONTROL_TARGETS)) {
      delete state.pendingControl[k];
    }
  }
  state.mutationCounter += 1;
}

/** Apply one edit/delete to its anchor. Ownership-gated (#23/#32): only the
 *  original author may edit or delete-for-everyone. Wraps arrive in any order,
 *  so the newest edit stands and no edit follows a delete. Returns whether it
 *  applied. */
function applyDMControl(msg: DMMessage, c: PendingDMControl): boolean {
  if (msg.senderPubkey !== c.sender || msg.isDeleted) return false;
  if (c.type === "edit") {
    if (msg.editedAt !== undefined && c.editedAt < msg.editedAt) return false;
    msg.editedContent = c.content;
    msg.editedAt = c.editedAt;
  } else {
    msg.isDeleted = true;
    msg.content = "";
    msg.editedContent = undefined;
  }
  dropUnsent(msg, c);
  return true;
}

/** Reactions, edits and deletes that came before this message was in their
 *  conversation: apply them now. Anchors are rumor ids; legacy senders anchored
 *  an edit or a delete on the wrap id. */
function applyWhatCameFirst(state: DMState, message: DMMessage): void {
  const { rumorId, wrapId } = message;
  if (rumorId && state.pendingReactions[rumorId]) {
    for (const r of state.pendingReactions[rumorId]) applyDMReaction(message, r.emoji, r.reactor, r.remove);
    delete state.pendingReactions[rumorId];
  }
  for (const anchor of rumorId ? [rumorId, wrapId] : [wrapId]) {
    const parked = state.pendingControl[anchor];
    if (!parked) continue;
    for (const c of parked) applyDMControl(message, c);
    delete state.pendingControl[anchor];
  }
}

/** Keep the conversation-list preview in step with the latest visible message,
 *  and empty when there is none. Returns the conversation's row. */
function refreshContactPreview(state: DMState, partnerPubkey: string): DMContact | undefined {
  const contact = state.contacts.find((c) => c.pubkey === partnerPubkey);
  if (!contact) return;
  const last = [...state.messages[partnerPubkey]].reverse().find((m) => !m.isDeleted);
  contact.lastMessagePreview = last ? truncatePreview(last.editedContent ?? last.content) : "";
  return contact;
}

/** Shared body of reactDMMessage / removeDMReaction. */
function handleDMReaction(
  state: DMState,
  payload: {
    partnerPubkey: string;
    rumorId: string;
    emoji: string;
    reactorPubkey: string;
    wrapId?: string;
  },
  remove: boolean,
): void {
  const { partnerPubkey, rumorId, reactorPubkey } = payload;
  const emoji = payload.emoji.trim();
  if (!emoji || !isNewChange(state, payload)) return;

  const msg = findAnchor(state, partnerPubkey, rumorId);
  if (!msg) {
    // Target not here yet (or ever) — keep it so a late-arriving message
    // picks it up instead of losing the reaction for good.
    bufferPendingReaction(state, rumorId, { emoji, reactor: reactorPubkey, remove });
    return;
  }
  if (applyDMReaction(msg, emoji, reactorPubkey, remove)) {
    state.mutationCounter += 1;
  }
}

/** Oldest first. Messages that arrived with a date too far ahead can share one:
 *  then the date they came with decides. */
function byDate(a: DMMessage, b: DMMessage): number {
  return a.createdAt - b.createdAt || (a.sentAt ?? a.createdAt) - (b.sentAt ?? b.createdAt);
}

/** Insert a message where its date puts it, via binary search. Those of one
 *  second stay in the order they came, but a reply never stands above what it
 *  answers: a caption follows its file. */
function insertSorted(arr: DMMessage[], msg: DMMessage): void {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (byDate(arr[mid], msg) <= 0) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo - 1; i >= 0 && byDate(arr[i], msg) === 0; i--) {
    const answers = arr[i].replyToWrapId;
    if (answers && (answers === msg.rumorId || answers === msg.wrapId)) lo = i;
  }
  arr.splice(lo, 0, msg);
}

/** Keep on a room's row what a message in it says about the room. */
function takeRoomMessage(contact: DMContact, msg: DMRoomMessage): void {
  Object.assign(contact, roomAfter(contact.isRoom ? (contact as DMRoom) : undefined, msg), { isRoom: true });
}

/** Insert a contact in sorted (descending lastMessageAt) order */
function insertContactSorted(arr: DMContact[], contact: DMContact): void {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].lastMessageAt > contact.lastMessageAt) lo = mid + 1;
    else hi = mid;
  }
  arr.splice(lo, 0, contact);
}

export const dmSlice = createSlice({
  name: "dm",
  initialState,
  reducers: {
    addDMMessage(
      state,
      action: PayloadAction<{
        partnerPubkey: string;
        message: DMMessage;
        myPubkey: string;
        /** What a message in a room says about it: whom it names, its title. */
        room?: Pick<DMRoomMessage, "names" | "subject" | "opening">;
      }>,
    ) {
      const { partnerPubkey, message, myPubkey, room } = action.payload;
      const isOwnMessage = message.senderPubkey === myPubkey;

      // A relay serving our own wrap back (live or on resync) proves it stored
      // the message: rescue a pending/failed original whose OK frame was lost,
      // or that restored as failed after a relaunch.
      if (isOwnMessage && message.status === undefined) {
        const existing = state.messages[partnerPubkey]?.find((m) => m.wrapId === message.wrapId);
        if (existing?.status && existing.status !== "sent") {
          existing.status = "sent";
          state.mutationCounter += 1;
        }
      }

      if (!markWrapProcessed(state, message.wrapId)) return;

      // Add message (secondary dedup: skip if wrapId already in message list,
      // guards against processedWrapIds rolling over on very long histories)
      if (!state.messages[partnerPubkey]) {
        state.messages[partnerPubkey] = [];
      }
      const msgs = state.messages[partnerPubkey];
      if (msgs.some((m) => m.wrapId === message.wrapId)) return;

      // Binary insert instead of push+sort
      insertSorted(msgs, message);

      applyWhatCameFirst(state, message);

      // Update contact: taken out of the list, and put back where it belongs now
      const at = state.contacts.findIndex((c) => c.pubkey === partnerPubkey);
      const contact: DMContact =
        at >= 0 ? state.contacts.splice(at, 1)[0] : { pubkey: partnerPubkey, lastMessageAt: 0, lastMessagePreview: "", unreadCount: 0 };
      if (message.createdAt >= contact.lastMessageAt && msgs[msgs.length - 1].wrapId === message.wrapId) {
        contact.lastMessageAt = message.createdAt;
        contact.lastMessagePreview = truncatePreview(message.isDeleted ? "" : (message.editedContent ?? message.content));
      }
      // Unread is what is newer than the read cursor, in the open conversation
      // too: only the view knows whether the message can be seen, and it says
      // so (markConversationRead).
      if (isUnread(state, partnerPubkey, message, myPubkey)) contact.unreadCount += 1;
      if (room) takeRoomMessage(contact, { me: myPubkey, by: message.senderPubkey, at: message.createdAt, ...room });
      insertContactSorted(state.contacts, contact);

      state.mutationCounter += 1;
    },

    /** Messages belong in another conversation: a member of a room named the
     *  person who wrote them, or an id turned out to be somebody's key. With
     *  `people` it is the conversation itself that goes on as `to`, as the room
     *  of these people or the chat with the one, and its settings go along. */
    moveDMs(
      state,
      action: PayloadAction<{ from: string; to: string; messages: DMMessage[]; claim?: string; people?: string[] }>,
    ) {
      const { from, to, messages, claim, people } = action.payload;
      const me = state.myPubkey;
      const source = state.contacts.find((c) => c.pubkey === from);
      if (!source) return;
      let target = state.contacts.find((c) => c.pubkey === to);
      if (!target) {
        state.contacts.push({ pubkey: to, lastMessageAt: source.lastMessageAt, lastMessagePreview: "", unreadCount: 0 });
        target = state.contacts[state.contacts.length - 1];
      }
      // What was not read there is not read here either.
      const unread = Math.min(source.unreadCount, messages.filter((m) => isUnread(state, from, m, me)).length);
      source.unreadCount -= unread;
      target.unreadCount += unread;

      const plain = original(state)!.messages;
      const ids = new Set(messages.map((m) => m.wrapId));
      const without = (id: string) => (plain[id] ?? []).filter((m) => !ids.has(m.wrapId));
      const moved = messages.map((m) => ({ ...m, roomClaim: claim, reactions: structuredClone(m.reactions) }));
      for (const m of moved) applyWhatCameFirst(state, m);
      state.messages[from] = without(from);
      state.messages[to] = [...without(to), ...moved].sort(byDate);

      if (people) {
        const { openedAt = source.lastMessageAt, since, subject, subjectAt = openedAt, writers } = source;
        for (const field of ["isRoom", "participants", "subject", "subjectAt", "openedAt", "since", "writers"] as const) delete source[field];
        // A room that is there already keeps what it has.
        if (people.length > 1) Object.assign(target, { isRoom: true, participants: people, since, subject, subjectAt, openedAt, writers }, { ...target });
        if (from !== to) {
          const read = state.lastReadTimestamps;
          read[to] = Math.max(read[to] ?? 0, read[from] ?? 0);
          let rec = flagsToRecord(state.flags, {});
          for (const field of ["pinned", "archived", "muted"] as const) {
            if (!isDMFlagSet(rec, field, from)) continue;
            rec = coreSetDMFlag(rec, field, to, true, { until: rec[field][from] });
            rec = coreSetDMFlag(rec, field, from, false);
          }
          const timer = rec.expireAfter[from]?.s;
          if (timer) rec = coreSetDMExpireAfter(coreSetDMExpireAfter(rec, to, timer), from, 0);
          state.flags = recordToFlags(rec);
          for (const map of [read, state.typing, state.unreadDividers]) delete map[from];
          if (state.activeConversation === from) state.activeConversation = to;
        }
      } else if (target.isRoom) {
        for (const m of messages) {
          const names = m.senderPubkey === me ? [] : [m.senderPubkey];
          takeRoomMessage(target, { me: me ?? "", by: m.senderPubkey, names, at: m.createdAt });
        }
      }

      for (const c of [source, target]) {
        const msgs = state.messages[c.pubkey];
        if (msgs.length) c.lastMessageAt = msgs[msgs.length - 1].createdAt;
        refreshContactPreview(state, c.pubkey);
        capUnread(state, c, msgs, me);
      }
      if (!source.isRoom && !state.messages[from].length) {
        delete state.messages[from];
        state.contacts = state.contacts.filter((c) => c.pubkey !== from);
      }
      state.contacts.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      state.mutationCounter += 1;
    },

    /** Record a wrap that carries no message so the NIP-77 inbox reconcile
     *  stops re-requesting it. */
    markDMWrapProcessed(state, action: PayloadAction<string>) {
      markWrapProcessed(state, action.payload);
    },

    /** The same for one that brought a shared-project key (see isWrapDone). */
    markDMKeyWrapProcessed(state, { payload: wrapId }: PayloadAction<string>) {
      if (markWrapProcessed(state, wrapId)) state.keyWrapIds = [...state.keyWrapIds, wrapId].slice(-MAX_KEY_WRAPS);
    },

    setActiveConversation(state, action: PayloadAction<string | null>) {
      const id = action.payload;
      state.activeConversation = id;
      if (!id) return;
      // The unread divider goes above what was unread until now.
      const unread = state.contacts.find((c) => c.pubkey === id)?.unreadCount;
      if (unread) state.unreadDividers[id] = unread;
      markAllRead(state, id);
    },

    /** The newest message of an open conversation can be seen (DMConversation
     *  decides that). */
    markConversationRead(state, action: PayloadAction<string>) {
      markAllRead(state, action.payload);
    },

    clearDMUnreadDivider(state, action: PayloadAction<string>) {
      delete state.unreadDividers[action.payload];
    },

    /** Delete a single message locally by wrapId */
    deleteDMMessage(
      state,
      action: PayloadAction<{ partnerPubkey: string; wrapId: string }>,
    ) {
      const { partnerPubkey, wrapId } = action.payload;
      const msgs = state.messages[partnerPubkey];
      if (!msgs) return;
      const remaining = msgs.filter((m) => m.wrapId !== wrapId);
      state.messages[partnerPubkey] = remaining;

      const contact = refreshContactPreview(state, partnerPubkey);
      if (contact && remaining.length > 0) {
        contact.lastMessageAt = remaining[remaining.length - 1].createdAt;
      } else if (contact) {
        // No messages left — remove the contact entirely
        state.contacts = state.contacts.filter((c) => c.pubkey !== partnerPubkey);
        delete state.messages[partnerPubkey];
      }

      state.mutationCounter += 1;
    },

    /** Edit a DM message (local state update).
     *  Ownership-gated (#23/#32): only the ORIGINAL author may edit — a DM partner
     *  cannot rewrite YOUR messages. senderPubkey is the inner rumor's author. */
    editDMMessage(
      state,
      action: PayloadAction<{
        partnerPubkey: string;
        rumorId: string;
        newContent: string;
        editedAt: number;
        senderPubkey: string;
        /** The edit wrap's id, for at-most-once application. */
        wrapId?: string;
        /** When the message it changes disappears. */
        expiresAt?: number;
      }>,
    ) {
      const { partnerPubkey, rumorId, newContent, editedAt, senderPubkey, expiresAt } = action.payload;
      if (!isNewChange(state, action.payload)) return;

      const msg = findAnchor(state, partnerPubkey, rumorId);
      if (!msg) {
        // Anchor not here yet (backlog order is random): park it for addDMMessage.
        bufferPendingControl(state, rumorId, { type: "edit", content: newContent, editedAt, sender: senderPubkey, expiresAt });
        return;
      }
      // Apply only when the editor authored the target message.
      if (!applyDMControl(msg, { type: "edit", content: newContent, editedAt, sender: senderPubkey })) return;

      // #87: refresh the conversation-list preview when the latest message is edited.
      refreshContactPreview(state, partnerPubkey);
      state.mutationCounter += 1;
    },

    /** Mark a DM message as remotely deleted.
     *  Ownership-gated (#23/#32): only the original author may delete-for-everyone. */
    remoteDeleteDMMessage(
      state,
      action: PayloadAction<{
        partnerPubkey: string;
        rumorId: string;
        senderPubkey: string;
        wrapId?: string;
      }>,
    ) {
      const { partnerPubkey, rumorId, senderPubkey } = action.payload;
      if (!isNewChange(state, action.payload)) return;

      const msg = findAnchor(state, partnerPubkey, rumorId);
      if (!msg) {
        bufferPendingControl(state, rumorId, { type: "delete", sender: senderPubkey });
        return;
      }
      if (!applyDMControl(msg, { type: "delete", sender: senderPubkey })) return;

      refreshContactPreview(state, partnerPubkey);
      state.mutationCounter += 1;
    },

    /** Add an emoji reaction to a DM (typed rumor `dm_reaction`, anchored on the
     *  target's rumorId). Either party may react; the reactor is the rumor's
     *  author. wrapId dedupes the self-wrap echo of an optimistic react. */
    reactDMMessage(
      state,
      action: PayloadAction<{
        partnerPubkey: string;
        rumorId: string;
        emoji: string;
        reactorPubkey: string;
        wrapId?: string;
      }>,
    ) {
      handleDMReaction(state, action.payload, false);
    },

    /** Remove the reactor's emoji reaction (typed rumor `dm_reaction_remove`).
     *  Only the reactor's own entry is touched — you can't clear someone else's. */
    removeDMReaction(
      state,
      action: PayloadAction<{
        partnerPubkey: string;
        rumorId: string;
        emoji: string;
        reactorPubkey: string;
        wrapId?: string;
      }>,
    ) {
      handleDMReaction(state, action.payload, true);
    },

    /** A peer is typing in a conversation (kind-20014 rumor); hint expires at `until`. */
    setTyping(state, action: PayloadAction<{ conversationId: string; pubkey: string; until: number }>) {
      const { conversationId, pubkey, until } = action.payload;
      const map = state.typing[conversationId] ?? (state.typing[conversationId] = {});
      map[pubkey] = until;
    },

    /** Drop typing hints whose `until` has passed. */
    expireTyping(state, action: PayloadAction<number>) {
      const now = action.payload;
      for (const [conv, map] of Object.entries(state.typing)) {
        for (const [pk, until] of Object.entries(map)) {
          if (until <= now) delete map[pk];
        }
        if (Object.keys(map).length === 0) delete state.typing[conv];
      }
    },

    /** A delivered/read receipt (kind-20015 rumor) from a peer for our messages. */
    applyReceipt(
      state,
      action: PayloadAction<{ conversationId: string; rumorIds: string[]; status: DMReceiptStatus; from: string; wrapId?: string }>,
    ) {
      const { conversationId, rumorIds, status, from, wrapId } = action.payload;
      if (wrapId && !markWrapProcessed(state, wrapId)) return;
      const msgs = state.messages[conversationId];
      if (!msgs) return;
      const wanted = new Set(rumorIds);
      let changed = false;
      for (const m of msgs) {
        if (!m.rumorId || !wanted.has(m.rumorId)) continue;
        const delivered = m.deliveredTo ?? (m.deliveredTo = []);
        if (!delivered.includes(from)) {
          delivered.push(from);
          changed = true;
        }
        if (status === "read") {
          const read = m.readBy ?? (m.readBy = []);
          if (!read.includes(from)) {
            read.push(from);
            changed = true;
          }
        }
      }
      if (changed) state.mutationCounter += 1;
    },

    /** Merge a full v2 read-state record (docs/DM_WIRE_CONTRACT.md §6): read
     *  cursors take the max, flags merge per-key LWW with tombstones. */
    applyReadStateRecord(state, action: PayloadAction<DMReadStateRecordV2>) {
      const merged = mergeDMReadState(flagsToRecord(state.flags, state.lastReadTimestamps), action.payload);
      state.lastReadTimestamps = merged.lastRead;
      state.flags = recordToFlags(merged);
      // The plain messages: a draft makes a proxy of each one that is read.
      const { messages } = original(state)!;
      for (const contact of state.contacts) capUnread(state, contact, messages[contact.pubkey] ?? [], state.myPubkey);
    },

    /** Pin / archive / mute (or undo) a conversation. `until` applies to mute
     *  (unix seconds; omitted = forever). */
    setConversationFlag(
      state,
      action: PayloadAction<{ field: DMFlagField; conversationId: string; on: boolean; until?: number; now?: number }>,
    ) {
      const { field, conversationId, on, until, now } = action.payload;
      const rec = coreSetDMFlag(flagsToRecord(state.flags, state.lastReadTimestamps), field, conversationId, on, { until, now });
      state.flags = recordToFlags(rec);
      state.mutationCounter += 1;
    },

    /** Set the disappearing-messages timer for a conversation (0 = off). */
    setConversationExpireAfter(
      state,
      action: PayloadAction<{ conversationId: string; seconds: number; now?: number }>,
    ) {
      const { conversationId, seconds, now } = action.payload;
      const rec = coreSetDMExpireAfter(flagsToRecord(state.flags, state.lastReadTimestamps), conversationId, seconds, now);
      state.flags = recordToFlags(rec);
      state.mutationCounter += 1;
    },

    /** A relay answered (or none did in time) for an own message's recipient
     *  wrap. Only a pending row moves; an echo may have settled it first. */
    dmSendResolved(state, action: PayloadAction<{ wrapId: string; ok: boolean; relay?: string }>) {
      const { wrapId, ok, relay } = action.payload;
      const msg = findByWrap(state, wrapId);
      if (!msg || msg.status !== "pending") return;
      msg.status = ok ? "sent" : "failed";
      if (ok && relay) msg.sentVia = relay;
      state.mutationCounter += 1;
    },

    /** A change of ours to a message went out, or (`failed`) did not get that
     *  far. The change itself is applied by its own action, before this one. */
    dmChangeStarted(state, action: PayloadAction<{ partnerPubkey: string; rumorId: string; change: DMUnsentChange }>) {
      const { partnerPubkey, rumorId, change } = action.payload;
      const msg = findAnchor(state, partnerPubkey, rumorId);
      if (!msg) return;
      dropUnsent(msg, change);
      (msg.unsent ??= []).push(change);
      state.mutationCounter += 1;
    },

    /** The relays answered, or none did in time. */
    dmChangeSettled(state, action: PayloadAction<{ partnerPubkey: string; rumorId: string; wrapId: string; ok: boolean }>) {
      const { partnerPubkey, rumorId, wrapId, ok } = action.payload;
      settleChange(state, partnerPubkey, rumorId, wrapId, ok);
    },

    /** The recipient wrap was accepted by an inbox relay but not by the
     *  platform relay: no push will follow (see DMMessage.pushMissed). */
    markDMPushMissed(state, action: PayloadAction<string>) {
      const msg = findByWrap(state, action.payload);
      if (!msg || msg.pushMissed) return;
      msg.pushMissed = true;
      state.mutationCounter += 1;
    },

    /** Flag (or clear) a message whose self-wrap did not publish. */
    markDMSyncWarning(state, action: PayloadAction<{ wrapId: string; warning: boolean }>) {
      const { wrapId, warning } = action.payload;
      const msg = findByWrap(state, wrapId);
      if (!msg) return;
      if (warning) msg.syncWarning = true;
      else delete msg.syncWarning;
      state.mutationCounter += 1;
    },

    /** The publish outbox delivered a self-wrap it was holding (later this
     *  session, or replayed after a relaunch): clear that message's sync
     *  warning, in whichever conversation it is. */
    clearDMSyncWarning(state, action: PayloadAction<string>) {
      const msg = findByWrap(state, action.payload);
      if (!msg?.syncWarning) return;
      delete msg.syncWarning;
      state.mutationCounter += 1;
    },

    /** Disappearing messages whose time is up (docs/DM_WIRE_CONTRACT.md §5) go,
     *  with every copy of their text here; the bell's entries go on the same
     *  action. The conversation keeps its place in the list, emptied or not. */
    pruneExpiredDMs(state, action: PayloadAction<{ now: number; myPubkey: string }>) {
      const { now, myPubkey } = action.payload;
      const stays = (x: { expiresAt?: number }) => (x.expiresAt ?? Infinity) > now;
      // Looked for in the plain state: this runs all the time, over every
      // message, and a draft makes a proxy of each one that is read.
      const { messages, pendingControl } = original(state)!;
      for (const [id, msgs] of Object.entries(messages)) {
        // The time of a message that was not sent has not begun to run.
        const kept = msgs.filter((m) => stays(m) || m.status === "failed");
        if (kept.length === msgs.length) continue;
        state.messages[id] = kept;
        const contact = refreshContactPreview(state, id);
        if (contact) capUnread(state, contact, kept, myPubkey);
        state.mutationCounter += 1;
      }
      for (const [rumorId, parked] of Object.entries(pendingControl)) {
        if (parked.every(stays)) continue;
        state.pendingControl[rumorId] = parked.filter(stays);
        if (!state.pendingControl[rumorId].length) delete state.pendingControl[rumorId];
        state.mutationCounter += 1;
      }
    },

    /** A room made here, before its first message. */
    addRoom(state, action: PayloadAction<{ conversationId: string; participants: string[]; subject?: string }>) {
      const { conversationId, participants: names, subject } = action.payload;
      const me = state.myPubkey ?? "";
      const at = Math.floor(Date.now() / 1000);
      const contact: DMContact = { pubkey: conversationId, lastMessageAt: at, lastMessagePreview: "", unreadCount: 0 };
      takeRoomMessage(contact, { me, by: me, names, subject, at });
      insertContactSorted(state.contacts, contact);
      state.messages[conversationId] = [];
      state.mutationCounter += 1;
    },

    /** Delete an entire conversation locally */
    deleteDMConversation(state, action: PayloadAction<string>) {
      const pubkey = action.payload;
      delete state.messages[pubkey];
      state.contacts = state.contacts.filter((c) => c.pubkey !== pubkey);
      delete state.unreadDividers[pubkey];
      if (state.activeConversation === pubkey) {
        state.activeConversation = null;
      }
      state.mutationCounter += 1;
    },

    /** Bulk-restore persisted DM state from IndexedDB on startup.
     *  Filters out corrupted messages (e.g. undecrypted ciphertext that leaked
     *  through due to NIP-07 extension bugs). */
    restoreDMState(
      state,
      action: PayloadAction<{
        messages?: Record<string, DMMessage[]>;
        contacts?: SavedDMContact[];
        processedWrapIds?: string[];
        keyWrapIds?: string[];
        lastReadTimestamps?: Record<string, number>;
        flags?: DMFlags;
        pendingControl?: Record<string, PendingDMControl[]>;
      }>,
    ) {
      const { messages, contacts, processedWrapIds, keyWrapIds, lastReadTimestamps, flags, pendingControl } = action.payload;

      if (flags) {
        const merged = mergeDMReadState(flagsToRecord(state.flags, {}), flagsToRecord(flags, {}));
        state.flags = recordToFlags(merged);
      }

      if (messages) {
        // No content-shape scrub here: core's unwrap (seal signature, kind
        // gate, rumor-id recompute, NIP-44 MAC) is what keeps ciphertext out,
        // and a body that is only an npub or a hex id is a real message
        // (docs/DM_WIRE_CONTRACT.md §1 step 9).
        const cleaned: Record<string, DMMessage[]> = {};
        const now = Math.floor(Date.now() / 1000);
        const slow = isClockSlow(messages, state.myPubkey, now);
        for (const [pubkey, msgs] of Object.entries(messages)) {
          const valid = msgs
            .filter((m) => typeof m.content === "string")
            .map((m) => ({
              ...m,
              // Saved with a date too far ahead: see `sortDate`.
              ...(!slow && sortDate(m.createdAt, now, []) !== m.createdAt && { createdAt: now, sentAt: m.createdAt }),
              // What still waited for an answer in the previous session gets none.
              ...(m.status === "pending" && { status: "failed" as const }),
              ...(m.unsent && { unsent: m.unsent.map((c) => ({ ...c, failed: true })) }),
            }));
          // Empty is fine (all of it disappeared, or a room nobody has written
          // in yet); a conversation of which nothing is readable is not one.
          if (valid.length > 0 || msgs.length === 0) cleaned[pubkey] = valid;
        }
        state.messages = cleaned;

        // Rebuild contacts to match cleaned messages
        if (contacts) {
          state.contacts = contacts
            .filter((c) => cleaned[c.pubkey])
            .map(({ people = [], ...c }) => ({
              ...c,
              lastMessageAt: slow ? c.lastMessageAt : Math.min(c.lastMessageAt, now),
              // Earlier versions counted me in.
              ...(c.participants &&
                fitRoom({ ...c, participants: (people.length ? people : c.participants).filter((p) => p !== state.myPubkey) })),
            }));
        }
      } else if (contacts) {
        state.contacts = contacts;
      }

      if (processedWrapIds) {
        state.processedWrapIds = processedWrapIds;
        // Rebuild the O(1) lookup set
        const set: Record<string, true> = {};
        for (const id of processedWrapIds) {
          set[id] = true;
        }
        state.processedWrapIdSet = set;
        state.keyWrapIds = keyWrapIds ?? [];
      }

      if (pendingControl) {
        for (const [rumorId, list] of Object.entries(pendingControl)) {
          if (!Array.isArray(list) || list.length === 0) continue;
          const merged: PendingDMControl[] = [];
          for (const c of [...list, ...(state.pendingControl[rumorId] ?? [])]) parkControl(merged, c);
          state.pendingControl[rumorId] = merged;
        }
      }

      if (lastReadTimestamps) {
        // Merge: take max per conversation
        for (const [pubkey, ts] of Object.entries(lastReadTimestamps)) {
          const existing = state.lastReadTimestamps[pubkey];
          if (!existing || ts > existing) {
            state.lastReadTimestamps[pubkey] = ts;
          }
        }
      }

      // If a conversation is currently being viewed (e.g. user navigated
      // before persistence finished loading), clear that contact's unread
      // count to prevent stale badges after restore.
      if (state.activeConversation) {
        const active = state.contacts.find(
          (c) => c.pubkey === state.activeConversation,
        );
        if (active && active.unreadCount > 0) {
          active.unreadCount = 0;
        }
      }
    },
  },
  extraReducers: (builder) => {
    builder.addCase(login, (state, action) => {
      state.myPubkey = action.payload.pubkey;
    });
  },
});

export const {
  addDMMessage,
  moveDMs,
  dmSendResolved,
  dmChangeStarted,
  dmChangeSettled,
  markDMPushMissed,
  markDMWrapProcessed,
  markDMKeyWrapProcessed,
  setActiveConversation,
  markConversationRead,
  clearDMUnreadDivider,
  deleteDMMessage,
  editDMMessage,
  remoteDeleteDMMessage,
  reactDMMessage,
  removeDMReaction,
  deleteDMConversation,
  restoreDMState,
  setTyping,
  expireTyping,
  applyReceipt,
  applyReadStateRecord,
  setConversationFlag,
  setConversationExpireAfter,
  markDMSyncWarning,
  clearDMSyncWarning,
  pruneExpiredDMs,
  addRoom,
} = dmSlice.actions;
