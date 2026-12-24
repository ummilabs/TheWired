// DM send paths — wire contract v1 (docs/DM_WIRE_CONTRACT.md).
//
// Write the spec form: `e` reply anchors, kind-7 reactions, kind-15 encrypted
// files, seal+wrap `expiration` for disappearing chats / typing / receipts.
// Edits, deletes and un-react stay typed kind-14 rumors (no spec form exists).
// Every message is sent as a recipient wrap + a self-wrap sharing one rumor;
// rooms fan out one wrap per participant. Self-wrap failures are surfaced on
// the message (syncWarning) instead of a console line. A change to a message
// (edit, delete, reaction, un-react) is followed the same way: sendChange.
//
// "Sent" means the message can reach the other side's phone: a recipient wrap
// counts only when the platform relay (the one relay the backend's push
// ingester and the mobile app read) or one of the recipient's kind-10050
// relays accepted it. A public relay's OK alone leaves the row pending. The
// self-wrap always goes to the platform relay too and is tracked against it;
// a miss there is the sync warning (our other devices sync from that relay).

import * as nip19 from "nostr-tools/nip19";
import {
  textRumorTags,
  fileRumorTags,
  reactionRumorTags,
  controlRumorTags,
  typingRumorTags,
  receiptRumorTags,
  defaultExpirationFor,
  groupMembers,
  MAX_ROOM_OTHERS,
  KIND_DM_MESSAGE,
  KIND_DM_FILE,
  KIND_REACTION,
  KIND_DM_TYPING,
  KIND_DM_RECEIPT,
} from "@ishtarservices/core";
import { DM_EDIT_WINDOW_SECONDS } from "@ishtarservices/shared-types";
import type { DMFileMeta, DMReceiptStatus } from "@ishtarservices/shared-types";
import type { NostrEvent } from "@/types/nostr";
import { createGiftWrappedDM, createSelfWrap, buildRumor } from "@/lib/nostr/giftWrap";
import { createGroupMessageWraps } from "@/lib/nostr/nip17Room";
import { relayManager, type PublishOutcome } from "@/lib/nostr/relayManager";
import { recipientTargets, selfWrapTargets, APP_RELAY_URL } from "@/lib/nostr/dmRelayList";
import { placeOf } from "@/lib/nostr/dmPlacement";
import { publishOutbox } from "@/lib/nostr/publishOutbox";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import { buildMuteListEvent } from "@/lib/nostr/eventBuilder";
import { signAndPublish } from "@/lib/nostr/publish";
import { store } from "@/store";
import {
  addDMMessage,
  deleteDMMessage,
  dmSendResolved,
  dmChangeStarted,
  dmChangeSettled,
  markDMPushMissed,
  editDMMessage,
  remoteDeleteDMMessage,
  reactDMMessage,
  removeDMReaction as removeDMReactionAction,
  markDMSyncWarning,
  conversationExpireAfter,
  addRoom,
  type DMContact,
  type DMMessage,
  type DMUnsentChange,
} from "@/store/slices/dmSlice";
import { setMuteList } from "@/store/slices/identitySlice";
import { getDMPrefs } from "./dmPrefs";

export { DM_EDIT_WINDOW_SECONDS };

