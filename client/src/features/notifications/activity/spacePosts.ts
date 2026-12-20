import type { store } from "@/store";
import { DEFAULT_SPACE_NOTIF_MODE } from "@/store/slices/notificationSlice";
import type { NostrEvent } from "@/types/nostr";
import type { SpaceChannel } from "@/types/space";
import { isEncryptedSpaceId } from "@/features/spaces/e2ee/spaceIdFormat";
import {
  canSeeChannel,
  channelNotifMode,
  channelPlace,
  spaceMuted,
  windowInFront,
} from "@/lib/nostr/notificationEvaluator";

/**
 * Music and articles published into a space (h-tagged), as quiet entries of
 * channels set to "all". A member's ordinary public post also shows in a
 * space's feed channels, but it was not posted into the space: following
 * people is what subscriptions are for, so it lists nothing here.
 */

/** The feed channel type each kind of space post shows in. */
const CHANNEL_TYPE: Readonly<Record<number, SpaceChannel["type"]>> = {
  31683: "music",
  33123: "music",
  30023: "articles",
};

type RootState = ReturnType<typeof store.getState>;

/** Space music: the posts a prime remembers (an article keeps its own
 *  first-publish time, `published_at`). */
export const SPACE_MUSIC_KINDS: readonly number[] = [31683, 33123];

export function isSpacePostKind(kind: number): boolean {
  return Object.prototype.hasOwnProperty.call(CHANNEL_TYPE, kind);
}

/** The channel type a kind of space post shows in. */
export function spacePostChannelType(kind: number): SpaceChannel["type"] | undefined {
  return CHANNEL_TYPE[kind];
}

/**
 * Does the space list posts of these channel types: not muted, and a
 * channel of one of them set to "all" (its own mode, else the space's)? With
 * no channels known yet, the space's own mode decides.
 */
export function spaceWantsPosts(
  state: RootState,
  spaceId: string,
  types: readonly SpaceChannel["type"][] = ["music", "articles"],
): boolean {
  if (spaceMuted(state, spaceId)) return false;
  const channels = state.spaces.channels[spaceId];
  if (!channels || channels.length === 0) {
    return (state.notifications.spaceNotifSettings[spaceId]?.mode ?? DEFAULT_SPACE_NOTIF_MODE) === "all";
  }
  return channels.some((c) => types.includes(c.type) && channelNotifMode(state, spaceId, `${spaceId}:${c.id}`) === "all");
}

/** The joined spaces the post was published into (its `h` tags). */
export function spacesOfPost(state: RootState, event: NostrEvent): string[] {
  const ids = new Set<string>();
  for (const t of event.tags) {
    if (t[0] === "h" && t[1] && state.spaces.list.some((s) => s.id === t[1])) ids.add(t[1]);
  }
  return [...ids];
}

/** `kind:pubkey:d`, the identity every version of the post shares. */
export function spacePostAddress(event: NostrEvent): string | null {
  if (!isSpacePostKind(event.kind)) return null;
  const d = event.tags.find((t) => t[0] === "d")?.[1];
  return d ? `${event.kind}:${event.pubkey}:${d}` : null;
}

/**
 * When the post first went out: an article keeps `published_at` across its
 * edits (never later than the version itself: a value in milliseconds or in
 * the future is not believed); a track has only `created_at`, the time of its
 * latest version.
 */
export function firstPublishedAt(event: NostrEvent): number {
  if (event.kind === 30023) {
    const at = Number(event.tags.find((t) => t[0] === "published_at")?.[1]);
    if (Number.isFinite(at) && at > 0) return Math.min(at, event.created_at);
  }
  return event.created_at;
}

/** A version that says it is a revision, or that the space's feeds do not
 *  show (private, unlisted, or audio kept with a note: `catalog:none` with no
 *  channel named, as the feed indexer applies it). */
export function isNotNews(event: NostrEvent): boolean {
  const named = event.tags.some((t) => t[0] === "channel" && t[1]);
  return event.tags.some(
    (t) =>
      t[0] === "revision_summary" ||
      (t[0] === "visibility" && (t[1] === "private" || t[1] === "unlisted")) ||
      (t[0] === "catalog" && t[1] === "none" && !named),
  );
}

export interface SpacePostPlace {
  spaceId: string;
  /** `${spaceId}:${channel}`, as the channel list and navigation key it. */
  channelId: string;
  /** "#music · Space" */
  place: string;
  encrypted: boolean;
}

/**
 * The channels that list this post: one per space it was published into
 * (its `h` tags) that I joined, where its author is one the space's feeds
 * show. The post shows in the channel it names, else in every open channel
 * of its type: the first of those set to "all" that I can see lists it,
 * unless I am looking at one of them.
 */
export function spacePostPlaces(state: RootState, event: NostrEvent, me: string): SpacePostPlace[] {
  const type = CHANNEL_TYPE[event.kind];
  if (!type || event.pubkey === me) return [];
  const named = event.tags.find((t) => t[0] === "channel")?.[1];
  const places: SpacePostPlace[] = [];
  const done = new Set<string>();
  for (const t of event.tags) {
    if (t[0] !== "h" || !t[1] || done.has(t[1])) continue;
    done.add(t[1]);
    const space = state.spaces.list.find((s) => s.id === t[1]);
    if (!space) continue;
    const authors = space.mode === "read" ? space.feedPubkeys : space.memberPubkeys;
    if (!authors.includes(event.pubkey)) continue;
    if (spaceMuted(state, space.id)) continue;
    const shownIn = (state.spaces.channels[space.id] ?? []).filter(
      (c) => c.type === type && (named ? c.id === named : c.feedMode !== "curated") && canSeeChannel(state, space.id, c.id),
    );
    if (shownIn.some((c) => state.spaces.activeChannelId === `${space.id}:${c.id}`) && windowInFront()) continue;
    const channel = shownIn.find((c) => channelNotifMode(state, space.id, `${space.id}:${c.id}`) === "all");
    if (!channel) continue;
    const channelId = `${space.id}:${channel.id}`;
    places.push({
      spaceId: space.id,
      channelId,
      place: channelPlace(channel, space.name),
      encrypted: isEncryptedSpaceId(space.id),
    });
  }
  return places;
}
