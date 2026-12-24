import { useState, useCallback } from "react";
import { useAppSelector, useAppDispatch } from "@/store/hooks";
import { removeTrack, removeAlbum } from "@/store/slices/musicSlice";
import { deleteEvent, deleteAddressableEvent } from "@/lib/db/eventStore";
import { removeLocalEventId, getLocalEventIds, persistMusicLibraryFrom } from "@/lib/db/musicStore";
import { deleteMusic } from "@/lib/api/music";
import { removeCachedAudio } from "@/lib/db/audioCache";
import { store } from "@/store";
import type { MusicTrack, MusicAlbum } from "@/types/music";
import { publishDeletion } from "./releaseDeletion";
import { signerForRelease } from "./sharedKey/ownership";

/** Persist library state after deletions modify savedTrackIds/savedAlbumIds */
function persistLibraryAfterDelete() {
  persistMusicLibraryFrom(store.getState()).catch((err) =>
    console.error("[music] Failed to persist library after delete:", err),
  );
}

/** Extract the d-tag (slug) from an addressable ID like "31683:pubkey:slug" */
function getSlug(addressableId: string): string {
  return addressableId.split(":").slice(2).join(":");
}

/** Delete tracks, all by one author. Those that were sent to relays share one
 *  deletion, so a signer that asks the person asks once. */
export async function deleteTracks(tracks: MusicTrack[]): Promise<void> {
  // My account's releases, or a shared project's (signed by its key).
  const release = await signerForRelease(tracks[0].pubkey);
  if (!release) return;
  const auth = { signer: release.signer };
  const localIds = await getLocalEventIds();
  const sent = tracks.filter((track) => !localIds.has(track.eventId));
  if (sent.length > 0) await publishDeletion(sent, auth);

  for (const track of tracks) {
    if (localIds.has(track.eventId)) {
      await deleteEvent(track.eventId);
      await removeLocalEventId(track.eventId);
    } else {
      try {
        await deleteMusic("track", release.pubkey, getSlug(track.addressableId), auth);
      } catch {
        // Non-fatal: Nostr deletion event is the source of truth
      }
    }

    // Remove ALL versions of this addressable event from IndexedDB + Redux.
    // Addressable events can have multiple IndexedDB entries (different event IDs
    // from past updates). Delete by kind:pubkey:d-tag to catch them all.
    const [, addrPubkey, ...addrDParts] = track.addressableId.split(":");
    await deleteAddressableEvent(31683, addrPubkey, addrDParts.join(":")).catch(() => {});
    removeCachedAudio(track.addressableId).catch(() => {});
    store.dispatch(removeTrack(track.addressableId));
  }
  persistLibraryAfterDelete();
}

export function useDeleteMusic() {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const tracks = useAppSelector((s) => s.music.tracks);
  const tracksByAlbum = useAppSelector((s) => s.music.tracksByAlbum);
  const dispatch = useAppDispatch();
  const [deleting, setDeleting] = useState(false);

  const deleteTrack = useCallback(
    async (track: MusicTrack) => {
      if (!pubkey) return;
      setDeleting(true);
      try {
        await deleteTracks([track]);
      } finally {
        setDeleting(false);
      }
    },
    [pubkey],
  );

  const deleteAlbum = useCallback(
    async (album: MusicAlbum, cascadeTracks = false) => {
      if (!pubkey) return;
      const release = await signerForRelease(album.pubkey);
      if (!release) return;
      const auth = { signer: release.signer };
      setDeleting(true);
      try {
        const localIds = await getLocalEventIds();
        const isLocal = localIds.has(album.eventId);

        // Everything to delete
        const releases: (MusicAlbum | MusicTrack)[] = [album];

        // Cascade: also delete tracks belonging to this album
        if (cascadeTracks) {
          for (const ref of new Set([...(tracksByAlbum[album.addressableId] ?? []), ...album.trackRefs])) {
            const track = tracks[ref];
            if (track && track.pubkey === release.pubkey) releases.push(track);
          }
        }
        const addressableIds = releases.map((r) => r.addressableId);

        if (isLocal) {
          for (const { eventId } of releases) {
            await deleteEvent(eventId);
            await removeLocalEventId(eventId);
          }
        } else {
          await publishDeletion(releases, auth);

          // Backend cleanup
          try {
            await deleteMusic("album", release.pubkey, getSlug(album.addressableId), auth);
          } catch { /* non-fatal */ }

          if (cascadeTracks) {
            for (const addrId of addressableIds) {
              if (addrId === album.addressableId) continue;
              try {
                await deleteMusic("track", release.pubkey, getSlug(addrId), auth);
              } catch { /* non-fatal */ }
            }
          }
        }

        // Remove ALL versions of each addressable event from IndexedDB + Redux.
        // This catches old event versions that deleteEvent(eventId) would miss.
        for (const addrId of addressableIds) {
          const [kindStr, addrPubkey, ...dParts] = addrId.split(":");
          await deleteAddressableEvent(parseInt(kindStr, 10), addrPubkey, dParts.join(":")).catch(() => {});
        }
        if (cascadeTracks) {
          for (const addrId of addressableIds) {
            if (addrId.startsWith("31683:")) {
              dispatch(removeTrack(addrId));
              removeCachedAudio(addrId).catch(() => {});
            }
          }
        }
        dispatch(removeAlbum(album.addressableId));
        persistLibraryAfterDelete();
      } finally {
        setDeleting(false);
      }
    },
    [pubkey, dispatch, tracks, tracksByAlbum],
  );

  return { deleteTrack, deleteAlbum, deleting };
}