/** Resolve an npub or hex string to a 64-char hex pubkey. */
function resolveHexPubkey(input: string): string {
  if (/^[0-9a-f]{64}$/i.test(input)) return input.toLowerCase();
  try {
    const decoded = nip19.decode(input);
    if (decoded.type === "npub") return decoded.data;
  } catch {
    // fall through to error
  }
  throw new Error("Invalid recipient. Provide an npub or 64-character hex pubkey.");
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function roomOf(conversationId: string): DMContact | undefined {
  const c = store.getState().dm.contacts.find((c) => c.pubkey === conversationId);
  return c?.isRoom ? c : undefined;
}

/** The message a change points at, if it is still here. */
function messageOf(conversationId: string, rumorId: string): DMMessage | undefined {
  return store.getState().dm.messages[conversationId]?.find((m) => (m.rumorId ?? m.wrapId) === rumorId);
}

/** The conversation a message is in. Its room can get another id while a change
 *  to it is signed, or while a relay is still to answer. */
function whereIs(rumorId: string): string | undefined {
  return Object.keys(store.getState().dm.messages).find((id) => messageOf(id, rumorId));
}

/** A "friend" for typing/receipt purposes: accepted request + followed. */
export function isFriend(pubkey: string): boolean {
  const s = store.getState();
  if (!s.identity.followList.includes(pubkey)) return false;
  return s.friendRequests.requests.some((r) => r.pubkey === pubkey && r.status === "accepted");
}

interface PublishResult {
  rumorId: string;
  createdAt: number;
  selfWrapId: string;
  /** Relay connections the recipient wrap(s) were handed to. */
  sent: number;
  /** Relays the self-wrap was handed to (0 = not synced to our other devices). */
  selfSent: number;
  /** With `track`: the counting relay that accepted a recipient wrap, or null
   *  when every counting relay refused or none answered within DM_SEND_TIMEOUT_MS. */
  accepted?: Promise<string | null>;
  /** With `track` (and a self-wrap): the platform relay's URL once it accepted
   *  the self-wrap, null when it refused or never answered. */
  selfAccepted?: Promise<string | null>;
  /** With `track`: every recipient wrap's per-relay verdicts, once settled. */
  outcomes?: Promise<PublishOutcome[]>;
  /** The self-wrap and where it went — for the outbox retry when the platform
   *  relay did not take it. */
  selfWrap?: { event: NostrEvent; targets: string[] };
}

/** How long an own message waits for a relay OK before it shows as failed
 *  (the mobile app uses the same 10 s). */
export const DM_SEND_TIMEOUT_MS = 10_000;

/** The first wrap a counting relay accepted; null once every one settled without. */
function firstAccepted(acceptances: Promise<string | null>[]): Promise<string | null> {
  if (acceptances.length === 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    let left = acceptances.length;
    for (const a of acceptances) {
      void a.then((relay) => {
        if (relay) resolve(relay);
        else if (--left === 0) resolve(null);
      });
    }
  });
}

/** Hand a self-wrap to its relays, tracked against the platform relay when asked. */
function publishSelfWrap(wrap: NostrEvent, track: boolean | undefined) {
  const targets = selfWrapTargets();
  if (!track) return { sent: relayManager.publish(wrap, targets), accepted: undefined, targets };
  const t = relayManager.publishTracked(wrap, targets, { timeout: DM_SEND_TIMEOUT_MS, countAs: [APP_RELAY_URL] });
  return { sent: t.sent, accepted: t.accepted, targets };
}

/** The platform relay's verdict inside a tracked publish (keys are dialed URLs). */
function appRelayVerdict(o: PublishOutcome): "accepted" | "refused" | "silent" | undefined {
  for (const [url, v] of Object.entries(o.byRelay)) {
    if ((normalizeRelayUrl(url) ?? url) === APP_RELAY_URL) return v;
  }
  return undefined;
}

/** Sent somewhere, but the platform relay accepted none of the recipient
 *  wraps: no push will follow for this message. */
function pushMissed(outcomes: PublishOutcome[]): boolean {
  const anyAccepted = outcomes.some((o) => o.acceptedBy !== null);
  const appAccepted = outcomes.some((o) => appRelayVerdict(o) === "accepted");
  return anyAccepted && !appAccepted;
}

/**
 * Build one rumor, wrap it for every recipient (+ self unless `noSelfWrap`)
 * and publish. Works for 1:1 and rooms.
 */
