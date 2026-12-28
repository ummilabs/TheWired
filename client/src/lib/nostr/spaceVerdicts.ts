/**
 * What a space's own relay says about the things I post there.
 *
 * Sending is optimistic: a post shows at once and goes out behind it. The host
 * relay decides, though. It holds the limits the space's admins set
 * (docs/MODERATION.md § Limits on channels and roles), bans and mutes, and it
 * can say no. The post then has to go again from everywhere it was put, and
 * whoever wrote it has to hear why and get their words back.
 *
 * `publishOutbox` hears the answers and stops sending what was refused; this is
 * the rest of it.
 */
import { LRUCache } from "lru-cache";
import { store } from "@/store";
import { removeChatMessage, removeEvent, unindexEditedMessage } from "@/store/slices/eventsSlice";
import { removeReactionByEventId } from "@/store/slices/reactionsSlice";
import { removePoll, removeVoteByEventId } from "@/store/slices/pollsSlice";
import { removeNotification } from "@/store/slices/notificationSlice";
import { addRefusedPost, dropRefusedPost, setLastPostAt } from "@/store/slices/spacePostsSlice";
import { postRefusal, slowModeEnd } from "@/features/spaces/postingLimits";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import type { SpaceChannel } from "@/types/space";
import { deleteEvent } from "../db/eventStore";
import { forgetSeenEvents } from "./forgetSeen";
import { RELEASE_KINDS } from "./gatedTargets";
import { publishOutbox, type HostVerdict } from "./publishOutbox";
import { unpublishedId } from "./publishRefusals";

/** Answers, kept for whoever asks a moment later: a relay close by answers
 *  before the send is finished here. */
const settled = new LRUCache<string, HostVerdict>({ max: 200 });
const waiting = new Map<string, Set<(verdict: HostVerdict) => void>>();

/** The message an edit replaces. */
const editedBy = (event: NostrEvent): string | undefined =>
  event.kind === EVENT_KINDS.CHAT_MESSAGE
    ? event.tags.find((t) => t[0] === "e" && t[3] === "edit")?.[1]
    : undefined;

/** The channel a message or poll was put in: the one it names, else the
 *  space's default chat channel. */
function channelOf(event: NostrEvent): { key: string; channel?: SpaceChannel } | null {
  const spaceId = event.tags.find((t) => t[0] === "h")?.[1];
  if (!spaceId) return null;
  const named = event.tags.find((t) => t[0] === "channel")?.[1];
  const chat = (store.getState().spaces.channels[spaceId] ?? []).filter((c) => c.type === "chat" || c.id === named);
  const channel = named ? chat.find((c) => c.id === named) : (chat.find((c) => c.isDefault) ?? chat[0]);
  const id = named ?? channel?.id;
  return { key: id ? `${spaceId}:${id}` : spaceId, channel };
}

/** The post as the store shows it: in an encrypted space that is the opened
 *  message, kept under the id of the sealed one. */
const shownAs = (event: NostrEvent): NostrEvent => store.getState().events.entities[event.id] ?? event;

const isChat = (event: NostrEvent) =>
  event.kind === EVENT_KINDS.CHAT_MESSAGE || event.kind === EVENT_KINDS.POLL;

/** Did the account that is signed in post this? The outbox goes on sending
 *  after a switch of account, and an answer about the account before is not
 *  this one's: its words are not offered to be sent again under another name. */
const isOwn = (event: NostrEvent) => store.getState().identity.pubkey === event.pubkey;

/** The author's latest other edit of a message, if this one wasn't the first. */
function editBefore(edit: NostrEvent, originalId: string): string | undefined {
  let latest: NostrEvent | undefined;
  for (const e of Object.values(store.getState().events.entities)) {
    if (!e || e.id === edit.id || e.pubkey !== edit.pubkey || editedBy(e) !== originalId) continue;
    if (!latest || e.created_at > latest.created_at) latest = e;
  }
  return latest?.id;
}

/** A refused release stays, on this device only. The bell says so, unless the
 *  form it came from does (confirmSpacePost). */
function tellOfRelease(event: NostrEvent, message: string): void {
  if (!RELEASE_KINDS.has(event.kind)) return;
  import("@/features/music/unpublishedRelease").then((m) => m.tellUnpublished(event, "refused", message)).catch(() => {});
}

