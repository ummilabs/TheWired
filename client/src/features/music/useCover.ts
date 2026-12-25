import { createSelector } from "@reduxjs/toolkit";
import { withMediaGrant } from "@ishtarservices/core";
import { useMediaFallback } from "@/components/media/useMediaFallback";
import { ownBlossomOrigin } from "@/lib/api/blossom";
import { getMediaGrant } from "@/lib/media/mediaGrant";
import { store, type RootState } from "@/store";
import { useAppSelector } from "@/store/hooks";

/** The covers of releases that aren't public. Decided from the address, so no
 *  place that draws a cover has to say whose it is. */
const selectProtectedCovers = createSelector(
  [(s: RootState) => s.music.tracks, (s: RootState) => s.music.albums, (s: RootState) => s.music.playlists],
  (...releases) => {
    const urls = new Set<string>();
    for (const byAddress of releases) {
      for (const release of Object.values(byAddress)) {
        if (release.imageUrl && release.visibility !== "public") urls.add(release.imageUrl);
      }
    }
    return urls;
  },
);

/**
 * What to draw a cover from. Our server sends the cover of a release that
 * isn't public only to people who may open the release, so the request carries
 * the viewer's media grant. The result is for an `src` and nothing else: it
 * must not be stored, posted or copied. Undefined while the grant is on its way
 * and when the cover can't be loaded.
 */
export function useCover(url: string | null | undefined) {
  const gated = useAppSelector((s) => !!url && selectProtectedCovers(s).has(url));
  const { src, retrying, failed, onError } = useMediaFallback(url ?? "", { gated });
  return { src: (!retrying && !failed && src) || undefined, onError };
}

/** The same for a place that takes an address and draws by itself (the
 *  system's now-playing panel). */
export function coverSrc(url: string): string {
  if (!selectProtectedCovers(store.getState()).has(url)) return url;
  return withMediaGrant(url, getMediaGrant(), ownBlossomOrigin());
}