async function publishRumor(
  conversationId: string,
  content: string,
  extraTags: string[][],
  opts: { kind?: number; createdAt?: number; expiration?: number; noSelfWrap?: boolean; track?: boolean } = {},
): Promise<PublishResult> {
  const myPubkey = store.getState().identity.pubkey;
  if (!myPubkey) throw new Error("Not logged in");
  if (relayManager.getWriteRelays().length === 0) {
    throw new Error("No write relays connected. Please check your connection and try again.");
  }
  const wrapOpts = opts.expiration !== undefined ? { expiration: opts.expiration } : undefined;
  const room = roomOf(conversationId);
  // A message that reached no relay of the other side goes back to its author.
  // Our own copy must not go out then: our devices would show it as sent.
  const unsent = (sent: number) => !!opts.track && sent === 0;

  if (room) {
    const participants = room.participants ?? [];
    if (participants.length > MAX_ROOM_OTHERS) throw new Error("This room has too many people to write to.");
    const result = await createGroupMessageWraps(content, participants, myPubkey, {
      // An id that is made of its people's keys says nothing they don't.
      roomId: groupMembers(room.pubkey) ? undefined : room.pubkey,
      subject: room.subject,
      extraTags,
      kind: opts.kind,
      createdAt: opts.createdAt,
      expiration: opts.expiration,
      noSelfWrap: opts.noSelfWrap,
    });
    let sent = 0;
    let selfSent = 0;
    let selfWrapId = "";
    let selfAccepted: Promise<string | null> | undefined;
    let selfWrapOut: PublishResult["selfWrap"];
    const acceptances: Promise<string | null>[] = [];
    const outcomes: Promise<PublishOutcome>[] = [];
    // Our own copy last: see `unsent`.
    const wraps = [...result.wraps].sort((a, b) => Number(a.to === myPubkey) - Number(b.to === myPubkey));
    for (const { to, wrap } of wraps) {
      if (to === myPubkey) {
        if (unsent(sent)) continue;
        const self = publishSelfWrap(wrap, opts.track);
        selfSent = self.sent;
        selfAccepted = self.accepted;
        selfWrapId = wrap.id;
        selfWrapOut = { event: wrap, targets: self.targets };
      } else {
        const { targets, countAs } = await recipientTargets(to);
        if (opts.track) {
          const t = relayManager.publishTracked(wrap, targets, { timeout: DM_SEND_TIMEOUT_MS, countAs });
          sent += t.sent;
          acceptances.push(t.accepted);
          outcomes.push(t.outcome);
        } else {
          sent += relayManager.publish(wrap, targets);
        }
      }
    }
    return {
      rumorId: result.rumorId,
      createdAt: result.createdAt,
      selfWrapId,
      sent,
      selfSent,
      ...(opts.track ? { accepted: firstAccepted(acceptances), outcomes: Promise.all(outcomes) } : {}),
      ...(selfAccepted ? { selfAccepted } : {}),
      ...(selfWrapOut ? { selfWrap: selfWrapOut } : {}),
    };
  }

  const peer = resolveHexPubkey(conversationId);
  const sharedRumor = await buildRumor(myPubkey, peer, content, extraTags.length > 0 ? extraTags : undefined, {
    kind: opts.kind ?? KIND_DM_MESSAGE,
    createdAt: opts.createdAt,
  });
  const { wrap: recipientWrap } = await createGiftWrappedDM(content, peer, extraTags, sharedRumor, wrapOpts);
  // Signed before anything is published: when the signer gives up here, nothing
  // went out, and trying again does not deliver the message twice.
  const selfWrap = opts.noSelfWrap ? null : (await createSelfWrap(content, peer, extraTags, sharedRumor, wrapOpts)).wrap;
  const { targets, countAs } = await recipientTargets(peer);
  let sent: number;
  let accepted: Promise<string | null> | undefined;
  let outcome: Promise<PublishOutcome> | undefined;
  if (opts.track) {
    ({ sent, accepted, outcome } = relayManager.publishTracked(recipientWrap, targets, { timeout: DM_SEND_TIMEOUT_MS, countAs }));
  } else {
    sent = relayManager.publish(recipientWrap, targets);
  }
  let selfSent = 0;
  let selfWrapId = "";
  let selfAccepted: Promise<string | null> | undefined;
  let selfWrapOut: PublishResult["selfWrap"];
  if (selfWrap && !unsent(sent)) {
    const self = publishSelfWrap(selfWrap, opts.track);
    selfSent = self.sent;
    selfAccepted = self.accepted;
    selfWrapId = selfWrap.id;
    selfWrapOut = { event: selfWrap, targets: self.targets };
  }
  return {
    rumorId: sharedRumor.id,
    createdAt: sharedRumor.created_at,
    selfWrapId,
    sent,
    selfSent,
    ...(accepted ? { accepted } : {}),
    ...(outcome ? { outcomes: outcome.then((o) => [o]) } : {}),
    ...(selfAccepted ? { selfAccepted } : {}),
    ...(selfWrapOut ? { selfWrap: selfWrapOut } : {}),
  };
}

