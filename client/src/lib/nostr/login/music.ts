import { store } from "../../../store";
import { subscriptionManager } from "../subscriptionManager";
import { EVENT_KINDS, type NostrEvent } from "../../../types/nostr";
import { addressesIn, getLocalEventIds, loadMusicLibraryWithTime, loadMusicFolders, type MusicFoldersRow, type MusicLibraryState } from "../../db/musicStore";
import { getAllCachedIds } from "../../db/audioCache";
import { parseFolderDocs, parseLibraryRecord } from "@ishtarservices/core";
import { fetchMissingLibraryItems } from "../../../features/music/libraryFill";
import { syncSavedVersions, watchSavedItemsForUpdates } from "../../../features/music/savedVersionSync";
import { deletionsToKeep, getEventsByKind, KEPT_DELETIONS } from "../../db/eventStore";
import { restorePendingDeletions, trackDeletedAddrs } from "../../../store/slices/eventsSlice";
import {
  addTracks,
  addAlbums,
  addPlaylists,
  addAnnotation,
  indexReleases,
  releasesKeptHere,
  musicLibraryHydrated,
  recordMovedRelease,
  type ReleaseIndexEntry,
} from "../../../store/slices/musicSlice";
import { parseTrackEvent, parsePrivateTrackEvent } from "../../../features/music/trackParser";
import { parseAlbumEvent, parsePrivateAlbumEvent } from "../../../features/music/albumParser";
import { parsePlaylistEvent } from "../../../features/music/playlistParser";
import { parseAnnotationEvent } from "../../../features/music/annotationParser";
import { PROFILE_RELAYS } from "../constants";
import { hydrateHeldProjectKeys, onProjectKeyAdded, retireMovedProjectKeys } from "../../../features/music/sharedKey/projectKeys";
import { addressOf, movedTargetOf } from "../../../features/music/sharedKey/members";
import { isNewerEvent } from "../replaceable";
import { startListener } from "./state";
import type { MusicAlbum, MusicTrack } from "../../../types/music";

// Music at login: releases, playlists, annotations and the library from
// IndexedDB, then the music subscriptions.

/** Files releases under their artists and albums, in one action: a library can
 *  hold thousands. */
function fileReleases(kind: "tracks" | "albums", releases: (MusicTrack | MusicAlbum)[]): void {
  const entries = new Map<string, ReleaseIndexEntry>();
  const file = (index: ReleaseIndexEntry["index"], key: string, id: string) => {
    const entry = entries.get(`${index}:${key}`);
    if (entry) entry.ids.push(id);
    else entries.set(`${index}:${key}`, { index, key, ids: [id] });
  };
  for (const release of releases) {
    const { addressableId: id, pubkey, artist, artistPubkeys, featuredArtists, collaborators } = release;
    if (artistPubkeys.length === 0 && artist && artist !== pubkey) file(`${kind}ByArtistName`, artist.toLowerCase().trim(), id);
    else if (artistPubkeys.length === 0) file(`${kind}ByArtist`, pubkey, id);
    for (const tagged of [...artistPubkeys, ...featuredArtists, ...collaborators]) file(`${kind}ByArtist`, tagged, id);
    if ("albumRef" in release && release.albumRef) file("tracksByAlbum", release.albumRef, id);
  }
  store.dispatch(indexReleases([...entries.values()]));
}

/** The last version of each. The cache has all versions of one's own releases,
 *  and one that was deleted in its last version is not back in an earlier one. */
function lastVersions(events: NostrEvent[]): NostrEvent[] {
  const last = new Map<string, NostrEvent>();
  for (const e of events) {
    const other = last.get(addressOf(e));
    if (!other || isNewerEvent(e, other)) last.set(addressOf(e), e);
  }
  return [...last.values()];
}

