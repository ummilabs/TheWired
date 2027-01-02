import { subscriptionManager } from "./subscriptionManager";
import { relayManager } from "./relayManager";
import { fileAgain, forgetFeeds, openFeed, type FeedQuestion } from "./feedPager";
import { buildChannelFilter, authorRequests, buildSpaceFeedFilter, splitChatFilters } from "./filterBuilder";
import { getChannelRoute } from "./channelRoutes";
import { getSpaceChannelRoute } from "../../features/spaces/spaceChannelRoutes";
import { EVENT_KINDS } from "../../types/nostr";
import type { NostrEvent, NostrFilter } from "../../types/nostr";
import type { Space, SpaceChannelRoute } from "../../types/space";
import { isNip29Native } from "../../features/spaces/spaceType";
import { seedNativeSpaceConfig, onNativeAdminsChanged, setNativeLayoutLoaded } from "../../features/spaces/nip29SpaceSync";
import { wiredLayoutDTag, obeliskLayoutDTags, authorizedLayoutAuthors } from "../../features/spaces/channelLayout";
import { wiredRelaysDTag, resolveRelaySet } from "../../features/spaces/relaySet";
import { store } from "../../store";
import { setChannelSubscription, removeChannelSubscription } from "../../store/slices/spacesSlice";

// ── Background chat subscriptions ────────────────────────────────
// Always-on lightweight subs so notifications fire even when the user is
// viewing a different space (mirrors the global DM gift-wrap subscription).
//
// Collapsed by HOST RELAY: one sub per distinct hostRelay carries every joined
// space's id in a single multi-value `#h` filter (NIP-01 OR semantics) instead
// of one sub per space — 27 spaces on one relay → 1 sub, not 27. Grouping by
// hostRelay stays correct under federation (spaces on different relays each get
// their own combined sub). Notifications are unaffected: each event is matched
// to its space by its own `#h` tag, not by which sub delivered it.

/** hostRelay → background chat subscription ID */
const hostRelaySubs = new Map<string, string>();
/** hostRelay → set of joined space ids fed by that host's sub */
const spacesByHost = new Map<string, Set<string>>();
/** spaceId → hostRelay (reverse lookup so closeBgChatSub resolves the host
 *  before the space is removed from Redux) */
const spaceHost = new Map<string, string>();

// ── Space-only music backfill ────────────────────────────────────
// Music home shows the newest space-only releases from every joined space.
// They are h-tagged, and the host relay only serves them to members, so this
// is the same question the bg chat sub already asks (`#h` = joined ids), for
// two more kinds.
//
// One REQ per host relay, closed at EOSE: never a standing subscription. Each
// space gets its own filter with a small limit so one busy space can't crowd
// the others out of a shared limit. Fetched once per space per session.

const SPACE_MUSIC_KINDS = [EVENT_KINDS.MUSIC_TRACK, EVENT_KINDS.MUSIC_ALBUM];
/** Newest releases fetched per space. */
const SPACE_MUSIC_PER_SPACE = 12;
/** Filters per REQ, under the relay's cap of 16. */
const SPACE_MUSIC_FILTERS_PER_REQ = 8;
/** A REQ that reaches a relay before NIP-42 AUTH finishes gets no h-tagged
 *  events. A space that comes back empty is asked once more after this long. */
const SPACE_MUSIC_RETRY_MS = 6_000;

/** Space ids whose music was fetched this session. */
const spaceMusicFetched = new Set<string>();
/** Space ids already given their one retry. */
const spaceMusicRetried = new Set<string>();
let spaceMusicRetryTimers: ReturnType<typeof setTimeout>[] = [];

/** True when the store holds a space-only release for `spaceId`. */
function hasSpaceMusic(spaceId: string): boolean {
  const music = store.getState().music;
  const inSpace = (m: { visibility: string; spaceIds?: string[] }) =>
    m.visibility === "space" && !!m.spaceIds?.includes(spaceId);
  return Object.values(music.albums).some(inSpace) || Object.values(music.tracks).some(inSpace);
}

