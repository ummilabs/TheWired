import type { RootState } from "../../store";
import type { Space } from "../../types/space";
import { refreshSpaceFeed, switchSpaceChannel } from "../../lib/nostr/groupSubscriptions";
import { getSpaceChannelRoute } from "./spaceChannelRoutes";
import { parseChannelIdPart } from "./spaceSelectors";

/**
 * Re-run the open feed's subscription after the people it shows moved: a member
 * joined, left or was removed, or a feed source changed, here or on another
 * device. The request names its authors. Without a new one, someone who joined
 * stays silent, and when someone whose posts filled the page is removed, the
 * others' posts never take their place.
 *
 * A no-op unless `space` is the active space with a feed open. Chat asks for the
 * space, not for its people.
 */
export function resubscribeActiveChannel(state: RootState, space: Space): void {
  if (state.spaces.activeSpaceId !== space.id || !state.spaces.activeChannelId) return;
  const channelIdPart = parseChannelIdPart(state.spaces.activeChannelId);
  const channel = state.spaces.channels[space.id]?.find((c) => c.id === channelIdPart);
  if (!channel || getSpaceChannelRoute(channel.type)?.filterMode !== "authors") return;
  switchSpaceChannel(space, channel.type, channel.id);
  // A media channel also shows the pictures in people's notes, which it fetches
  // on the side.
  if (channel.type === "media") refreshSpaceFeed(space, "notes", true);
}

/** The same after the member list moved from `before`. Nothing happens when it
 *  still names the same people, or in a read-only space, whose feeds show its
 *  sources instead. */
export function resubscribeMemberFeed(state: RootState, spaceId: string, before: readonly string[] | undefined): void {
  const space = state.spaces.list.find((s) => s.id === spaceId);
  if (!space || space.mode === "read") return;
  const known = new Set(before);
  if (space.memberPubkeys.length === known.size && space.memberPubkeys.every((pk) => known.has(pk))) return;
  resubscribeActiveChannel(state, space);
}
