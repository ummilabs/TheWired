import { store } from "@/store";
import {
  addNotification,
  markReleasesSeen,
  markSpacePostsSeen,
  setActivitySeenAt,
  type InAppNotification,
  type NotificationPreferences,
} from "@/store/slices/notificationSlice";
import type { NostrEvent } from "@/types/nostr";
import { describeNotification } from "../notificationText";
import {
  RELEASE_KINDS,
  classifyActivity,
  classifyThreadReply,
  classifyWatched,
  offCatalogue,
  releaseAddress,
  type ActivityItem,
  type ThreadReplyItem,
  type WatchedItem,
} from "./classify";
import { feedWindowFor, type FeedWindow } from "./feedWindow";
import { displayNameOf, previewText } from "./preview";
import { namesEncryptedSpace } from "@/features/spaces/e2ee/spaceIdFormat";
import { loadSettings } from "@/features/settings/appSettingsStore";
import { coveredText } from "@/lib/content/contentWarning";
import { mutedBy, selectMuteRules } from "@/lib/content/muted";
import { verifyZapToMe, type VerifiedZap } from "./zapGate";
import {
  firstPublishedAt,
  isNotNews,
  isSpacePostKind,
  spacePostAddress,
  spacePostChannelType,
  spacePostPlaces,
  spacesOfPost,
  spaceWantsPosts,
  type SpacePostPlace,
} from "./spacePosts";
import { afterSpacePrime, ensureSpacePrimed } from "./spacePrime";
import { readPublishedAt } from "@/lib/nostr/publishedAt";

/**
 * Activity on my notes, as bell entries. Called by the notification
 * evaluator for every event of an activity kind that tags me, whatever
 * subscription brought it in.
 *
 * - Only events inside the feed's window count (`feedWindow.ts`): an old
 *   reply met while scrolling a thread is not news.
 * - What happened before this session started is listed without a toast or
 *   a system notification; on a device's first run it is listed as read.
 * - Replies, mentions and zaps are loud (they count on the app icon);
 *   reactions and reposts are quiet and silent, folded per note.
 * - Posts and releases of people I subscribe to, and new replies in threads
 *   I follow, are quiet: listed, and shown as a system notification (paced
 *   per person or thread), but never counted on the icon. What is addressed
 *   to me is loud; what I follow is quiet.
 */

const HOLD_MAX = 50;
const HOLD_TTL_MS = 10 * 60 * 1000;
const HOLD_RETRY_MS = 60 * 1000;
const EARLY_MAX = 300;

/** Zap receipts waiting for my provider's key to be looked up; `at` is when
 *  each was first held, so one that never resolves is dropped in time. */
let held: Array<{ event: NostrEvent; at: number }> = [];
let holdTimer: ReturnType<typeof setTimeout> | null = null;

/** Events that tag the signed-in account, met (through other subscriptions)
 *  before its feed opened its window. The pipeline has marked them seen, so
 *  they would not come back: they are judged once the window opens. */
let early: Array<{ pubkey: string; event: NostrEvent }> = [];

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

type Kind = ActivityItem["kind"] | WatchedItem["kind"] | ThreadReplyItem["kind"] | "zap";

function allowed(kind: Kind, prefs: NotificationPreferences): boolean {
  if (!prefs.enabled) return false;
  switch (kind) {
    case "thread_reply":
      return prefs.threads;
    case "post":
    case "release":
      return prefs.subscriptions;
    case "reply":
      return prefs.replies;
    case "mention":
      return prefs.mentions;
    case "reaction":
      return prefs.reactions;
    case "repost":
      return prefs.reposts;
    case "zap":
      return prefs.zaps;
  }
}

/** An event's text for an entry; none for an encrypted space's, which must
 *  not reach the saved bell or a system banner. A content warning's reason
 *  stands in for the words it covers. */
function textOf(event: NostrEvent, max?: number): string {
  return namesEncryptedSpace(event.tags) ? "" : (coveredText(event, loadSettings().alwaysShowSensitive) ?? previewText(event.content, max));
}

/** The text of a note of mine this device holds, for "reacted to …". */
function myNotePreview(noteId: string | undefined): string {
  if (!noteId) return "";
  const note = store.getState().events.entities[noteId];
  return note ? textOf(note, 80) : "";
}

function withText(n: InAppNotification): InAppNotification {
  const text = describeNotification(n, displayNameOf(n.actorPubkey ?? ""));
  return { ...n, title: text.title, body: text.body };
}

/** Raise the entry. A live event moves the account's activity mark up to
 *  it (never past now: a post-dated event must not hide what comes after),
 *  but only once the catch-up is complete; until then the feed moves it. */
function raise(n: InAppNotification, event: NostrEvent, win: FeedWindow): void {
  store.dispatch(addNotification(withText(n)));
  if (win.caughtUp && event.created_at >= win.liveFrom) {
    store.dispatch(setActivitySeenAt(Math.min(event.created_at, nowSec())));
  }
}

function baseEntry(event: NostrEvent, win: FeedWindow): Pick<
  InAppNotification,
  "id" | "actorPubkey" | "createdAt" | "timestamp" | "silent" | "read" | "title" | "body"