async function fetchSpaceMusic(host: string, ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += SPACE_MUSIC_FILTERS_PER_REQ) {
    const chunk = ids.slice(i, i + SPACE_MUSIC_FILTERS_PER_REQ);
    await subscriptionManager.subscribeOnce({
      filters: chunk.map((id) => ({
        kinds: SPACE_MUSIC_KINDS,
        "#h": [id],
        limit: SPACE_MUSIC_PER_SPACE,
      })),
      relayUrls: [host],
    });
  }
}

/** Fetch the newest space-only music for the spaces on `host` not yet fetched
 *  this session. */
function backfillSpaceMusic(host: string): void {
  const ids = [...(spacesByHost.get(host) ?? [])].filter((id) => id && !spaceMusicFetched.has(id));
  if (ids.length === 0) return;
  for (const id of ids) spaceMusicFetched.add(id);

  void fetchSpaceMusic(host, ids).then(() => {
    const timer = setTimeout(() => {
      spaceMusicRetryTimers = spaceMusicRetryTimers.filter((t) => t !== timer);
      // Still joined, still empty, not retried yet.
      const empty = ids.filter(
        (id) => spaceHost.get(id) === host && !spaceMusicRetried.has(id) && !hasSpaceMusic(id),
      );
      if (empty.length === 0) return;
      for (const id of empty) spaceMusicRetried.add(id);
      void fetchSpaceMusic(host, empty);
    }, SPACE_MUSIC_RETRY_MS);
    spaceMusicRetryTimers.push(timer);
  });
}

/** The host and the mirrors of a joined space are relays of the person's own,
 *  not fan-out targets: never dropped, and signed in to. Known from the login
 *  on, so that a post that names one first makes no difference. */
export function pinSpaceRelays(space: Space): void {
  for (const url of resolveRelaySet(space)) relayManager.pinRelay(url);
}

/** Recent-only window for the always-on sub (full history loads on entering). */
function defaultSince(): number {
  return Math.floor(Date.now() / 1000) - 60;
}

/** (Re)open the single bg chat sub for a host with its current space-id set.
 *  Closes any existing sub for that host first — NIP-01 has no "edit REQ". */
function openHostSub(host: string, since: number = defaultSince()): void {
  const existing = hostRelaySubs.get(host);
  if (existing) {
    subscriptionManager.close(existing);
    hostRelaySubs.delete(host);
  }
  const ids = [...(spacesByHost.get(host) ?? [])].filter(Boolean);
  if (ids.length === 0) return;

  // A space host is the user's relay by choice (they joined a space on it):
  // keep retrying it however long it is down, never drop it as a dead
  // fan-out target.
  relayManager.pinRelay(host);

  const subId = subscriptionManager.subscribe({
    priority: "alert",
    filters: [
      {
        // kind:7 so chat reactions (h-tagged) reach members who don't have the
        // channel open; kind:5 covers message deletes and un-reacts alike.
        kinds: [EVENT_KINDS.REACTION, EVENT_KINDS.CHAT_MESSAGE, EVENT_KINDS.POLL, EVENT_KINDS.DELETION, EVENT_KINDS.MOD_DELETE_EVENT],
        "#h": ids,
        since,
      },
      {
        // Backend space-config-changed nudges: d-tagged (the
        // ingest identity is a member of nothing, and the relay gates h-tags
        // on membership), so they ride a second filter on the same sub.
        kinds: [EVENT_KINDS.SPACE_CONFIG_CHANGED],
        "#d": ids,
        since,
      },
      {
        // Space-only music and articles (h-tagged: published into the space,
        // not a member's public post) published while the app is open, so
        // Music home's "From your spaces" row stays current without a
        // subscription of its own, and a space set to "all" can list them.
        // Music history comes from the one-shot backfill (backfillSpaceMusic).
        kinds: [...SPACE_MUSIC_KINDS, EVENT_KINDS.LONG_FORM],
        "#h": ids,
        since,
      },
    ],
    relayUrls: [host],
  });
  hostRelaySubs.set(host, subId);
}

/**
 * Open background chat subscriptions for all joined spaces — one per host relay.
 * Called once at login after spaces are loaded from IndexedDB.
 */
