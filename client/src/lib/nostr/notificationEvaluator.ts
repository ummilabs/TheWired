import { editedBy } from "@/features/chat/edits";
import type { NostrEvent } from "../../types/nostr";
import { EVENT_KINDS } from "../../types/nostr";
import { decode } from "nostr-tools/nip19";
import { store } from "../../store";
import {
  incrementUnread,
  incrementMention,
  addNotification,
  DEFAULT_SPACE_NOTIF_MODE,
  type NotificationType,
} from "../../store/slices/notificationSlice";
import { addKnownFollower } from "../../store/slices/identitySlice";
import { isConversationFlagged } from "../../store/slices/dmSlice";
import { profileCache } from "./profileCache";
import { isEncryptedSpaceId } from "../../features/spaces/e2ee/spaceIdFormat";
import type { SpaceChannel } from "../../types/space";
import { loadSettings } from "@/features/settings/appSettingsStore";
import { coveredText } from "@/lib/content/contentWarning";
import { mutedBy, selectMuteRules } from "@/lib/content/muted";

/** Kinds that are activity on my notes when they tag me: replies and
 *  mentions (1), reposts (6, 16), reactions (7), zap receipts (9735). */
const ACTIVITY_KINDS: ReadonlySet<number> = new Set([1, 6, 7, 16, 9735]);
/** Does a note point at the root of a thread I follow? (The activity chunk
 *  decides from its NIP-10 root; this only keeps other notes from loading it.) */
function repliesInFollowedThread(event: NostrEvent, subs: Record<string, number>): boolean {
  for (const t of event.tags) {
    if (t[0] === "e" && t[1] && Object.prototype.hasOwnProperty.call(subs, t[1]) && subs[t[1]] > 0) return true;
  }
  return false;
}

/** Notes and music releases: what a subscribed author's news comes in. */
const WATCHED_KINDS: ReadonlySet<number> = new Set([1, 31683, 33123]);
/** Music and articles a space can carry as its own (h-tagged) posts. */
const SPACE_POST_KINDS: ReadonlySet<number> = new Set([31683, 33123, 30023]);

type ActivityModule = typeof import("@/features/notifications/activity/activityNotifications");
let activityModule: Promise<ActivityModule> | null = null;

/** Hand an event to the activity chunk. Events keep their order: each waits
 *  on the same import, and `then` callbacks run in the order they were added. */
function forwardActivity(event: NostrEvent): void {
  activityModule ??= import("@/features/notifications/activity/activityNotifications");
  activityModule
    .then((m) => m.evaluateActivityEvent(event))
    .catch(() => {
      // A chunk that failed to load is retried on the next event.
      activityModule = null;
    });
}

/**
 * Evaluate an incoming event for notification side-effects.
 * Called from eventPipeline after indexEvent().
 */
export function evaluateNotification(event: NostrEvent): void {
  const state = store.getState();
  const myPubkey = state.identity.pubkey;
  if (!myPubkey) return;

  // Skip own events
  if (event.pubkey === myPubkey) return;

  const prefs = state.notifications.preferences;

  // Global kill switch. Do Not Disturb is not checked here: it silences the
  // toast and the system notification (osNotifyMiddleware), while the bell
  // and the unread counts still take everything in.
  if (!prefs.enabled) return;

  if (mutedBy(event, selectMuteRules(state))) return;

  // Replies, note mentions, reactions, reposts and zaps that name me: decided
  // in a chunk loaded on first use, which also owns the subscription that
  // asks relays for them (features/notifications/activity).
  if (ACTIVITY_KINDS.has(event.kind) && event.tags.some((t) => t[0] === "p" && t[1] === myPubkey)) {
    forwardActivity(event);
  } else if (WATCHED_KINDS.has(event.kind) && Object.prototype.hasOwnProperty.call(state.notifications.watched, event.pubkey)) {
    // A post or release of someone I subscribe to.
    forwardActivity(event);
  } else if (event.kind === EVENT_KINDS.SHORT_TEXT && repliesInFollowedThread(event, state.notifications.threadSubs)) {
    // A reply in a thread I follow.
    forwardActivity(event);
  } else if (
    SPACE_POST_KINDS.has(event.kind) &&
    event.tags.some((t) => t[0] === "h" && state.spaces.list.some((sp) => sp.id === t[1]))
  ) {
    // Music or an article published into a space I joined (judged there:
    // history and edits are remembered, never listed).
    forwardActivity(event);
  }

  switch (event.kind) {
    case EVENT_KINDS.CHAT_MESSAGE:
    case EVENT_KINDS.POLL: // chat-scoped polls badge like chat messages (h/p tags only)
      evaluateChatMessage(event, myPubkey, prefs.chatMessages, prefs.mentions);
      break;
    case EVENT_KINDS.FOLLOW_LIST:
      evaluateFollowList(event, myPubkey, prefs.newFollowers);
      break;
  }
}

