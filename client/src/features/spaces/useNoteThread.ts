import { useEffect, useMemo } from "react";
import { useAppSelector } from "../../store/hooks";
import { useEventsByIds } from "../../store/eventSelectors";
import { replyFilters } from "../../lib/content/replies";
import { subscriptionManager } from "../../lib/nostr/subscriptionManager";
import { FRIENDS_FEED_ID } from "../friends/friendsFeedConstants";

/** Load and select replies for a note, subscribing when expanded. `rootId`: the
 *  conversation the note is a reply in. */
export function useNoteThread(eventId: string, expanded: boolean, rootId: string | null = null) {
  const activeSpace = useAppSelector((s) => {
    const id = s.spaces.activeSpaceId;
    return id ? s.spaces.list.find((sp) => sp.id === id) : undefined;
  });
  const activeSpaceId = useAppSelector((s) => s.spaces.activeSpaceId);
  const replyIds = useAppSelector((s) => s.events.replies[eventId]);
  const replyEvents = useEventsByIds(replyIds);

  // For Friends Feed and read-only spaces, replies live on repliers' relays,
  // not a single host relay — use all read relays (undefined).
  const isFriendsFeed = activeSpaceId === FRIENDS_FEED_ID;
  const isReadOnly = activeSpace?.mode === "read";
  const relayUrls =
    isFriendsFeed || isReadOnly
      ? undefined // all read relays
      : activeSpace?.hostRelay
        ? [activeSpace.hostRelay]
        : undefined;

  // Subscribe for replies when expanded
  useEffect(() => {
    if (!expanded) return;
    // For community spaces we need a host relay; Friends Feed / read-only use all relays
    if (!isFriendsFeed && !isReadOnly && !activeSpace?.hostRelay) return;

    const subId = subscriptionManager.subscribe({
      filters: replyFilters(eventId, rootId, 50),
      relayUrls,
      priority: "view",
    });

    return () => {
      subscriptionManager.close(subId);
    };
  }, [expanded, eventId, rootId, relayUrls, isFriendsFeed, isReadOnly, activeSpace?.hostRelay]);

  const replies = useMemo(
    () => [...replyEvents].sort((a, b) => a.created_at - b.created_at),
    [replyEvents],
  );

  return {
    replies,
    replyCount: replyIds?.length ?? 0,
    /** Whose notes this feed shows: their replies belong here too. */
    circle: isReadOnly ? activeSpace?.feedPubkeys : activeSpace?.memberPubkeys,
  };
}