export function startBackgroundChatSubs(spaces: Space[]): void {
  // Build the per-host id sets first, then open one sub per host (avoids N
  // close+reopen cycles when many spaces share a host).
  for (const space of spaces) {
    if (!space.hostRelay) continue;
    const set = spacesByHost.get(space.hostRelay) ?? new Set<string>();
    set.add(space.id);
    spacesByHost.set(space.hostRelay, set);
    spaceHost.set(space.id, space.hostRelay);
  }
  for (const host of spacesByHost.keys()) {
    openHostSub(host);
    backfillSpaceMusic(host);
  }
}

/** Add a space to its host's background chat sub (idempotent). */
export function openBgChatSub(space: Space): void {
  if (!space.hostRelay) return;
  const set = spacesByHost.get(space.hostRelay) ?? new Set<string>();
  if (set.has(space.id)) return;
  set.add(space.id);
  spacesByHost.set(space.hostRelay, set);
  spaceHost.set(space.id, space.hostRelay);
  openHostSub(space.hostRelay);
  backfillSpaceMusic(space.hostRelay);
}

/** Remove a space from its host's background chat sub (leave/kick/delete).
 *  Closes the host sub entirely once its last space leaves. */
export function closeBgChatSub(spaceId: string): void {
  const host = spaceHost.get(spaceId);
  if (!host) return;
  spaceHost.delete(spaceId);
  // Rejoining later should fetch again.
  spaceMusicFetched.delete(spaceId);
  spaceMusicRetried.delete(spaceId);

  const set = spacesByHost.get(host);
  if (!set) return;
  set.delete(spaceId);

  if (set.size === 0) {
    const subId = hostRelaySubs.get(host);
    if (subId) subscriptionManager.close(subId);
    hostRelaySubs.delete(host);
    spacesByHost.delete(host);
  } else {
    openHostSub(host);
  }
}

/** Close all background chat subs (logout). */
export function stopAllBgChatSubs(): void {
  for (const subId of hostRelaySubs.values()) {
    subscriptionManager.close(subId);
  }
  hostRelaySubs.clear();
  spacesByHost.clear();
  spaceHost.clear();
  spaceMusicFetched.clear();
  spaceMusicRetried.clear();
  for (const timer of spaceMusicRetryTimers) clearTimeout(timer);
  spaceMusicRetryTimers = [];

  // Also tear down per-space metadata/layout subs and the client-space marker
  // map. Their underlying subs are closed by subscriptionManager.closeAll() at
  // teardown, but if the MAPS aren't cleared, enterSpace()/enterClientSpace()
  // early-return after an account switch (`if (spaceMetaSubs.has(id)) return;`)
  // and silently never re-subscribe metadata/layout for the new account.
  for (const subId of spaceMetaSubs.values()) subscriptionManager.close(subId);
  for (const subId of spaceLayoutSubs.values()) subscriptionManager.close(subId);
  spaceMetaSubs.clear();
  spaceLayoutSubs.clear();
  clientSpaceMetaSubs.clear();
  forgetFeeds();
  forgetRankedFeeds();
}

// On reconnect, RelayConnection.resubscribe() re-sends the bg sub's original
// (now-stale) `since`, replaying the whole backlog since login. Rebuild that
// host's sub with a fresh `since` instead. Deferred to a microtask so it runs
// AFTER resubscribe(); we then CLOSE the stale sub and re-open from the last
// event we actually saw (minus a small buffer).
relayManager.onReconnect((relayUrl) => {
  if (!hostRelaySubs.has(relayUrl)) return;
  queueMicrotask(() => rebuildHostSub(relayUrl));
});

function rebuildHostSub(host: string): void {
  const oldSubId = hostRelaySubs.get(host);
  if (!oldSubId) return;
  const since = subscriptionManager.getReconnectSince(oldSubId) ?? defaultSince();
  openHostSub(host, since);
}

/** Active subscriptions per space for metadata */
const spaceMetaSubs = new Map<string, string>();
/** Active kind:30078 channel-layout subscriptions per native space (M4). */
const spaceLayoutSubs = new Map<string, string>();

/** Where each native space's layout sub reads from (to re-open it when admins change). */
const spaceLayoutRelays = new Map<string, string>();

/**
 * kind:30078 filters for a native space: our layout (h-scoped and pinned to the
 * current layout authors, so strangers can't crowd it out of a `limit`),
 * Obelisk's, and the mirror relay set (M9) — each its own filter so one can't
 * starve another. `parseLayoutEvent` / `parseRelaySetEvent` still check authors.
 */