/**
 * Evaluate a DM for notification (called separately from handleGiftWrap).
 * `conversationId` is the peer of a 1:1 chat or the id of a room: the entry
 * opens that conversation, and reading it there clears the entry. `rumorId`
 * is the message's own id: several can arrive in one millisecond.
 */
export function evaluateDMNotification(
  senderPubkey: string,
  content: string,
  conversationId: string = senderPubkey,
  createdAt?: number,
  rumorId?: string,
  expiresAt?: number,
): void {
  const state = store.getState();
  const myPubkey = state.identity.pubkey;
  if (!myPubkey || senderPubkey === myPubkey) return;

  // On screen already. A conversation left open behind another app, or in a
  // window closed to the background, is not.
  if (state.dm.activeConversation === conversationId && windowInFront()) return;
  // A muted conversation still counts its unread messages, and says nothing.
  if (isConversationFlagged(state.dm.flags, "muted", conversationId)) return;

  const prefs = state.notifications.preferences;
  if (!prefs.enabled || !prefs.dms) return;

  if (messageMuted(state, senderPubkey, content)) return;

  const preview = content.length > 80 ? content.slice(0, 80) + "..." : content;

  store.dispatch(
    addNotification({
      id: `dm-${rumorId ?? senderPubkey + Date.now()}`,
      type: "dm",
      title: "New direct message",
      body: preview,
      actorPubkey: senderPubkey,
      contextId: conversationId,
      timestamp: Date.now(),
      createdAt,
      expiresAt,
    }),
  );
}

/**
 * Evaluate an incoming friend request for notification. The entry's id is the
 * request's (its rumor id): a replay of it is known, the next request is not.
 */
export function evaluateFriendRequestNotification(
  senderPubkey: string,
  message: string,
  createdAt: number,
  rumorId: string,
): void {
  const state = store.getState();
  const myPubkey = state.identity.pubkey;
  if (!myPubkey || senderPubkey === myPubkey) return;

  const prefs = state.notifications.preferences;
  if (!prefs.enabled) return;

  if (messageMuted(state, senderPubkey, message)) return;

  store.dispatch(
    addNotification({
      id: `friend-req-${rumorId}`,
      type: "friend_request",
      title: "Friend request",
      body: message.length > 80 ? message.slice(0, 80) + "..." : message,
      actorPubkey: senderPubkey,
      timestamp: Date.now(),
      createdAt,
      // Asking again while the first is unread does not add a second entry.
      groupKey: `friend-req:${senderPubkey}`,
      actionType: "accept_friend",
      actionTarget: senderPubkey,
    }),
  );
}

/**
 * Evaluate the answer to a friend request of mine for notification. The words
 * are built when it is shown (`notificationText.ts`).
 */
export function evaluateFriendAcceptNotification(
  senderPubkey: string,
  createdAt: number,
  rumorId: string,
): void {
  const state = store.getState();
  const myPubkey = state.identity.pubkey;
  if (!myPubkey || senderPubkey === myPubkey) return;

  const prefs = state.notifications.preferences;
  if (!prefs.enabled || messageMuted(state, senderPubkey)) return;

  store.dispatch(
    addNotification({
      id: `friend-accept-${rumorId}`,
      type: "friend_request",
      title: "Friend request accepted",
      body: "",
      actorPubkey: senderPubkey,
      timestamp: Date.now(),
      createdAt,
      groupKey: `friend-accept:${senderPubkey}`,
      // A device that reads the history for the first time meets every answer
      // there ever was: the old ones are listed, not announced.
      ...(entryAge(createdAt) === "history" ? { read: true, silent: true, toastShown: true } : null),
    }),
  );
}

/**
 * Evaluate a music collaboration event for notification.
 * Called when a track/album where we are tagged (collaborator/featured) is received.
 * Works for both private (encrypted) and public collaborations.
 */