/**
 * Settle an own row once the relays answered.
 *  - The recipient wrap's counting OK decides sent/failed (and records the relay).
 *  - Once every relay has answered: sent somewhere but not on the platform
 *    relay → `pushMissed` (the recipient gets no push for it).
 *  - A self-wrap the platform relay did not accept raises the sync warning and
 *    goes into the publish outbox addressed to the platform relay; the outbox
 *    re-publishes it on reconnect and next launch, and its OK clears the
 *    warning (`wireSelfWrapOutboxAcks`, also after a relaunch).
 */
function trackSend(r: PublishResult): void {
  const wrapId = r.selfWrapId;
  void r.accepted?.then((relay) => {
    store.dispatch(dmSendResolved({ wrapId, ok: relay !== null, relay: relay ?? undefined }));
  });
  void r.outcomes?.then((outcomes) => {
    if (pushMissed(outcomes)) store.dispatch(markDMPushMissed(wrapId));
  });
  void r.selfAccepted?.then((relay) => {
    if (relay !== null) return;
    store.dispatch(markDMSyncWarning({ wrapId, warning: true }));
    if (r.selfWrap) publishOutbox.record(r.selfWrap.event, [APP_RELAY_URL]);
  });
}

/**
 * Send a change to a message and show it here. It is followed like a message:
 * the same relays count, with the same time to answer. A change that was not
 * delivered stays on this device and is marked on the message, where it can be
 * sent again (`retryDMChange`). Taking it back would be wrong whenever a relay
 * did take it and only the answer got lost, and would throw away an edit's text.
 */
async function sendChange(
  conversationId: string,
  rumorId: string,
  change: Pick<DMUnsentChange, "type" | "emoji">,
  rumor: { content: string; tags: string[][]; kind?: number; createdAt?: number },
  /** Show it here. `wrapId` is the self-wrap's, so its echo counts as seen. */
  apply: (
    by: { partnerPubkey: string; rumorId: string; wrapId?: string; expiresAt?: number },
    myPubkey: string,
    createdAt: number,
  ) => void,
): Promise<void> {
  const myPubkey = store.getState().identity.pubkey;
  if (!myPubkey) throw new Error("Not logged in");
  const target = roomOf(conversationId) ? conversationId : resolveHexPubkey(conversationId);
  const anchor = () => ({ partnerPubkey: whereIs(rumorId) ?? target, rumorId });
  const createdAt = rumor.createdAt ?? nowSec();
  // It expires with the message it changes, not by the conversation's timer:
  // later, an edit would keep text on the relays that has disappeared; sooner,
  // a device that syncs after it would show the message without it.
  const expiresAt = messageOf(target, rumorId)?.expiresAt;

  let r: PublishResult | undefined;
  try {
    r = await publishRumor(target, rumor.content, rumor.tags, { kind: rumor.kind, createdAt, expiration: expiresAt, track: true });
  } catch (err) {
    console.error(`DM ${change.type} not sent:`, err);
  }
  // Signing can take a while, and the account may have been switched meanwhile:
  // this store is then another account's.
  if (store.getState().identity.pubkey !== myPubkey) return;

  const wrapId = r?.selfWrapId;
  apply({ ...anchor(), wrapId, expiresAt }, myPubkey, createdAt);
  // Handed to no relay of the other side, it has failed already: no answer
  // will come, and our own copy was kept back (publishRumor).
  const out = r?.sent ? r : undefined;
  store.dispatch(dmChangeStarted({ ...anchor(), change: out ? { ...change, wrapId } : { ...change, failed: true } }));
  void out?.accepted?.then((relay) => {
    store.dispatch(dmChangeSettled({ ...anchor(), wrapId: out.selfWrapId, ok: relay !== null }));
  });
  void out?.selfAccepted?.then((relay) => {
    if (relay === null && out.selfWrap) publishOutbox.record(out.selfWrap.event, [APP_RELAY_URL]);
  });
}

/** Seal/wrap expiration for an ordinary message in this conversation
 *  (disappearing-messages timer from the read-state record). */
function messageExpiration(conversationId: string, createdAt: number): number | undefined {
  return defaultExpirationFor("message", createdAt, conversationExpireAfter(store.getState().dm.flags, conversationId));
}

/** Send a message and keep it here, as pending until a relay answers. Resolves
 *  to the conversation it is in, or to nothing when the account was switched. */
