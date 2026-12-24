import { useEffect, useMemo, useState } from "react";
import { isEncryptedSpaceId } from "@/features/spaces/e2ee/spaceIdFormat";
import { BOOTSTRAP_RELAYS } from "@/lib/nostr/constants";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { useAppSelector } from "@/store/hooks";
import { eventsSelectors, selectEventByAddress } from "@/store/slices/eventsSlice";
import type { NostrEvent } from "@/types/nostr";
import { refOfKey, type SavedKey } from "./savedList";
import { withoutDisabled } from "./savedSync";

/** A row that is only scrolled past asks for nothing. */
const SETTLE_MS = 150;

/**
 * Where saved events are looked up, one group after the other: the default
 * relays and the person's own, then the hosts of their spaces.
 * A host is somebody else's relay and is asked only for what was not on the
 * first ones, so that it does not get to see the whole list.
 *
 * Each group is one string, so that two equal ones compare as equal.
 */
export function useSavedRelays(): string[] {
  const relayList = useAppSelector((s) => s.identity.relayList);
  const disabled = useAppSelector((s) => s.relays.disabledRelays);
  const spaces = useAppSelector((s) => s.spaces.list);
  return useMemo(
    () =>
      [
        [...BOOTSTRAP_RELAYS, ...relayList.map((r) => r.url)],
        spaces.filter((s) => !isEncryptedSpaceId(s.id)).map((s) => s.hostRelay),
      ]
        .map((urls) => withoutDisabled(urls, disabled).join(" "))
        .filter(Boolean),
    [relayList, disabled, spaces],
  );
}

/** The event a saved item points at, looked up when it is not loaded. An
 *  article comes in its newest version. */
export function useSavedEvent(
  key: SavedKey,
  relays: string[],
): { event: NostrEvent | undefined; notFound: boolean; retry: () => void } {
  const event = useAppSelector((s) =>
    key.startsWith("e:")
      ? eventsSelectors.selectById(s.events, key.slice(2))
      : selectEventByAddress(s.events, key.slice(2)),
  );
  /** Groups that were asked and do not have it. */
  const [asked, setAsked] = useState<string[]>([]);
  // It may be dropped from memory later, and is then looked up again.
  if (event && asked.length > 0) setAsked([]);
  const group = relays.find((urls) => !asked.includes(urls));

  useEffect(() => {
    if (event || !group) return;
    let subId = "";
    const timer = setTimeout(() => {
      const ref = refOfKey(key);
      subId = subscriptionManager.subscribe({
        filters: [
          ref.type === "event"
            ? { ids: [ref.id] }
            : // The author is pinned: anybody can publish under the same d tag.
              { kinds: [ref.kind], authors: [ref.pubkey], "#d": [ref.identifier] },
        ],
        relayUrls: group.split(" "),
        priority: "lookup",
        onEOSE: () => setAsked((before) => [...before, group]),
      });
    }, SETTLE_MS);
    return () => {
      clearTimeout(timer);
      subscriptionManager.close(subId);
    };
  }, [key, event, group]);

  return { event, notFound: !event && !group, retry: () => setAsked([]) };
}