export function evaluateCollaboratorNotification(
  event: NostrEvent,
  contentTitle: string,
  addressableId: string,
): void {
  const state = store.getState();
  const myPubkey = state.identity.pubkey;
  if (!myPubkey || event.pubkey === myPubkey) return;

  const prefs = state.notifications.preferences;
  if (!prefs.enabled) return;

  if (messageMuted(state, event.pubkey, contentTitle)) return;

  // Include event version (created_at) so re-publishes with updated collaborator
  // lists generate new notifications. Same-version re-deliveries are deduped.
  const notifId = `collab-${addressableId}-v${event.created_at}`;

  const senderName = getDisplayName(event.pubkey);
  const isAlbum = addressableId.startsWith("33123:");
  const kind = isAlbum ? "project" : "track";

  store.dispatch(
    addNotification({
      id: notifId,
      type: "invite",
      title: "New collaboration",
      body: `${senderName} added you to "${contentTitle}" ${kind}`,
      actorPubkey: event.pubkey,
      contextId: addressableId,
      timestamp: Date.now(),
    }),
  );
}

// ── Private helpers ─────────────────────────────────────────────

function evaluateChatMessage(
  event: NostrEvent,
  myPubkey: string,
  chatEnabled: boolean,
  mentionsEnabled: boolean,
): void {
  const hTag = event.tags.find((t) => t[0] === "h")?.[1];
  if (!hTag) return;
  // A changed message is no new one (the push server holds to the same).
  if (editedBy(event)) return;

  const state = store.getState();
  const activeChannelId = state.spaces.activeChannelId;
  const activeSpaceId = state.spaces.activeSpaceId;

  // Resolve the spaceId from h-tag. The h-tag is the space group id.
  // Find which space matches this h-tag.
  const space = state.spaces.list.find((s) => s.id === hTag);
  if (!space) return;

  const spaceId = space.id;

  if (spaceMuted(state, spaceId)) return;

  // The channel the message was sent in (its `channel` tag), else the
  // space's default chat channel.
  const spaceChannels = state.spaces.channels[spaceId];
  const channelTag = event.tags.find((t) => t[0] === "channel")?.[1];
  const chatChannel =
    spaceChannels?.find((c) => c.type === "chat" && c.isDefault) ?? spaceChannels?.find((c) => c.type === "chat");
  const channel = channelTag ? spaceChannels?.find((c) => c.id === channelTag) : chatChannel;
  // The tag is the sender's word, and every member is sent every channel's
  // messages. A count is cleared by opening its channel, so nothing is counted
  // under one the space does not have (deleted since, or made up) or one hidden
  // from this person: it would stay on the space for good.
  if (spaceChannels && spaceChannels.length > 0 && (!channel || !canSeeChannel(state, spaceId, channel.id))) return;
  // Before the space's channels are known the tag is all there is; the channel
  // list drops what it cannot show once it loads (`settleSpaceUnread`).
  const channelId = `${spaceId}:${channel?.id ?? channelTag ?? "chat"}`;

  const effectiveMode = channelNotifMode(state, spaceId, channelId);
  if (effectiveMode === "muted") return;
  const spaceSettings = state.notifications.spaceNotifSettings[spaceId];

  // Check if user is currently viewing this channel
  const isViewing =
    activeSpaceId === spaceId && activeChannelId === channelId;

  // Check for @mention (p-tag referencing our pubkey)
  const isMentioned = event.tags.some(
    (t) => t[0] === "p" && t[1] === myPubkey,
  );

  // Check suppress settings
  const suppressEveryone = spaceSettings?.suppressEveryone ?? false;
  // Detect @everyone-style mentions (no specific p-tag target, or content-based)
  const isEveryonePing = !isMentioned && event.content.includes("@everyone");

  if (suppressEveryone && isEveryonePing) return;

  // Skip events older than (or equal to) last-read timestamp.
  // Prevents double-counting on app reboot when relays replay recent messages.
  const lastRead = state.notifications.lastReadTimestamps[channelId] ?? 0;
  if (event.created_at <= lastRead) return;

  if (effectiveMode === "nothing") {
    // "Nothing" mode: unread dot only, mentions included — no mention badge,
    // no toast. The settings screen promises exactly this, and the server
    // sends no mention push in this mode either.
    if (!isViewing) {
      store.dispatch(incrementUnread({ spaceId, channelId }));
    }
  } else if (isMentioned && mentionsEnabled) {
    store.dispatch(incrementMention({ spaceId, channelId }));

    if (!isViewing) {
      store.dispatch(incrementUnread({ spaceId, channelId }));
    }

    // A mention far in the past (a page of history) is listed without a pop-up.
    dispatchToast("mention", "You were mentioned", event, channelId, isEncryptedSpaceId(spaceId), entryAge(event.created_at) === "history");
  } else if (effectiveMode === "mentions") {
    // "Mentions only" mode: track unread silently (no toast for regular messages)
    if (!isViewing) {
      store.dispatch(incrementUnread({ spaceId, channelId }));
    }
  } else if (chatEnabled && !(isViewing && windowInFront())) {
    // "All" mode: the unread count, and one quiet bell entry per channel
    // that takes in every message (a system banner, paced; no pop-up in the
    // app, where the unread dot shows it). The channel left open counts as
    // not viewed while the window is hidden or another app is in front.
    if (!isViewing) store.dispatch(incrementUnread({ spaceId, channelId }));
    const age = entryAge(event.created_at);
    const label = age === "history" ? null : visibleChatChannelLabel(state, spaceId, channelTag, chatChannel);
    if (label) {
      raiseChannelMessage(event, channelId, `${label} · ${space.name}`, isEncryptedSpaceId(spaceId), age === "earlier");
    }
  }
}