async function sendMessage(
  conversationId: string,
  rumor: { content: string; tags: string[][]; kind?: number },
  row: Partial<DMMessage>,
): Promise<{ conversationId: string; wrapId: string; rumorId: string } | undefined> {
  const myPubkey = store.getState().identity.pubkey;
  if (!myPubkey) throw new Error("Not logged in");
  const room = roomOf(conversationId);
  const target = room ? conversationId : resolveHexPubkey(conversationId);
  const createdAt = nowSec();
  const expiresAt = messageExpiration(target, createdAt);
  const r = await publishRumor(target, rumor.content, rumor.tags, { kind: rumor.kind, createdAt, expiration: expiresAt, track: true });
  if (r.sent === 0) throw new Error("Failed to publish DM: no write relays available.");
  // Signing can take a while, and the account may have been switched meanwhile:
  // this store is then another account's.
  if (store.getState().identity.pubkey !== myPubkey) return;

  // Or the room has got another id. So it is filed like any message, by the
  // people it went to.
  const names = room?.participants ?? [target];
  const place = placeOf({ sender: myPubkey, createdAt, tags: [["g", target], ...names.map((key) => ["p", key])] }, myPubkey);
  const { selfWrapId: wrapId, rumorId } = r;
  store.dispatch(
    addDMMessage({
      partnerPubkey: place.id,
      myPubkey,
      message: {
        content: "",
        ...row,
        id: wrapId,
        senderPubkey: myPubkey,
        createdAt: r.createdAt,
        wrapId,
        rumorId,
        expiresAt,
        syncWarning: r.selfSent === 0 ? true : undefined,
        status: "pending",
      },
      room: place.kind === "room" ? { names: place.names, subject: room?.subject } : undefined,
    }),
  );
  trackSend(r);
  return { conversationId: place.id, wrapId, rumorId };
}

/** The message being replied to. Its rumorId is the anchor; wrapId only when a
 *  legacy row never stored one. */
interface DMReplyTarget {
  wrapId: string;
  rumorId?: string;
}

/**
 * Send a text DM (kind 14). Replies carry the target's RUMOR id in an `e` tag
 * (spec form); `q` is only written for a true quote.
 */
export async function sendDM(conversationId: string, content: string, replyTo?: DMReplyTarget, emojiTags?: string[][]): Promise<void> {
  const replyToWrapId = replyTo && (replyTo.rumorId ?? replyTo.wrapId);
  await sendMessage(
    conversationId,
    { content, tags: textRumorTags({ replyTo: replyToWrapId, emojiTags }) },
    { content, replyToWrapId, emojiTags: emojiTags?.length ? emojiTags : undefined },
  );
}

/**
 * Send an encrypted file message (kind 15). `meta` comes from
 * `encryptDMFile` + the Blossom upload; the caption (if any) follows as a
 * text reply to the file rumor.
 */
export async function sendDMFile(
  conversationId: string,
  meta: DMFileMeta,
  opts: { caption?: string; replyTo?: DMReplyTarget } = {},
): Promise<void> {
  const replyToWrapId = opts.replyTo && (opts.replyTo.rumorId ?? opts.replyTo.wrapId);
  const { url, ...rest } = meta;
  const file = await sendMessage(
    conversationId,
    { content: url, tags: fileRumorTags(rest, { replyTo: replyToWrapId }), kind: KIND_DM_FILE },
    { replyToWrapId, kind: KIND_DM_FILE, attachment: meta },
  );
  const caption = opts.caption?.trim();
  if (file && caption) await sendDM(file.conversationId, caption, file);
}

/**
 * Send a failed own message again, as the mobile app does: the text the row
 * shows (or its file), reply anchor and emoji go out as a new message, and the
 * failed row goes once that send is handed to a relay (a throw keeps it).
 */
export async function resendDM(conversationId: string, wrapId: string): Promise<void> {
  const msg = store.getState().dm.messages[conversationId]?.find((m) => m.wrapId === wrapId);
  if (!msg || msg.status !== "failed") return;
  const replyTo = msg.replyToWrapId ? { wrapId: msg.replyToWrapId, rumorId: msg.replyToWrapId } : undefined;
  if (msg.kind === KIND_DM_FILE && msg.attachment) {
    await sendDMFile(conversationId, msg.attachment, { replyTo });
  } else {
    await sendDM(conversationId, msg.editedContent ?? msg.content, replyTo, msg.emojiTags);
  }
  store.dispatch(deleteDMMessage({ partnerPubkey: whereIs(msg.rumorId ?? wrapId) ?? conversationId, wrapId }));
}