function layoutFilters(groupId: string, relayUrl: string): NostrFilter[] {
  const space = store.getState().spaces.list.find((s) => s.id === groupId);
  const authors = space ? authorizedLayoutAuthors(space) : [];
  const ours: NostrFilter = {
    kinds: [EVENT_KINDS.APP_SPECIFIC_DATA],
    "#d": [wiredLayoutDTag(groupId)],
    "#h": [groupId],
    limit: 20,
  };
  const obelisk: NostrFilter = {
    kinds: [EVENT_KINDS.APP_SPECIFIC_DATA],
    "#d": obeliskLayoutDTags({ hostRelay: relayUrl }),
    limit: 10,
  };
  if (authors.length > 0) {
    ours.authors = authors;
    obelisk.authors = authors;
  }
  const relaySet: NostrFilter = {
    kinds: [EVENT_KINDS.APP_SPECIFIC_DATA],
    "#d": [wiredRelaysDTag(groupId)],
    limit: 6,
  };
  return [ours, obelisk, relaySet];
}

/** Grace after EOSE for the pipeline's async signature checks to land the
 *  delivered layouts before edits are allowed. */
const LAYOUT_SETTLE_MS = 500;

function openLayoutSub(groupId: string, relayUrl: string): void {
  const prev = spaceLayoutSubs.get(groupId);
  if (prev) subscriptionManager.close(prev);
  setNativeLayoutLoaded(groupId, false);
  const subId: string = subscriptionManager.subscribe({
    filters: layoutFilters(groupId, relayUrl),
    relayUrls: [relayUrl],
    onEOSE: ({ reason }) => {
      // A timeout still lets edits through (live events keep arriving and the
      // newest layout wins); with no relay there's nothing to publish to.
      if (reason === "no-relays") return;
      setTimeout(() => {
        if (spaceLayoutSubs.get(groupId) === subId) setNativeLayoutLoaded(groupId, true);
      }, LAYOUT_SETTLE_MS);
    },
  });
  spaceLayoutSubs.set(groupId, subId);
  spaceLayoutRelays.set(groupId, relayUrl);
}

// Layout authors are the group's admins: re-filter when 39001 changes them.
onNativeAdminsChanged((space) => {
  const relayUrl = spaceLayoutRelays.get(space.id);
  if (relayUrl && spaceLayoutSubs.has(space.id)) openLayoutSub(space.id, relayUrl);
});

/** Enter a space: fetch group metadata (kind:39000/39001/39002) + channel layout
 *  (kind:30078, ours + Obelisk's) + its mirror relay set.
 *  SECURITY: when the relay's signing pubkey is known, pin it as the filter
 *  `authors` so forged group state (any pubkey reusing the group's d-tag) is
 *  never delivered. `applyNativeGroupEvent` enforces the same check again. The
 *  layout filters pin the currently known layout authors and are re-opened
 *  when the admin list changes; `parseLayoutEvent` checks authorization too. */
export function enterSpace(groupId: string, relayUrl: string, relayPubkey?: string): void {
  if (spaceMetaSubs.has(groupId)) return;

  const filter: NostrFilter = {
    kinds: [
      EVENT_KINDS.GROUP_METADATA,
      EVENT_KINDS.GROUP_ADMINS,
      EVENT_KINDS.GROUP_MEMBERS,
    ],
    "#d": [groupId],
    limit: 3,
  };
  if (relayPubkey) filter.authors = [relayPubkey];

  relayManager.pinRelay(relayUrl); // the space's host: never dropped (see openHostSub)
  const subId = subscriptionManager.subscribe({
    filters: [filter],
    relayUrls: [relayUrl],
  });
  spaceMetaSubs.set(groupId, subId);

  // One kind:30078 sub covers both overlays (routed by d-tag in the pipeline):
  // the channel layout and the mirror relay set (M9).
  openLayoutSub(groupId, relayUrl);
}

/** Close every channel subscription whose Redux key starts with `prefix` and
 *  drop it from `spaces.subscriptions`. Channel subs are keyed `spaceId:...`;
 *  the always-on background chat sub is NOT in this map (it lives in
 *  `hostRelaySubs`), so this never affects notifications. Used by the switch and
 *  leave entry points so the prior channel's REQ is always closed — even when the caller has
 *  already overwritten `activeChannelId` with the new channel before switching
 *  (the #38 leak: the old key was then unrecoverable from Redux). Also self-heals
 *  any prior-channel subs that leaked earlier in the session. */