type RootState = ReturnType<typeof store.getState>;

/** The mute check for what reaches this file as a sender and their words. */
function messageMuted(state: RootState, pubkey: string, content = ""): boolean {
  return mutedBy({ id: "", pubkey, tags: [], content }, selectMuteRules(state)) !== null;
}

/** When the app started (unix seconds), and how far back a message still
 *  gets a bell entry of its own. */
const SESSION_START_SEC = Math.floor(Date.now() / 1000);
const ENTRY_LOOKBACK_SEC = 2 * 24 * 60 * 60;

/**
 * How old a chat message is, for its bell entry (its unread count does not
 * depend on this): "live" was sent while the app ran; "earlier" was missed
 * while it did not, and is listed without a pop-up or a system banner;
 * "history" is older than that, the kind a page of scrollback brings for a
 * channel never opened on this device.
 */
function entryAge(createdAt: number): "live" | "earlier" | "history" {
  if (createdAt >= SESSION_START_SEC) return "live";
  return createdAt >= SESSION_START_SEC - ENTRY_LOOKBACK_SEC ? "earlier" : "history";
}

/** Is the space muted right now (a timed mute that ran out is not)? */
export function spaceMuted(state: RootState, spaceId: string): boolean {
  const mute = state.notifications.spaceMutes[spaceId];
  return !!mute?.muted && (!mute.muteUntil || mute.muteUntil > Date.now());
}

/** A channel's notification mode: its own override, else its space's, else
 *  the default. `channelId` is `${spaceId}:${channel}`. */
export function channelNotifMode(state: RootState, spaceId: string, channelId: string): string {
  const own = state.notifications.channelNotifSettings[channelId];
  if (own && own !== "default") return own;
  return state.notifications.spaceNotifSettings[spaceId]?.mode ?? DEFAULT_SPACE_NOTIF_MODE;
}

/** Can the person see this channel (a `VIEW_CHANNEL` deny hides it, as the
 *  channel list applies it)? */
export function canSeeChannel(state: RootState, spaceId: string, channelId: string): boolean {
  const perms = state.spaceConfig.myPermissions[spaceId] ?? [];
  if (perms.includes("MANAGE_SPACE") || perms.includes("MANAGE_ROLES")) return true;
  return !state.spaceConfig.myChannelOverrides[spaceId]?.[channelId]?.deny.includes("VIEW_CHANNEL");
}

/** "#general · Space" for a channel. */
export function channelPlace(channel: SpaceChannel, spaceName: string): string {
  return `${channel.label.startsWith("#") ? channel.label : `#${channel.label}`} · ${spaceName}`;
}

/** Is the app's window on screen and in front? */
export function windowInFront(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState === "visible" && document.hasFocus();
}

/**
 * The label ("#general") of the chat channel a message names, when it is one
 * the person can see; null for an unknown, deleted or non-chat id (the tag is
 * the sender's word) and for a channel hidden from them (`VIEW_CHANNEL` deny,
 * as the channel list applies it).
 */
