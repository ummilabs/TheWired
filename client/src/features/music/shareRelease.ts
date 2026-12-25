import { store } from "@/store";
import { indexSpaceFeed } from "@/store/slices/eventsSlice";
import { trackFeedTimestamp } from "@/store/slices/feedSlice";
import { buildChatMessage } from "@/lib/nostr/eventBuilder";
import { isGatedTags } from "@/lib/nostr/gatedTargets";
import { buildNaddrReference } from "@/lib/nostr/naddrEncode";
import { publishExisting, signAndPublish } from "@/lib/nostr/publish";
import { relayManager } from "@/lib/nostr/relayManager";
import type { MusicVisibility } from "@/types/music";
import type { UnsignedEvent } from "@/types/nostr";
import type { Space, SpaceChannel, SpaceChannelType } from "@/types/space";
import { buildMusicChannelPostEvent, releaseShareBlockReason, type MusicPostTarget } from "./musicChannelPost";

type ReleaseTarget = Exclude<MusicPostTarget, { kind: "external" }>;

/** The channels a release can be posted in. A note (kind 1) is public on its
 *  relay, so it never names a members-only release. */
export function shareChannelTypes(visibility: MusicVisibility): SpaceChannelType[] {
  return visibility === "public" ? ["chat", "notes", "music"] : ["chat", "music"];
}

function postIn(channel: SpaceChannel, space: Space, target: ReleaseTarget, address: string, me: string): UnsignedEvent {
  // A kind-9 shelf post, the shape every client reads a curated channel from
  if (channel.type === "music") return buildMusicChannelPostEvent(me, space.id, channel.id, target);
  const naddr = buildNaddrReference(address);
  if (channel.type === "chat") return buildChatMessage(me, space.id, naddr, undefined, channel.id);
  return { pubkey: me, created_at: Math.floor(Date.now() / 1000), kind: 1, tags: [], content: naddr };
}

/** Post a release in a channel of a space. Throws, with nothing sent, when the
 *  space may not have it. */
export async function shareReleaseToSpace(target: ReleaseTarget, space: Space, channel: SpaceChannel): Promise<void> {
  const release = target.kind === "track" ? target.track : target.album;
  const blocked = releaseShareBlockReason(release, space.id);
  if (blocked) throw new Error(blocked);
  const { identity, events, spaces } = store.getState();
  if (!identity.pubkey) throw new Error("Log in to share this.");

  relayManager.connect(space.hostRelay, "read+write");
  // Sent either way: what a relay hasn't taken is tried again
  await relayManager.waitForConnection(space.hostRelay, 5000).catch(() => {});

  // A public release goes along, so members find it on the space's relay. A
  // members-only one is on its spaces' relays already and goes to no other.
  const event = events.entities[release.eventId];
  if (event && !isGatedTags(event.tags)) await publishExisting(event, [space.hostRelay]);
  await signAndPublish(postIn(channel, space, target, release.addressableId, identity.pubkey), [space.hostRelay]);

  if (!event) return;
  // A curated channel lists only what was posted in it
  const shelves =
    channel.type === "music"
      ? [channel]
      : (spaces.channels[space.id] ?? []).filter((c) => c.type === "music" && c.feedMode !== "curated");
  for (const id of ["music", ...shelves.map((c) => c.id)]) {
    const contextId = `${space.id}:${id}`;
    store.dispatch(indexSpaceFeed({ contextId, eventId: event.id }));
    store.dispatch(trackFeedTimestamp({ contextId, createdAt: event.created_at }));
  }
}