function closeSpaceChannelSubs(prefix: string): void {
  const subs = store.getState().spaces.subscriptions;
  for (const [channelId, subId] of Object.entries(subs)) {
    if (channelId.startsWith(prefix)) {
      subscriptionManager.close(subId);
      store.dispatch(removeChannelSubscription(channelId));
    }
  }
}

/** Keep the subscription(s) behind the channel or feed on screen under
 *  `<key>#<n>`, so that closeSpaceChannelSubs finds them all. */
function trackChannelSubs(key: string, subIds: string[]): void {
  subIds.forEach((subId, i) => {
    store.dispatch(setChannelSubscription({ channelId: i === 0 ? key : `${key}#${i}`, subId }));
  });
}

function openChatSub(key: string, question: FeedQuestion): void {
  trackChannelSubs(key, [subscriptionManager.subscribe({ ...question, priority: "view" })]);
}

const MEDIA_PAGE_SIZE = 100;

/** The posts of a feed, by author. The media feed also shows what is attached to
 *  notes. They are asked for in the same filter, so that one page covers both,
 *  and with a bigger page, since most notes have nothing attached. */
function feedFilter(channelType: string, authors: string[], kinds: number[], pageSize: number): NostrFilter {
  if (channelType !== "media") return buildSpaceFeedFilter(authors, kinds, pageSize);
  return buildSpaceFeedFilter(authors, [...kinds, EVENT_KINDS.SHORT_TEXT], MEDIA_PAGE_SIZE);
}

/**
 * What a feed channel asks: the posts of the members (for a feed-mode space, of
 * its chosen sources), from all of the person's read relays, since members
 * publish to their own. More authors than one REQ holds make several. What was
 * posted for the space only is on the space's relays, which need not be among
 * those: they are asked for it by the space's `h` tag, as in chat.
 */
function feedQuestions(space: Space, channelType: string, route: SpaceChannelRoute): FeedQuestion[] {
  const { kinds, pageSize: limit } = route;
  const authors = space.mode === "read" ? space.feedPubkeys : space.memberPubkeys;
  if (authors.length === 0) return [];
  const questions: FeedQuestion[] = authorRequests(feedFilter(channelType, authors, kinds, limit)).map((filters) => ({ filters }));
  const relayUrls = resolveRelaySet(space);
  if (route.spaceOnly && relayUrls.length > 0) {
    questions.push({ filters: [{ kinds, "#h": [space.id], limit }], relayUrls });
  }
  return questions;
}

/** Leave a space: close metadata sub + all channel subs */
export function leaveSpace(groupId: string): void {
  const metaSub = spaceMetaSubs.get(groupId);
  if (metaSub) {
    subscriptionManager.close(metaSub);
    spaceMetaSubs.delete(groupId);
  }
  const layoutSub = spaceLayoutSubs.get(groupId);
  if (layoutSub) {
    subscriptionManager.close(layoutSub);
    spaceLayoutSubs.delete(groupId);
  }
  spaceLayoutRelays.delete(groupId);
  // Edits wait for the next entry's subscription to catch up; the layouts
  // seen so far are kept (re-delivery would be deduplicated).
  setNativeLayoutLoaded(groupId, false);

  closeSpaceChannelSubs(groupId + ":");
}

/** Switch to a channel: close old sub, open new one */
export function switchChannel(
  groupId: string,
  channelType: string,
  relayUrl: string,
  adminPubkeys?: string[],
): void {
  const channelId = `${groupId}:${channelType}`;

  // Close the previous channel sub(s) for this space (#38). The bg chat sub is
  // untouched (it's in hostRelaySubs, not Redux).
  closeSpaceChannelSubs(groupId + ":");

  // Open new subscription
  const route = getChannelRoute(channelType);
  if (!route) return;

  const filter = buildChannelFilter(route, groupId, {
    limit: route.pageSize,
    adminPubkeys,
  });

  // Chat reactions (kind:7) get their own filter so they don't eat the page.
  relayManager.pinRelay(relayUrl);
  openChatSub(channelId, { filters: splitChatFilters(filter), relayUrls: [relayUrl] });
}