/** performLogin steps 7c + 7d: music events and the music library, from IndexedDB. */
export async function hydrateMusicFromCache(pubkey: string): Promise<void> {
  // The library row and the folders first: they name music that is loaded below.
  // A failed read blocks persisting and publishing rather than syncing an empty
  // library over the real one.
  let musicLib: MusicLibraryState | undefined;
  let musicLibWrittenAt = 0;
  let musicFoldersRow: MusicFoldersRow | undefined;
  let musicReadFailed = false;
  try {
    const [libRow, foldersRow] = await Promise.all([loadMusicLibraryWithTime(), loadMusicFolders()]);
    musicLib = libRow?.row;
    musicLibWrittenAt = libRow?.writtenAt ?? 0;
    musicFoldersRow = foldersRow;
  } catch (err) {
    console.error("[music] library read failed — sync paused for this session:", err);
    musicReadFailed = true;
  }

  // Step 7c: Load music events from IndexedDB, filtering out any that have
  // been deleted (kind:5 events referencing them via "a" tags). Of each kind the
  // newest, and however old it is what exists only on this computer, what the
  // account released itself or with a shared project's key, and what its
  // library, its folders and the downloads name. The upkeep keeps the same
  // (`eviction.ts`). Downloads or keys that cannot be looked up are no reason
  // not to sign in.
  const [localIds, downloads, projects] = await Promise.all([
    getLocalEventIds(),
    getAllCachedIds().catch(() => []),
    hydrateHeldProjectKeys(pubkey).catch(() => []),
  ]);
  const own = new Set([pubkey, ...projects]);
  const wanted = addressesIn([musicLib, musicFoldersRow, downloads]);
  const keep = (e: NostrEvent) => own.has(e.pubkey) || localIds.has(e.id) || wanted.has(addressOf(e));
  const [albumEvents, playlistEvents, annotationEvents, deletionEvents] = await Promise.all([
    getEventsByKind(EVENT_KINDS.MUSIC_ALBUM, 200, keep).then(lastVersions),
    getEventsByKind(EVENT_KINDS.MUSIC_PLAYLIST, 200, keep).then(lastVersions),
    getEventsByKind(EVENT_KINDS.MUSIC_TRACK_NOTES, 500, keep),
    // Twice what the upkeep leaves, for what arrives between two of its runs.
    getEventsByKind(EVENT_KINDS.DELETION, 4 * KEPT_DELETIONS),
  ]);
  // Such an album or playlist comes with its tracks.
  addressesIn([...albumEvents, ...playlistEvents].filter(keep).map((e) => e.tags), wanted);
  const trackEvents = lastVersions(await getEventsByKind(EVENT_KINDS.MUSIC_TRACK, 500, keep));

  // Build deletion lookups from persisted deletion events.
  // For addressable IDs ("a" tags), track the deletion timestamp so that
  // re-published events (created AFTER the deletion) are NOT filtered out.
  const deletedAddrTimestamps = new Map<string, number>(); // addr → latest deletion created_at
  // e-tag deletions, keyed by target event id → the pubkeys that requested them.
  // We can't know the target's author here (notes aren't loaded from IDB at this
  // point), so these are seeded as PENDING and resolved with an author check when
  // the target arrives over the wire (#21) — never as a blanket suppression.
  const eDeletions = new Map<string, Set<string>>();
  for (const delEvt of deletionEvents) {
    for (const tag of delEvt.tags) {
      if (tag[0] === "a" && tag[1]) {
        // Only honor deletions from the content author
        const addrPubkey = tag[1].split(":")[1];
        if (addrPubkey === delEvt.pubkey) {
          const prev = deletedAddrTimestamps.get(tag[1]) ?? 0;
          deletedAddrTimestamps.set(tag[1], Math.max(prev, delEvt.created_at));
        }
      }
      if (tag[0] === "e" && tag[1]) {
        eDeletions.set(tag[1], (eDeletions.get(tag[1]) ?? new Set()).add(delEvt.pubkey));
      }
    }
  }
  /** An IDB-loaded event is e-tag-deleted only if one of its deleters is its own author. */
  const isEDeletedByAuthor = (e: { id: string; pubkey: string }): boolean =>
    eDeletions.get(e.id)?.has(e.pubkey) ?? false;

  /** Check if an event is superseded by a deletion (only for events created before the deletion) */
  function isDeletedByAddr(event: { pubkey: string; created_at: number; tags: string[][] }, kindNum: number): boolean {
    const dTag = event.tags.find((t) => t[0] === "d")?.[1];
    if (dTag === undefined) return false;
    const addr = `${kindNum}:${event.pubkey}:${dTag}`;
    const deletedAt = deletedAddrTimestamps.get(addr);
    // Only filter if the event was created BEFORE or AT the deletion time.
    // Events re-published AFTER a deletion supersede it.
    return deletedAt !== undefined && event.created_at <= deletedAt;
  }

  // Seed pending deletions: applied (with an author check) only when each target
  // event arrives. A forged kind:5 for an id its publisher doesn't own therefore
  // never suppresses the real note. Only so many stay pending: the same ones the
  // upkeep keeps, with this account's own as the last to be dropped.
  const pending = new Map<string, string[]>();
  const namesIn = (e: NostrEvent) => e.tags.filter(([name]) => name === "e" || name === "a").length;
  for (const delEvt of deletionsToKeep(deletionEvents, (author) => own.has(author), namesIn)) {
    for (const [name, id] of delEvt.tags) {
      if (name === "e" && id) pending.set(id, [...eDeletions.get(id)!]);
    }
  }
  if (pending.size > 0) {
    store.dispatch(restorePendingDeletions(Object.fromEntries([...pending].reverse())));
  }
  if (deletedAddrTimestamps.size > 0) {
    store.dispatch(trackDeletedAddrs(Object.fromEntries(deletedAddrTimestamps)));
  }

  // Shared-project rotation stubs are never shown: record each redirect and
  // drop the stub plus any older copy of the release at its address.
  const stubAt = new Map<string, number>();
  for (const e of [...trackEvents, ...albumEvents]) {
    const movedTo = movedTargetOf(e);
    if (!movedTo) continue;
    const from = addressOf(e);
    if ((stubAt.get(from) ?? -1) >= e.created_at) continue;
    stubAt.set(from, e.created_at);
    store.dispatch(recordMovedRelease({ from, to: movedTo, at: e.created_at }));
  }
  if (stubAt.size > 0) retireMovedProjectKeys().catch(() => {});
  const supersededByStub = (e: NostrEvent) => {
    const at = stubAt.get(addressOf(e));
    return at !== undefined && e.created_at <= at;
  };

  const liveTrackEvents = trackEvents.filter(
    (e) => !isEDeletedByAuthor(e) && !isDeletedByAddr(e, EVENT_KINDS.MUSIC_TRACK) && !supersededByStub(e),
  );
  const liveAlbumEvents = albumEvents.filter(
    (e) => !isEDeletedByAuthor(e) && !isDeletedByAddr(e, EVENT_KINDS.MUSIC_ALBUM) && !supersededByStub(e),
  );
  const livePlaylistEvents = playlistEvents.filter(
    (e) => !isEDeletedByAuthor(e) && !isDeletedByAddr(e, EVENT_KINDS.MUSIC_PLAYLIST),
  );

  if (liveTrackEvents.length > 0) {
    // Separate public and private tracks — private need async NIP-44 decryption
    const publicTracks: typeof liveTrackEvents = [];
    const privateTracks: typeof liveTrackEvents = [];
    for (const e of liveTrackEvents) {
      const isPrivate = e.tags.some(
        (t) => t[0] === "visibility" && (t[1] === "private" || t[1] === "unlisted"),
      );
      if (isPrivate && e.content) {
        privateTracks.push(e);
      } else {
        publicTracks.push(e);
      }
    }

    // Dispatch public tracks immediately (sync)
    if (publicTracks.length > 0) {
      const tracks = publicTracks.map(parseTrackEvent);
      store.dispatch(addTracks(tracks));
      fileReleases("tracks", tracks);
    }

    // Decrypt private tracks async (non-blocking — UI shows public tracks first)
    if (privateTracks.length > 0) {
      Promise.all(
        privateTracks.map((e) => parsePrivateTrackEvent(e, pubkey).catch(() => null)),
      ).then((results) => {
        const decrypted = results.filter(Boolean) as MusicTrack[];
        if (decrypted.length > 0) {
          store.dispatch(addTracks(decrypted));
          fileReleases("tracks", decrypted);
        }
      });
    }
  }
  if (liveAlbumEvents.length > 0) {
    // Same split for albums
    const publicAlbums: typeof liveAlbumEvents = [];
    const privateAlbums: typeof liveAlbumEvents = [];
    for (const e of liveAlbumEvents) {
      const isPrivate = e.tags.some(
        (t) => t[0] === "visibility" && (t[1] === "private" || t[1] === "unlisted"),
      );
      if (isPrivate && e.content) {
        privateAlbums.push(e);
      } else {
        publicAlbums.push(e);
      }
    }

    if (publicAlbums.length > 0) {
      const albums = publicAlbums.map(parseAlbumEvent);
      store.dispatch(addAlbums(albums));
      fileReleases("albums", albums);
    }

    if (privateAlbums.length > 0) {
      Promise.all(
        privateAlbums.map((e) => parsePrivateAlbumEvent(e, pubkey).catch(() => null)),
      ).then((results) => {
        const decrypted = results.filter(Boolean) as MusicAlbum[];
        if (decrypted.length > 0) {
          store.dispatch(addAlbums(decrypted));
          fileReleases("albums", decrypted);
        }
      });
    }
  }
  if (livePlaylistEvents.length > 0) {
    store.dispatch(addPlaylists(livePlaylistEvents.map(parsePlaylistEvent)));
  }

  // Restore annotations from IndexedDB, filtering deletions
  const liveAnnotationEvents = annotationEvents.filter(
    (e) => !isEDeletedByAuthor(e) && !isDeletedByAddr(e, EVENT_KINDS.MUSIC_TRACK_NOTES),
  );
  for (const evt of liveAnnotationEvents) {
    const annotation = parseAnnotationEvent(evt);
    if (annotation) {
      store.dispatch(addAnnotation(annotation));
    }
  }

  // Step 7d: The music library — arrays, its sync record and the folders — in
  // ONE action, so the cross-device sync never sees a half-read library
  // (docs/MUSIC_LIBRARY_SYNC.md §5).
  store.dispatch(
    musicLibraryHydrated({
      arrays: musicLib ?? {},
      record: parseLibraryRecord(musicLib?.sync?.record),
      rowUpdatedAt: Math.floor((musicLibWrittenAt || Date.now()) / 1000),
      folderDocs: parseFolderDocs(musicFoldersRow?.docs),
      recentlyPlayedIds: musicLib?.recentlyPlayedIds ?? [],
      recentlyPlayedAt: musicLib?.recentlyPlayedAt,
      readFailed: musicReadFailed,
    }),
  );

  // A draft says that it is one. Those from before that are known by their id.
  const drafts = await getLocalEventIds().catch(() => null);
  if (drafts?.size) store.dispatch(releasesKeptHere([...drafts]));
}