/**
 * Edit a DM by sending a typed `dm_edit` rumor anchored on the original
 * rumor id. The 24-hour window is advisory (UI only).
 */
export async function editDM(
  conversationId: string,
  originalRumorId: string,
  newContent: string,
  originalCreatedAt: number,
): Promise<void> {
  if (nowSec() - originalCreatedAt > DM_EDIT_WINDOW_SECONDS) throw new Error("Edit window has expired");
  await sendEdit(conversationId, originalRumorId, newContent);
}

async function sendEdit(conversationId: string, rumorId: string, newContent: string): Promise<void> {
  // The newest edit stands everywhere, so this one is dated after the one it
  // replaces, whatever the clock of the device that one came from says.
  const current = messageOf(conversationId, rumorId);
  await sendChange(
    conversationId,
    rumorId,
    { type: "edit" },
    {
      content: newContent,
      tags: controlRumorTags("dm_edit", { targetRumorId: rumorId }),
      createdAt: Math.max(nowSec(), (current?.editedAt ?? 0) + 1),
    },
    (by, senderPubkey, editedAt) => store.dispatch(editDMMessage({ ...by, senderPubkey, newContent, editedAt })),
  );
}

/** Delete a DM for everyone (typed `dm_delete` rumor; best-effort). */
export async function deleteDMForEveryone(conversationId: string, originalRumorId: string): Promise<void> {
  await sendChange(
    conversationId,
    originalRumorId,
    { type: "delete" },
    { content: "", tags: controlRumorTags("dm_delete", { targetRumorId: originalRumorId }) },
    (by, senderPubkey) => store.dispatch(remoteDeleteDMMessage({ ...by, senderPubkey })),
  );
}

/** React to a DM with a unicode emoji — a kind-7 rumor (spec form). */
export async function reactToDM(conversationId: string, targetRumorId: string, emoji: string): Promise<void> {
  const content = emoji.trim();
  if (!content) throw new Error("Reaction emoji is required");
  if (!/^[0-9a-f]{64}$/i.test(targetRumorId)) throw new Error("Invalid reaction target");
  await sendChange(
    conversationId,
    targetRumorId,
    { type: "react", emoji: content },
    { content, tags: reactionRumorTags({ targetRumorId }), kind: KIND_REACTION },
    (by, reactorPubkey) => store.dispatch(reactDMMessage({ ...by, emoji: content, reactorPubkey })),
  );
}

/** Remove our own emoji reaction — typed `dm_reaction_remove` (no spec form). */
export async function removeDMReaction(conversationId: string, targetRumorId: string, emoji: string): Promise<void> {
  const content = emoji.trim();
  if (!content) throw new Error("Reaction emoji is required");
  await sendChange(
    conversationId,
    targetRumorId,
    { type: "unreact", emoji: content },
    { content, tags: controlRumorTags("dm_reaction_remove", { targetRumorId }) },
    (by, reactorPubkey) => store.dispatch(removeDMReactionAction({ ...by, emoji: content, reactorPubkey })),
  );
}

/** Send a change again that is marked as not delivered. Repeating one is safe:
 *  the other side applies it once. */
export async function retryDMChange(conversationId: string, wrapId: string, { type, emoji = "" }: DMUnsentChange): Promise<void> {
  const msg = store.getState().dm.messages[conversationId]?.find((m) => m.wrapId === wrapId);
  if (!msg) return;
  const rumorId = msg.rumorId ?? msg.wrapId;
  // On its way again: the mark goes at once, and comes back if this fails too.
  store.dispatch(dmChangeStarted({ partnerPubkey: conversationId, rumorId, change: { type, emoji: emoji || undefined } }));
  if (type === "edit") await sendEdit(conversationId, rumorId, msg.editedContent ?? msg.content);
  else if (type === "delete") await deleteDMForEveryone(conversationId, rumorId);
  else if (type === "react") await reactToDM(conversationId, rumorId, emoji);
  else await removeDMReaction(conversationId, rumorId, emoji);
}

// ─── Presence: typing + receipts (best-effort, friends only, opt-out) ───