function visibleChatChannelLabel(
  state: RootState,
  spaceId: string,
  channelTag: string | undefined,
  defaultChat: SpaceChannel | undefined,
): string | null {
  const channels = state.spaces.channels[spaceId];
  if (!channels || channels.length === 0) return channelTag ? null : "#chat";
  const channel = channelTag ? channels.find((c) => c.id === channelTag && c.type === "chat") : defaultChat;
  if (!channel || !canSeeChannel(state, spaceId, channel.id)) return null;
  return channel.label.startsWith("#") ? channel.label : `#${channel.label}`;
}

/** The words of a message, or its content warning in their place. */
function visibleText(event: NostrEvent): string {
  return coveredText(event, loadSettings().alwaysShowSensitive) ?? resolveNostrMentions(event.content);
}

/** A message in a channel set to "all", as a quiet entry grouped per channel. */
function raiseChannelMessage(
  event: NostrEvent,
  channelId: string,
  label: string,
  encrypted: boolean,
  silent: boolean,
): void {
  const resolved = encrypted ? "" : visibleText(event);
  const preview = resolved.length > 80 ? resolved.slice(0, 80) + "..." : resolved;
  store.dispatch(
    addNotification({
      id: `chat-${event.id}`,
      type: "chat",
      title: `${getDisplayName(event.pubkey)} in ${label}`,
      body: preview,
      actorPubkey: event.pubkey,
      contextId: channelId,
      timestamp: Date.now(),
      createdAt: event.created_at,
      quiet: true,
      toastShown: true,
      ...(silent ? { silent: true } : null),
      groupKey: `chat:${channelId}`,
      detail: label,
    }),
  );
}

function evaluateFollowList(
  event: NostrEvent,
  myPubkey: string,
  followEnabled: boolean,
): void {
  if (!followEnabled) return;

  // Check if our pubkey is in the follow list's p-tags
  const isFollowed = event.tags.some(
    (t) => t[0] === "p" && t[1] === myPubkey,
  );
  if (!isFollowed) return;

  const state = store.getState();

  // Dedup: if we already know this follower, skip the notification
  if (state.identity.knownFollowers.includes(event.pubkey)) return;

  // New follower — track them
  store.dispatch(addKnownFollower(event.pubkey));

  // Determine if we should show a "follow back" action
  const alreadyFollow = state.identity.followList.includes(event.pubkey);

  const followerName = getDisplayName(event.pubkey);

  store.dispatch(
    addNotification({
      id: `follow-${event.pubkey}-${event.created_at}`,
      type: "follow",
      title: "New follower",
      body: `${followerName} followed you`,
      actorPubkey: event.pubkey,
      timestamp: Date.now(),
      actionType: alreadyFollow ? undefined : "follow_back",
      actionTarget: alreadyFollow ? undefined : event.pubkey,
    }),
  );
}

/** Resolve nostr:npub1... references in text to display names */
function resolveNostrMentions(text: string): string {
  return text.replace(/nostr:(npub1[a-z0-9]+)/g, (_match, bech32: string) => {
    try {
      const { type, data } = decode(bech32);
      if (type === "npub") {
        const profile = profileCache.getCached(data as string);
        const name = profile?.display_name || profile?.name;
        if (name) return `@${name}`;
      }
    } catch {
      // invalid bech32 — leave as-is
    }
    return `@${bech32.slice(0, 8)}...`;
  });
}

/** Get a human-readable display name for a pubkey */
function getDisplayName(pubkey: string): string {
  const profile = profileCache.getCached(pubkey);
  return profile?.display_name || profile?.name || pubkey.slice(0, 8) + "...";
}

function dispatchToast(
  type: NotificationType,
  title: string,
  event: NostrEvent,
  contextId?: string,
  /** An encrypted space's text stays out of the saved bell and system banners. */
  hideText = false,
  /** Listed only: no pop-up and no system banner. */
  silent = false,
): void {
  const resolved = hideText ? "" : visibleText(event);
  const preview =
    resolved.length > 80
      ? resolved.slice(0, 80) + "..."
      : resolved;

  const senderName = getDisplayName(event.pubkey);

  store.dispatch(
    addNotification({
      id: `${type}-${event.id}`,
      type,
      title: `${senderName}: ${title.toLowerCase()}`,
      body: preview,
      actorPubkey: event.pubkey,
      contextId,
      timestamp: Date.now(),
      ...(silent ? { silent: true, toastShown: true } : null),
    }),
  );
}
