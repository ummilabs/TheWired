import { useEffect, useState } from "react";
import { useAppSelector } from "@/store/hooks";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { buildAnnotationFilter } from "@/lib/nostr/filterBuilder";
import { relaysForRelease } from "@/lib/nostr/releaseRelays";
import type { MusicAnnotation } from "@/types/music";
import { isNoteVisibleTo } from "./releaseAccess";

/**
 * Subscribe for kind:31686 annotations on a target track/album.
 * Events flow through processIncomingEvent → dedup → verify → Redux dispatch.
 * Returns the annotations this account may see.
 */
const EMPTY_ANNOTATIONS: MusicAnnotation[] = [];

export function useAnnotations(targetRef: string) {
  const [loading, setLoading] = useState(true);

  const pubkey = useAppSelector((s) => s.identity.pubkey);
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

  return { annotations: allAnnotations.filter((a) => isNoteVisibleTo(a, pubkey)), loading };
}
