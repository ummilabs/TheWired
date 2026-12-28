import type { MusicAlbum, MusicTrack } from "@/types/music";

/** A track by `pubkey`, public unless told otherwise. */
export function makeTrack(pubkey: string, d: string, over: Partial<MusicTrack> = {}): MusicTrack {
  return {
    addressableId: `31683:${pubkey}:${d}`,
    eventId: `event-of-${d}`,
    pubkey,
    title: d,
    artist: "Artist",
    artistPubkeys: [],
    featuredArtists: [],
    collaborators: [],
    hashtags: [],
    variants: [],
    createdAt: 1,
    spaceIds: [],
    visibility: "public",
    inCatalog: true,
    ...over,
  };
}

/** A project by `pubkey`, public unless told otherwise. */
export function makeAlbum(pubkey: string, d: string, over: Partial<MusicAlbum> = {}): MusicAlbum {
  return {
    addressableId: `33123:${pubkey}:${d}`,
    eventId: `event-of-${d}`,
    pubkey,
    title: d,
    artist: "Artist",
    artistPubkeys: [],
    featuredArtists: [],
    collaborators: [],
    projectType: "album",
    trackCount: 0,
    trackRefs: [],
    hashtags: [],
    createdAt: 1,
    spaceIds: [],
    visibility: "public",
    ...over,
  };
}