/** performLogin step 7e: the music subscriptions and library refills. */
export function subscribeMusic(pubkey: string): void {
  // Step 7e: Subscribe for user's own music events + deletion events from relays
  // Events flow through processIncomingEvent → Redux + IndexedDB persistence
  subscriptionManager.subscribe({
    filters: [
      {
        kinds: [EVENT_KINDS.MUSIC_TRACK, EVENT_KINDS.MUSIC_ALBUM, EVENT_KINDS.MUSIC_PLAYLIST, EVENT_KINDS.MUSIC_TRACK_NOTES, EVENT_KINDS.DELETION],
        authors: [pubkey],
        limit: 500,
      },
    ],
    relayUrls: PROFILE_RELAYS,
  });

  // Step 7e-a: Subscribe for music events where we are tagged (collaborator, featured artist).
  // Without this, private tracks shared with us via p-tags would never arrive.
  subscriptionManager.subscribe({
    filters: [
      {
        kinds: [EVENT_KINDS.MUSIC_TRACK, EVENT_KINDS.MUSIC_ALBUM],
        "#p": [pubkey],
        limit: 200,
      },
    ],
    relayUrls: PROFILE_RELAYS,
  });

  // Step 7e-c: Releases signed by shared-project keys this device holds (they
  // are "mine" too), plus their kind-5 deletes. A key that arrives later by DM
  // widens the subscription on its own.
  const subscribeProjectAuthors = (authors: string[]) => {
    if (authors.length === 0 || store.getState().identity.pubkey !== pubkey) return;
    subscriptionManager.subscribe({
      filters: [
        {
          kinds: [EVENT_KINDS.MUSIC_TRACK, EVENT_KINDS.MUSIC_ALBUM, EVENT_KINDS.DELETION],
          authors,
          limit: 500,
        },
      ],
      relayUrls: PROFILE_RELAYS,
    });
  };
  startListener("projectKeys", () => onProjectKeyAdded((projectPubkey) => subscribeProjectAuthors([projectPubkey])));
  subscribeProjectAuthors(Object.keys(store.getState().music.heldProjectKeys));

  // Step 7e-b: Re-fetch any saved items (and folder members) missing from
  // Redux — evicted by TTL, or saved on another device. Events arrive via
  // eventPipeline → IndexedDB + Redux.
  fetchMissingLibraryItems();

  // Step 7e-c: Saved items we DO hold — ask relays for anything newer than
  // our copy, and pull the backend's saved-version rows (which also fetch
  // versions the ingester saw first and raise "updated" notifications).
  {
    const lib = store.getState().music.library;
    watchSavedItemsForUpdates([...lib.savedAlbumIds, ...lib.savedTrackIds]);
    void syncSavedVersions({ force: true });
  }
}
