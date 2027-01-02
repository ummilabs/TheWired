import { useEffect, useMemo } from "react";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { loadSpaceEmoji } from "@/store/thunks/spaceEmoji";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { EVENT_KINDS } from "@/types/nostr";
import { isBackendBacked } from "../spaces/spaceType";

/** Packs of other people that one list may bring in. */
const MAX_PACKS = 50;

/**
 * The emoji the person has: their own list and packs (NIP-51 kinds 10030 and
 * 30030), the packs their list names, and the open space's. Mounted once.
 */
export function useEmojiSets(spaceId: string | null) {
  const dispatch = useAppDispatch();
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const setRefs = useAppSelector((s) => s.emoji.setRefs);
  const hasServerList = useAppSelector((s) => {
    const space = spaceId ? s.spaces.list.find((sp) => sp.id === spaceId) : undefined;
    return !!space && isBackendBacked(space);
  });

  useEffect(() => {
    if (!pubkey) return;
    const subId = subscriptionManager.subscribe({
      filters: [{ kinds: [EVENT_KINDS.USER_EMOJI_LIST, EVENT_KINDS.EMOJI_SET], authors: [pubkey] }],
    });
    return () => subscriptionManager.close(subId);
  }, [pubkey]);

  const wanted = useMemo(
    () =>
      setRefs
        .map((ref) => ref.split(":"))
        .filter(([, author]) => author !== pubkey)
        .slice(0, MAX_PACKS)
        .map(([, author, ...d]) => ({ author, d: d.join(":") })),
    [setRefs, pubkey],
  );
  useEffect(() => {
    if (wanted.length === 0) return;
    const subId = subscriptionManager.subscribe({
      filters: [
        {
          kinds: [EVENT_KINDS.EMOJI_SET],
          authors: [...new Set(wanted.map((w) => w.author))],
          "#d": [...new Set(wanted.map((w) => w.d))],
        },
      ],
    });
    return () => subscriptionManager.close(subId);
  }, [wanted]);

  useEffect(() => {
    if (spaceId && hasServerList) void dispatch(loadSpaceEmoji(spaceId));
  }, [dispatch, spaceId, hasServerList]);
}