> {
  const caughtUp = event.created_at < win.liveFrom;
  return {
    id: event.id,
    actorPubkey: event.pubkey,
    createdAt: event.created_at,
    timestamp: Date.now(),
    title: "",
    body: "",
    // Silent entries are born toast-shown: nothing to pop up, nothing to mark.
    ...(caughtUp ? { silent: true, toastShown: true } : null),
    ...(caughtUp && win.firstRun ? { read: true } : null),
  };
}

export function toNotification(event: NostrEvent, item: ActivityItem, win: FeedWindow): InAppNotification {
  const base = baseEntry(event, win);
  switch (item.kind) {
    case "reply":
      return {
        ...base,
        type: "reply",
        noteId: item.noteId,
        // Replies to the same note fold together while unread.
        groupKey: item.targetId ? `reply:${item.targetId}` : undefined,
        body: textOf(event),
      };
    case "mention":
      return { ...base, type: "mention", noteId: item.noteId, body: textOf(event) };
    case "reaction":
      return {
        ...base,
        type: "reaction",
        quiet: true,
        silent: true,
        toastShown: true,
        noteId: item.noteId,
        groupKey: `reaction:${item.targetId}`,
        detail: item.emoji,
        body: myNotePreview(item.targetId),
      };
    case "repost":
      return {
        ...base,
        type: "repost",
        quiet: true,
        silent: true,
        toastShown: true,
        noteId: item.noteId,
        groupKey: `repost:${item.targetId}`,
        body: myNotePreview(item.targetId),
      };
  }
}

export function watchedNotification(event: NostrEvent, item: WatchedItem, win: FeedWindow): InAppNotification {
  const base = baseEntry(event, win);
  if (item.kind === "post") {
    return {
      ...base,
      type: "post",
      quiet: true,
      noteId: item.noteId,
      // One entry per person while unread, however much they post.
      groupKey: `post:${event.pubkey}`,
      body: textOf(event),
    };
  }
  return {
    ...base,
    // Known by its address: an edit of the release is not a second one.
    id: `release:${item.address}`,
    type: "release",
    quiet: true,
    contextId: item.address,
    detail: item.release,
    // A project and its tracks are one entry while unread.
    groupKey: `release:${item.project ?? item.address}`,
    body: previewText(item.title ?? "", 80),
  };
}

export function threadNotification(event: NostrEvent, item: ThreadReplyItem, win: FeedWindow): InAppNotification {
  return {
    ...baseEntry(event, win),
    type: "thread_reply",
    quiet: true,
    noteId: item.noteId,
    // One entry per thread while unread.
    groupKey: `thread:${item.rootId}`,
    body: textOf(event),
  };
}

export function zapNotification(event: NostrEvent, zap: VerifiedZap, win: FeedWindow): InAppNotification {
  return {
    ...baseEntry(event, win),
    id: zap.receiptId,
    type: "zap",
    // The zapper is the signer of the request, never the receipt's author.
    actorPubkey: zap.zapper,
    noteId: zap.noteId,
    detail: zap.sats.toLocaleString("en-US"),
    body: previewText(zap.comment, 80),
  };
}

/** Entry point from the notification evaluator (startup code). */
export function evaluateActivityEvent(event: NostrEvent): void {
  const state = store.getState();
  const me = state.identity.pubkey;
  if (!me) return;
  const win = feedWindowFor(me);
  // Music or an article published into a space; a track of someone I
  // subscribe to is announced as their release instead, unless they keep it
  // off their catalogue (then only a space it was posted into lists it).
  const watchedAuthor = Object.prototype.hasOwnProperty.call(state.notifications.watched, event.pubkey);
  if (isSpacePostKind(event.kind) && !(watchedAuthor && RELEASE_KINDS.has(event.kind) && !offCatalogue(event))) {
    judgeSpacePost(event, me, win);
    return;
  }
  if (!win) {
    if (early.length < EARLY_MAX) early.push({ pubkey: me, event });
    return;
  }
  if (event.created_at < win.floor) return;

  if (event.kind === 9735) {
    if (!allowed("zap", state.notifications.preferences)) return;
    void judgeZap(event, me, Date.now());
    return;
  }

  // What is addressed to me comes first: a subscribed author's note that
  // mentions me is a mention, not a post.
  const item = classifyActivity(event, me, (id) => store.getState().events.entities[id]?.pubkey);
  if (item) {
    if (allowed(item.kind, state.notifications.preferences)) raise(toNotification(event, item, win), event, win);
    return;
  }

  const { watched, threadSubs, releasesSeen } = state.notifications;
  const watch = Object.prototype.hasOwnProperty.call(watched, event.pubkey) ? watched[event.pubkey] : undefined;
  const news = classifyWatched(event, me, watch?.since);

  // A release address met before is an edit, whatever its time says.
  const address = watch ? releaseAddress(event) : null;
  if (address) {
    const metBefore = Object.prototype.hasOwnProperty.call(releasesSeen, address);
    store.dispatch(markReleasesSeen([address]));
    if (metBefore) return;
  }

  if (news) {
    if (allowed(news.kind, state.notifications.preferences)) raise(watchedNotification(event, news, win), event, win);
    return;
  }

  const reply = classifyThreadReply(event, me, (root) => {
    const stamp = Object.prototype.hasOwnProperty.call(threadSubs, root) ? threadSubs[root] : undefined;
    return stamp !== undefined && stamp > 0 ? stamp : undefined;
  });
  if (reply && allowed(reply.kind, state.notifications.preferences)) {
    raise(threadNotification(event, reply, win), event, win);
  }
}