// ── Client-defined spaces ──────────────────────────────────────────

/** Active metadata subscriptions per client space */
const clientSpaceMetaSubs = new Map<string, string>();

/** Enter a client-defined space: no relay metadata needed, just mark active */
export function enterClientSpace(space: Space): void {
  // For client spaces we don't fetch group metadata from relays
  // The space data is already in Redux from IndexedDB
  clientSpaceMetaSubs.set(space.id, "local");
}

/** Switch to a channel within a client-defined space. For a feed channel that is
 *  open already, this is a refresh. */
export function switchSpaceChannel(
  space: Space,
  channelType: string,
  channelId?: string,
): void {
  // Use channel ID for the subscription key when available (supports multiple channels per type).
  // Falls back to channel type for legacy callers.
  const subKey = channelId ? `${space.id}:${channelId}` : `${space.id}:${channelType}`;

  // Close the previous channel sub(s) for this space (#38). The bg chat sub is
  // untouched (it's in hostRelaySubs, not Redux).
  closeSpaceChannelSubs(space.id + ":");

  const route = getSpaceChannelRoute(channelType);
  if (!route) return;

  if (route.filterMode === "htag") {
    // Chat (h-tag scoped) is read from the space's full relay set — the host
    // (authority) plus any mirrors (M9) — so history/live survive the authority
    // going offline; the pipeline dedups by event id.
    pinSpaceRelays(space);
    const filters = splitChatFilters({ kinds: route.kinds, "#h": [space.id], limit: route.pageSize });
    openChatSub(subKey, { filters, relayUrls: resolveRelaySet(space) });
    return;
  }

  if (route.spaceOnly) pinSpaceRelays(space);
  // Channels of one type ask the same, so they share how far it was loaded, and
  // one that came later also needs what the others have been sent.
  const typeKey = `${space.id}:${channelType}`;
  const { spaceFeeds } = store.getState().events;
  if ((spaceFeeds[subKey]?.length ?? 0) < (spaceFeeds[typeKey]?.length ?? 0)) fileAgain(typeKey);
  const questions = feedQuestions(space, channelType, route);
  if (questions.length > 0) trackChannelSubs(subKey, openFeed(typeKey, questions));
}

/** Leave a client-defined space: close all subscriptions */
export function leaveClientSpace(spaceId: string): void {
  clientSpaceMetaSubs.delete(spaceId);
  closeSpaceChannelSubs(spaceId + ":");
}

// ── Unified entry points (work for all three space modes) ───────────────
// platform / decentralized-A-lite use the backend/client path; nip29-native
// additionally subscribes to relay-published 39000/39001/39002 metadata.

/** Enter any space: marks it active and (for native spaces) subscribes to the
 *  relay's NIP-29 group metadata so members/roles/name stay live. */
export function enterAnySpace(space: Space): void {
  enterClientSpace(space);
  if (isNip29Native(space)) {
    // Show known members immediately, then refine from 39001/39002.
    seedNativeSpaceConfig(space);
    enterSpace(space.id, space.hostRelay, space.relayPubkey);
  }
}

/** Switch channel for any space. Chat routes to the host relay (h-tag) for all
 *  modes; the native/backend split is handled inside switchSpaceChannel. */
export function switchAnyChannel(space: Space, channelType: string, channelId?: string): void {
  switchSpaceChannel(space, channelType, channelId);
}

/** Leave any space, closing the native metadata sub too when applicable. */
export function leaveAnySpace(spaceId: string): void {
  const space = store.getState().spaces.list.find((s) => s.id === spaceId);
  if (space && isNip29Native(space)) {
    leaveSpace(spaceId);
  }
  leaveClientSpace(spaceId);
}

// ── Friends Feed ─────────────────────────────────────────────────

import { FRIENDS_FEED_ID, friendsFeedKey, getFriendsFeedKinds } from "../../features/friends/friendsFeedConstants";
import { feedSource } from "../../features/friends/feedSources";
import { feedOrder, shownFeedOrder } from "../../features/friends/feedOrders";
import { checkRankedFeeds, forgetRankedFeeds, openRankedFeed, stopRankedFeed } from "../../features/friends/rankedFeed";
import { APP_RELAY } from "./constants";
import { hasEmbedUrls, hasMediaUrls } from "../media/mediaUrlParser";