const TYPING_THROTTLE_MS = 5000;
const lastTypingAt = new Map<string, number>();

/** Whether presence rumors may go to this conversation: every other
 *  participant must be a friend and the pref must be on. */
function presenceAllowed(conversationId: string, pref: "typing" | "receipts"): boolean {
  if (!getDMPrefs()[pref]) return false;
  const others = roomOf(conversationId)?.participants ?? [conversationId];
  return others.length > 0 && others.every(isFriend);
}

/** Send a typing hint (kind 20014, 30-s expiry, no self-wrap), at most one per 5 s. */
export async function sendTyping(conversationId: string): Promise<void> {
  if (!presenceAllowed(conversationId, "typing")) return;
  const now = Date.now();
  const last = lastTypingAt.get(conversationId) ?? 0;
  if (now - last < TYPING_THROTTLE_MS) return;
  lastTypingAt.set(conversationId, now);
  try {
    await publishRumor(conversationId, "", typingRumorTags(), {
      kind: KIND_DM_TYPING,
      expiration: defaultExpirationFor("typing", nowSec()),
      noSelfWrap: true,
    });
  } catch {
    // presence is best-effort
  }
}

/** Send a delivered/read receipt (kind 20015, 7-d expiry, no self-wrap).
 *  Returns false when nothing was sent (not friends / opted out / failed) so
 *  callers can retry later instead of marking the rumors as receipted. */
export async function sendReceipt(
  conversationId: string,
  status: DMReceiptStatus,
  rumorIds: string[],
): Promise<boolean> {
  if (rumorIds.length === 0 || !presenceAllowed(conversationId, "receipts")) return false;
  try {
    await publishRumor(conversationId, "", receiptRumorTags(status, rumorIds), {
      kind: KIND_DM_RECEIPT,
      expiration: defaultExpirationFor("receipt", nowSec()),
      noSelfWrap: true,
    });
    return true;
  } catch {
    return false; // best-effort
  }
}

// ─── Rooms ───

/** Create a NIP-17 room (≤ 10 participants) with a stable random room id. */
export function createRoom(participants: string[], subject?: string): string {
  const myPubkey = store.getState().identity.pubkey;
  if (!myPubkey) throw new Error("Not logged in");
  const others = Array.from(new Set(participants.map(resolveHexPubkey))).filter((p) => p !== myPubkey);
  if (others.length < 2) throw new Error("A room needs at least two other people");
  if (others.length > 9) throw new Error("Rooms are limited to 10 people");
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const roomId = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  store.dispatch(addRoom({ conversationId: roomId, participants: others, subject: subject?.trim() || undefined }));
  return roomId;
}

// ─── Block ───

/**
 * Block a pubkey: add it to the public kind-10000 mute list (NIP-51) and drop
 * its wraps locally (the pipeline checks the mute list before rendering).
 */
export async function blockPeer(pubkey: string): Promise<void> {
  const s = store.getState();
  const myPubkey = s.identity.pubkey;
  if (!myPubkey) throw new Error("Not logged in");
  const target = resolveHexPubkey(pubkey);
  if (s.identity.muteList.some((m) => m.type === "pubkey" && m.value === target)) return;
  const mutes = [...s.identity.muteList, { type: "pubkey" as const, value: target }];
  const unsigned = buildMuteListEvent(myPubkey, mutes);
  store.dispatch(setMuteList({ mutes, createdAt: unsigned.created_at }));
  try {
    await signAndPublish(unsigned);
  } catch (err) {
    store.dispatch(setMuteList({ mutes: s.identity.muteList, createdAt: unsigned.created_at + 1 }));
    throw err;
  }
}

/** Undo `blockPeer`. */
export async function unblockPeer(pubkey: string): Promise<void> {
  const s = store.getState();
  const myPubkey = s.identity.pubkey;
  if (!myPubkey) throw new Error("Not logged in");
  const target = resolveHexPubkey(pubkey);
  const mutes = s.identity.muteList.filter((m) => !(m.type === "pubkey" && m.value === target));
  if (mutes.length === s.identity.muteList.length) return;
  const unsigned = buildMuteListEvent(myPubkey, mutes);
  store.dispatch(setMuteList({ mutes, createdAt: unsigned.created_at }));
  await signAndPublish(unsigned);
}