/**
 * A post published into a space set to "all". Every address met is
 * remembered (`spacePostsSeen`), and a later version of a remembered one is
 * an edit: a track carries only the time of its latest version. While the
 * space's prime runs (`spacePrime.ts`) the post waits, since the prime may
 * know it. Only posts first published during the session are listed; one met
 * before the feed's window opened is remembered only.
 */
function judgeSpacePost(event: NostrEvent, me: string, win: FeedWindow | null): void {
  const state = store.getState();
  const type = spacePostChannelType(event.kind);
  const address = spacePostAddress(event);
  if (!type || !address) return;
  const spaces = spacesOfPost(state, event).filter((id) => spaceWantsPosts(state, id, [type]));
  if (spaces.length === 0) return;
  const again = () => {
    if (store.getState().identity.pubkey === me) judgeSpacePost(event, me, feedWindowFor(me));
  };
  if (type === "music") {
    for (const id of spaces) ensureSpacePrimed(id);
    // A track that carries its first-publish time needs no prime to tell.
    if (readPublishedAt(event) === undefined && spaces.some((id) => afterSpacePrime(id, again))) return;
  }

  const memory = state.notifications.spacePostsSeen;
  const metBefore = spaces.some((id) => memory[id]?.posts[address] === true);
  for (const spaceId of spaces) store.dispatch(markSpacePostsSeen({ spaceId, addresses: [address] }));
  if (metBefore || !win || firstPublishedAt(event) < win.liveFrom || isNotNews(event)) return;
  for (const place of spacePostPlaces(store.getState(), event, me)) {
    raise(spacePostNotification(event, place, address, win), event, win);
  }
}

export function spacePostNotification(
  event: NostrEvent,
  place: SpacePostPlace,
  address: string | null,
  win: FeedWindow,
): InAppNotification {
  const title =
    coveredText(event, loadSettings().alwaysShowSensitive) ?? event.tags.find((t) => t[0] === "title")?.[1] ?? "";
  return {
    ...baseEntry(event, win),
    // Known by its address: a version met again is not a second post.
    id: `space-post:${place.spaceId}:${address ?? event.id}`,
    type: "space_post",
    quiet: true,
    contextId: place.channelId,
    // One entry per channel while unread.
    groupKey: `space:${place.channelId}`,
    detail: place.place,
    body: place.encrypted ? "" : previewText(title, 80),
  };
}

/** Judge what came in for `pubkey` before its window opened. */
export function replayEarly(pubkey: string): void {
  const waiting = early.filter((e) => e.pubkey === pubkey);
  early = [];
  for (const e of waiting) evaluateActivityEvent(e.event);
}

async function judgeZap(event: NostrEvent, me: string, firstSeen: number): Promise<void> {
  const verdict = await verifyZapToMe(event, me);
  // The account may have changed while the provider was asked.
  const win = feedWindowFor(me);
  if (!win || store.getState().identity.pubkey !== me) return;
  if (verdict === "unknown") {
    hold(event, firstSeen);
    return;
  }
  if (!verdict) return;
  // The receipt is my provider's; the person behind the zap is the zapper
  // (a key may be written in either case; the mute list holds lowercase), and
  // the comment is the zapper's words.
  const said = { id: event.id, pubkey: verdict.zapper.toLowerCase(), tags: event.tags, content: verdict.comment };
  if (mutedBy(said, selectMuteRules(store.getState()))) return;
  if (allowed("zap", store.getState().notifications.preferences)) {
    raise(zapNotification(event, verdict, win), event, win);
  }
}

function hold(event: NostrEvent, firstSeen: number): void {
  if (Date.now() - firstSeen >= HOLD_TTL_MS) return;
  if (held.some((h) => h.event.id === event.id)) return;
  held.push({ event, at: firstSeen });
  if (held.length > HOLD_MAX) held = held.slice(-HOLD_MAX);
  holdTimer ??= setTimeout(retryHeld, HOLD_RETRY_MS);
}

function retryHeld(): void {
  holdTimer = null;
  const cutoff = Date.now() - HOLD_TTL_MS;
  const waiting = held.filter((h) => h.at >= cutoff);
  held = [];
  const me = store.getState().identity.pubkey;
  if (!me) return;
  for (const h of waiting) void judgeZap(h.event, me, h.at);
}

/** Account switch / sign-out: drop what was held for the old account. */
export function resetActivity(): void {
  held = [];
  early = [];
  if (holdTimer) clearTimeout(holdTimer);
  holdTimer = null;
}
