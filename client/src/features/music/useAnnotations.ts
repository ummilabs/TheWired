import { useEffect, useMemo, useState } from "react";
import { useAppSelector } from "@/store/hooks";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { buildAnnotationFilter } from "@/lib/nostr/filterBuilder";
import { relaysForRelease } from "@/lib/nostr/releaseRelays";
import { mutedBy, selectMuteRules, type MuteRules } from "@/lib/content/muted";
import type { MusicAnnotation } from "@/types/music";
import { isNoteVisibleTo } from "./releaseAccess";

const EMPTY_ANNOTATIONS: MusicAnnotation[] = [];

/** Not somebody else's private note, and not one the person muted. */
export function isAnnotationVisible(a: MusicAnnotation, rules: MuteRules): boolean {
  if (!isNoteVisibleTo(a, rules.me)) return false;
  const content = [a.customLabel, a.content].join("\n");
  return !mutedBy({ id: a.eventId, pubkey: a.authorPubkey, tags: [], content }, rules);
}

/** How many of a target's notes the person can see (a tab's badge). */
export function useAnnotationCount(targetRef: string): number {
  const rules = useAppSelector(selectMuteRules);
  const all = useAppSelector((s) => s.music.annotations[targetRef] ?? EMPTY_ANNOTATIONS);
  return useMemo(() => all.filter((a) => isAnnotationVisible(a, rules)).length, [all, rules]);
}

/**
 * Subscribe for kind:31686 annotations on a target track/album.
 * Events flow through processIncomingEvent → dedup → verify → Redux dispatch.
 * Returns the annotations this account may see, muted ones left out.
 */
export function useAnnotations(targetRef: string) {
  const [loading, setLoading] = useState(true);

  const rules = useAppSelector(selectMuteRules);
  const allAnnotations = useAppSelector(
    (s) => s.music.annotations[targetRef] ?? EMPTY_ANNOTATIONS,
  );

  useEffect(() => {
    if (!targetRef) return;
    setLoading(true);

    const subId = subscriptionManager.subscribe({
      filters: [buildAnnotationFilter(targetRef)],
      // The question names the release: ask only where the release itself goes.
      relayUrls: relaysForRelease(targetRef),
      priority: "view",
      onEOSE: () => setLoading(false),
    });

    // Fallback timeout — if EOSE never arrives (slow/offline relays),
    // stop showing the spinner after 5 seconds
    const timeout = setTimeout(() => setLoading(false), 5000);

    return () => {
      clearTimeout(timeout);
      subscriptionManager.close(subId);
    };
  }, [targetRef]);

  return { annotations: allAnnotations.filter((a) => isAnnotationVisible(a, rules)), loading };
}