/** Undo what sending put into the store and IndexedDB. Safe to repeat. */
function takeBack(event: NostrEvent, message: string): void {
  const { dispatch } = store;
  // Reactions and votes are only ever kept in their tallies.
  if (event.kind === EVENT_KINDS.REACTION) {
    dispatch(removeReactionByEventId({ eventId: event.id, byPubkey: event.pubkey }));
  } else if (event.kind === EVENT_KINDS.POLL_RESPONSE) {
    dispatch(removeVoteByEventId({ eventId: event.id, byPubkey: event.pubkey }));
  } else {
    const shown = shownAs(event);
    // Anything else has a life outside the channel (a release, an article): the
    // screen that posted it asks for the answer (confirmSpacePost).
    if (!isChat(shown)) return tellOfRelease(event, message);
    const place = channelOf(shown);
    if (!place) return;
    const originalId = editedBy(shown);
    if (originalId) {
      dispatch(unindexEditedMessage({ originalId, editEventId: event.id, before: editBefore(shown, originalId) }));
    } else {
      dispatch(removeChatMessage({ contextId: place.key, eventId: event.id }));
      dispatch(removePoll(event.id));
    }
    dispatch(removeEvent(event.id));
    if (isOwn(event)) dispatch(addRefusedPost({ channelKey: place.key, post: { event: shown, message } }));
  }
  deleteEvent(event.id).catch(() => {});
  // Should the relay take it after all (sent again within the second it is the
  // same event), it has to be let in here too.
  forgetSeenEvents([event.id]);
}

/** Slow mode counts from the last message the relay took. */
function noteTurn(event: NostrEvent, verdict: HostVerdict): void {
  const shown = shownAs(event);
  if (!isOwn(event) || !isChat(shown) || editedBy(shown)) return;
  const place = channelOf(shown);
  const interval = place?.channel?.slowModeSeconds ?? 0;
  if (!place || interval === 0) return;
  const now = Date.now() / 1000;
  if (verdict.accepted) {
    store.dispatch(setLastPostAt({ channelKey: place.key, at: now }));
    return;
  }
  // Its clock and ours may differ: never count from the future.
  const end = slowModeEnd(verdict.message);
  if (end) store.dispatch(setLastPostAt({ channelKey: place.key, at: Math.min(end - interval, now) }));
}

/** The space whose settings refused this, if it was a setting. (A mute is none,
 *  and has its own source.) */
function refusedBySetting(event: NostrEvent, message: string): string | undefined {
  if (!message.startsWith("restricted:") || /\bmuted\b/.test(message)) return undefined;
  return event.tags.find((t) => t[0] === "h")?.[1];
}

/**
 * Call once at start-up, with the rest of the relay wiring. `rereadSettings`:
 * our copy of a space's settings let something through that the relay refused,
 * so it is out of date. The hint that they changed reaches only who is
 * connected at the time.
 */
export function wireSpaceVerdicts(rereadSettings: (spaceId: string) => void): void {
  publishOutbox.setHostVerdictHandler((event, verdict) => {
    settled.set(event.id, verdict);
    noteTurn(event, verdict);
    if (!verdict.accepted) {
      takeBack(event, verdict.message);
      const spaceId = refusedBySetting(event, verdict.message);
      if (spaceId) rereadSettings(spaceId);
    }
    for (const answer of waiting.get(event.id) ?? []) answer(verdict);
    waiting.delete(event.id);
  });
}

/** For the start of a send. Sent again within the second, a post is the same
 *  event, and what was said about it then no longer counts. */
export function awaitNewVerdict(eventId: string): void {
  settled.delete(eventId);
}

/** Has the space's relay refused this event? */
export function wasRefused(eventId: string): boolean {
  return settled.get(eventId)?.accepted === false;
}

/** For the end of a send: take the post back if the refusal came while it was
 *  still being put into the store. */
export function takeBackIfRefused(event: NostrEvent): void {
  const verdict = settled.get(event.id);
  if (verdict && !verdict.accepted) takeBack(event, verdict.message);
}

/** The space's relay's answer; null when none is due (the event went to no
 *  space) or none comes in time. */
function hostVerdict(eventId: string, timeoutMs: number): Promise<HostVerdict | null> {
  const known = settled.get(eventId);
  if (known) return Promise.resolve(known);
  if (!publishOutbox.awaitsHost(eventId)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const asking = waiting.get(eventId) ?? new Set();
    waiting.set(eventId, asking);
    const answer = (verdict: HostVerdict | null) => {
      clearTimeout(timer);
      asking.delete(answer);
      resolve(verdict);
    };
    const timer = setTimeout(() => answer(null), timeoutMs);
    asking.add(answer);
  });
}

/**
 * Wait until the space's own relay has taken a post, for whatever says "shared"
 * and moves on. Throws the reason, as a sentence, when it refuses. A relay that
 * says nothing in time counts as a yes: the outbox goes on trying.
 */
export async function confirmSpacePost(eventId: string, timeoutMs = 5_000): Promise<void> {
  const verdict = await hostVerdict(eventId, timeoutMs);
  if (!verdict || verdict.accepted) return;
  // The caller tells them, so neither the channel nor the bell has to.
  store.dispatch(dropRefusedPost(eventId));
  store.dispatch(removeNotification(unpublishedId("refused", eventId)));
  throw new Error(postRefusal(verdict.message));
}