/** Limits apply per filter: a follow list this long gets a page per chunk. */
const FEED_AUTHORS_PER_FILTER = 500;

/** Feed authors: own pubkey + follows — your own posts belong in your Feed. */
function friendsFeedAuthors(followList: string[], me: string | null): string[] {
  if (!me || followList.includes(me)) return followList;
  return [me, ...followList];
}

/** Most notes are replies, which the Feed leaves out by default. Asked by author
 *  they are few; of everybody's posts they are most of a page. */
const OPEN_NOTES_PAGE_SIZE = 60;

/** Which posts belong in a Feed channel that takes them from anyone. What was
 *  posted for a space stays in that space. */
function belongsInOpenFeed(channelType: string): (post: NostrEvent) => boolean {
  return (post) =>
    !post.tags.some((t) => t[0] === "h") &&
    (channelType !== "media" ||
      post.kind !== EVENT_KINDS.SHORT_TEXT ||
      hasMediaUrls(post.content, post) ||
      hasEmbedUrls(post.content));
}

/**
 * Enter the Feed: subscribe to the posts of the source the person chose
 * (feedSources.ts). Whatever the Feed had open is closed first, another source
 * too. What is new since the last time waits in a feed that takes posts from
 * anyone, unless the person asks for a `refresh`.
 *
 * In an order that the server makes, no relay is asked. Whether it has any is
 * found out on the way (features/friends/rankedFeed.ts), and the Feed is opened
 * again if that changes what it shows.
 */
export function enterFriendsFeed(channelType: string, opts: { refresh?: boolean } = {}): void {
  openFriendsFeed(channelType, { ...opts, check: true });
}

function openFriendsFeed(channelType: string, { refresh, check }: { refresh?: boolean; check: boolean }): void {
  closeSpaceChannelSubs(FRIENDS_FEED_ID + ":");
  stopRankedFeed();

  const { identity, feedPrefs } = store.getState();
  const route = getSpaceChannelRoute(channelType);
  if (!route) return;

  // The server has just answered, so it is not asked again.
  const reopen = () => openFriendsFeed(channelType, { check: false });
  const { id: order, query } = feedOrder(shownFeedOrder(store.getState(), channelType));
  if (query) {
    void openRankedFeed(friendsFeedKey(channelType, feedPrefs.source, order), { id: order, query }, !!refresh, reopen);
    return;
  }
  if (check && channelType === "notes" && feedPrefs.source === "everything") void checkRankedFeeds(reopen);

  const kinds = getFriendsFeedKinds(channelType, feedPrefs.showReposts) ?? route.kinds;
  const source = feedSource(feedPrefs.source);
  const key = friendsFeedKey(channelType, source.id);
  // Without relay URLs: all of the person's read relays.
  const relayUrls = source.relays === "app" ? [APP_RELAY] : undefined;

  if (source.authors === "anyone") {
    const pageSize = channelType === "notes" ? OPEN_NOTES_PAGE_SIZE : route.pageSize;
    const { authors: _anyone, ...filter } = feedFilter(channelType, [], kinds, pageSize);
    trackChannelSubs(key, openFeed(key, [{ filters: [filter], relayUrls }], { takes: belongsInOpenFeed(channelType), refresh }));
    return;
  }

  if (identity.followList.length === 0) return;
  // Chunked into ≤500-author filters so large follow lists aren't truncated
  const authors = friendsFeedAuthors(identity.followList, identity.pubkey);
  const requests = authorRequests(feedFilter(channelType, authors, kinds, route.pageSize), FEED_AUTHORS_PER_FILTER);
  trackChannelSubs(key, openFeed(key, requests.map((filters) => ({ filters, relayUrls }))));
}

/** Switch channel within the Friends Feed */
export function switchFriendsFeedChannel(channelType: string): void {
  enterFriendsFeed(channelType);
}

/** Leave the Friends Feed: close all subscriptions */
export function leaveFriendsFeed(): void {
  closeSpaceChannelSubs(FRIENDS_FEED_ID + ":");
  stopRankedFeed();
}
