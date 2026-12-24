import type { UnsignedEvent } from "@/types/nostr";
import { EVENT_KINDS } from "@/types/nostr";
import type { MusicMember, MusicVisibility, ProjectType, ProposalChange } from "@/types/music";
import { nip44Encrypt } from "@/lib/nostr/nip44";
import { memberPTags } from "./sharedKey/members";
import { publishedAtFor } from "./publishedAtFor";

/** Cleartext placeholder titles on NIP-44 private events. The relay refuses a
 *  music event without a `title` tag, and the real title is encrypted. */
export const PRIVATE_TRACK_TITLE = "Private Track";
export const PRIVATE_ALBUM_TITLE = "Private Project";

interface TrackEventParams {
  title: string;
  artist: string;
  slug: string;
  duration?: number;
  genre?: string;
  audioUrl: string;
  audioHash?: string;
  audioSize?: number;
  audioMime?: string;
  imageUrl?: string;
  imageMime?: string;
  hashtags?: string[];
  albumRef?: string;
  license?: string;
  artistPubkeys?: string[];
  featuredArtists?: string[];
  /** Member p-tags (shared-key `owner`s, collaborator / contributor /
   *  editor), written verbatim. Thread the parsed `members` through every
   *  rebuild, or a republish drops them. */
  members?: MusicMember[];
  visibility?: MusicVisibility;
  revisionSummary?: string;
  /** First publication of the release; when absent the builder carries the
   *  replaced version's over (see publishedAtFor). */
  publishedAt?: number;
  sharingDisabled?: boolean;
  /**
   * `false` emits `["catalog","none"]` (a public track kept off the author's
   * catalog). Every caller that rebuilds a track from parsed fields MUST
   * thread `track.inCatalog` through, or the edit silently re-lists the clip.
   * Omitted/`true` = listed (no tag).
   */
  inCatalog?: boolean;
  spaceId?: string;
  /** Every space the track is shared into (one `h` tag each). When given it
   *  takes precedence over `spaceId`, so an edit does not collapse the set. */
  spaceIds?: string[];
  channelId?: string;
}

interface AlbumEventParams {
  title: string;
  artist: string;
  slug: string;
  genre?: string;
  imageUrl?: string;
  imageMime?: string;
  trackRefs?: string[];
  artistPubkeys?: string[];
  featuredArtists?: string[];
  /** See TrackEventParams.members. */
  members?: MusicMember[];
  hashtags?: string[];
  projectType?: ProjectType;
  visibility?: MusicVisibility;
  revisionSummary?: string;
  /** First publication of the release; when absent the builder carries the
   *  replaced version's over (see publishedAtFor). */
  publishedAt?: number;
  sharingDisabled?: boolean;
  spaceId?: string;
  /** Every space the album is shared into (one `h` tag each); see TrackEventParams. */
  spaceIds?: string[];
  channelId?: string;
}

interface PlaylistEventParams {
  title: string;
  description?: string;
  slug: string;
  imageUrl?: string;
  trackRefs?: string[];
  visibility?: MusicVisibility;
  spaceId?: string;
  spaceIds?: string[];
  channelId?: string;
}

/** The p-tags of a release: its artists, featured credits and members. */
function peopleTags(params: Pick<TrackEventParams, "artistPubkeys" | "featuredArtists" | "members">): string[][] {
  return [
    ...(params.artistPubkeys ?? []).map((pk) => ["p", pk, "", "artist"]),
    ...(params.featuredArtists ?? []).map((pk) => ["p", pk, "", "featured"]),
    ...memberPTags(params.members),
  ];
}

/** Append visibility-related tags. A space-scoped event gets one `["h", id]`
 *  per space in `spaceIds` (deduped, order kept), falling back to `spaceId`. */
function addVisibilityTags(
  tags: string[][],
  opts: { visibility?: MusicVisibility; spaceId?: string; spaceIds?: string[]; channelId?: string },
) {
  const { visibility, spaceId, spaceIds, channelId } = opts;
  if (visibility === "private") {
    tags.push(["visibility", "private"]);
  } else if (visibility === "space") {
    const ids = [...new Set((spaceIds ?? (spaceId ? [spaceId] : [])).filter(Boolean))];
    // Without an `h` tag the event would be public.
    if (ids.length === 0) throw new Error("Choose the space this is for.");
    for (const id of ids) tags.push(["h", id]);
    if (channelId) {
      tags.push(["channel", channelId]);
    }
  }
  // "public" = no extra tag (default), "local" = not published so no tag needed
}

export function buildTrackEvent(
  pubkey: string,
  params: TrackEventParams,
): UnsignedEvent {
  const tags: string[][] = [
    ["d", params.slug],
    ["title", params.title],
    ["artist", params.artist],
  ];

  if (params.duration !== undefined) {
    tags.push(["duration", String(Math.round(params.duration))]);
  }
  if (params.genre) tags.push(["genre", params.genre]);
  if (params.imageUrl) tags.push(["image", params.imageUrl]);
  if (params.license) tags.push(["license", params.license]);
  if (params.albumRef) tags.push(["a", params.albumRef]);
  const now = Math.floor(Date.now() / 1000);
  tags.push([
    "published_at",
    String(publishedAtFor(EVENT_KINDS.MUSIC_TRACK, pubkey, params.slug, params.visibility, now, params.publishedAt)),
  ]);

  tags.push(...peopleTags(params));

  // imeta tag for audio file
  const imetaParts = [`url ${params.audioUrl}`];
  imetaParts.push(`m ${params.audioMime ?? "audio/mpeg"}`);
  if (params.audioHash) imetaParts.push(`x ${params.audioHash}`);
  if (params.audioSize) imetaParts.push(`size ${params.audioSize}`);
  if (params.duration !== undefined) imetaParts.push(`duration ${params.duration}`);
  tags.push(["imeta", ...imetaParts]);

  if (params.hashtags) {
    for (const t of params.hashtags) {
      tags.push(["t", t.toLowerCase()]);
    }
  }

  if (params.revisionSummary) {
    tags.push(["revision_summary", params.revisionSummary]);
  }
  if (params.sharingDisabled) {
    tags.push(["sharing", "disabled"]);
  }
  if (params.inCatalog === false) {
    tags.push(["catalog", "none"]);
  }

  addVisibilityTags(tags, params);

  return {
    pubkey,
    created_at: now,
    kind: EVENT_KINDS.MUSIC_TRACK,
    tags,
    content: "",
  };
}

export function buildAlbumEvent(
  pubkey: string,
  params: AlbumEventParams,
): UnsignedEvent {
  const tags: string[][] = [
    ["d", params.slug],
    ["title", params.title],
    ["artist", params.artist],
  ];

  if (params.genre) tags.push(["genre", params.genre]);
  if (params.imageUrl) tags.push(["image", params.imageUrl]);
  if (params.projectType && params.projectType !== "album") {
    tags.push(["project_type", params.projectType]);
  }
  const now = Math.floor(Date.now() / 1000);
  tags.push([
    "published_at",
    String(publishedAtFor(EVENT_KINDS.MUSIC_ALBUM, pubkey, params.slug, params.visibility, now, params.publishedAt)),
  ]);

  tags.push(...peopleTags(params));

  if (params.trackRefs) {
    for (const ref of params.trackRefs) {
      tags.push(["a", ref]);
    }
  }

  if (params.hashtags) {
    for (const t of params.hashtags) {
      tags.push(["t", t.toLowerCase()]);
    }
  }

  if (params.revisionSummary) {
    tags.push(["revision_summary", params.revisionSummary]);
  }
  if (params.sharingDisabled) {
    tags.push(["sharing", "disabled"]);
  }

  addVisibilityTags(tags, params);

  return {
    pubkey,
    created_at: now,
    kind: EVENT_KINDS.MUSIC_ALBUM,
    tags,
    content: "",
  };
}

/**
 * The kind 0 of a PUBLIC shared project's key, so clients that fall back to the
 * author's profile show the project instead of a hex stub. Never for a gated
 * project: a public kind 0 would leak its title, cover and owners. With null
 * it is empty, and replaces the one of a project that is no longer public.
 */
export function buildProjectProfileEvent(
  projectPubkey: string,
  params: { coord: string; name: string; picture?: string; starter: string } | null,
): UnsignedEvent {
  const profile: Record<string, string> = {};
  if (params) profile.name = params.name;
  if (params?.picture) profile.picture = params.picture;
  return {
    pubkey: projectPubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: 0,
    tags: params ? [["a", params.coord], ["p", params.starter, "", "owner"]] : [],
    content: JSON.stringify(profile),
  };
}

/** One encrypted copy of a private release's details for each artist and member:
 *  they may open it, and can't read the author's own copy. */
async function readerCopies(
  author: string,
  params: Pick<TrackEventParams, "artistPubkeys" | "members">,
  plaintext: string,
): Promise<string[][]> {
  const out: string[][] = [];
  for (const pk of new Set([...(params.artistPubkeys ?? []), ...(params.members ?? []).map((m) => m.pubkey)])) {
    if (pk !== author) out.push(["encrypted_content", await nip44Encrypt(pk, plaintext), pk]);
  }
  return out;
}

const sha256In = (text: string | undefined) => text?.match(/[0-9a-f]{64}/)?.[0];

/**
 * The hashes of an encrypted release's files, and nothing else about them. The
 * media server keeps a file for the people of the private releases that name
 * its hash, and it can't look into the encrypted details: without these anyone
 * with the address could load the audio and the cover.
 */
function fileHashTags(
  files: Partial<Pick<TrackEventParams, "audioUrl" | "audioHash" | "audioMime" | "imageUrl">>,
): string[][] {
  const audio = sha256In(files.audioHash) ?? sha256In(files.audioUrl);
  const cover = sha256In(files.imageUrl);
  return [
    ...(audio ? [["imeta", `m ${files.audioMime ?? "audio/mpeg"}`, `x ${audio}`]] : []),
    ...(cover ? [["imeta", "m image/*", `x ${cover}`]] : []),
  ];
}

/** Build a private (NIP-44 encrypted) track event. Metadata goes into encrypted content. */
export async function buildPrivateTrackEvent(
  pubkey: string,
  params: TrackEventParams,
): Promise<UnsignedEvent> {
  // All metadata that should be encrypted
  const metadata: Record<string, unknown> = {
    title: params.title,
    artist: params.artist,
    slug: params.slug,
    duration: params.duration,
    genre: params.genre,
    audioUrl: params.audioUrl,
    audioHash: params.audioHash,
    audioSize: params.audioSize,
    audioMime: params.audioMime,
    imageUrl: params.imageUrl,
    hashtags: params.hashtags,
    albumRef: params.albumRef,
    license: params.license,
    revisionSummary: params.revisionSummary,
  };

  const plaintext = JSON.stringify(metadata);
  const encryptedContent = await nip44Encrypt(pubkey, plaintext);

  const tags: string[][] = [
    ["d", params.slug],
    // The relay requires a cleartext title on every music event (audit #115);
    // the real title lives in the encrypted metadata, so this is a placeholder
    // that parsers never surface for anyone who can decrypt.
    ["title", PRIVATE_TRACK_TITLE],
    ["visibility", "private"],
  ];

  // Export policy stays in cleartext (not sensitive) so it applies to
  // collaborators, who can decrypt the track but aren't the owner.
  if (params.sharingDisabled) {
    tags.push(["sharing", "disabled"]);
  }
  // Catalog listing is cleartext too (it is not sensitive; it survives a
  // later switch back to public).
  if (params.inCatalog === false) {
    tags.push(["catalog", "none"]);
  }

  // The p-tags stay cleartext: the relays let the people they name read this.
  tags.push(...peopleTags(params), ...(await readerCopies(pubkey, params, plaintext)), ...fileHashTags(params));

  return {
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: EVENT_KINDS.MUSIC_TRACK,
    tags,
    content: encryptedContent,
  };
}

/** Build a private (NIP-44 encrypted) album event. Metadata goes into encrypted content. */
export async function buildPrivateAlbumEvent(
  pubkey: string,
  params: AlbumEventParams,
): Promise<UnsignedEvent> {
  const metadata: Record<string, unknown> = {
    title: params.title,
    artist: params.artist,
    slug: params.slug,
    genre: params.genre,
    imageUrl: params.imageUrl,
    projectType: params.projectType,
    trackRefs: params.trackRefs,
    hashtags: params.hashtags,
    revisionSummary: params.revisionSummary,
  };

  const plaintext = JSON.stringify(metadata);
  const encryptedContent = await nip44Encrypt(pubkey, plaintext);

  const tags: string[][] = [
    ["d", params.slug],
    // Cleartext placeholder for the relay's title rule; see buildPrivateTrackEvent.
    ["title", PRIVATE_ALBUM_TITLE],
    ["visibility", "private"],
  ];

  // Export policy stays in cleartext (not sensitive) so it applies to
  // collaborators, who can decrypt the album but aren't the owner.
  if (params.sharingDisabled) {
    tags.push(["sharing", "disabled"]);
  }

  tags.push(...peopleTags(params));

  // Track refs still in cleartext a-tags so relay can serve album→track resolution
  if (params.trackRefs) {
    for (const ref of params.trackRefs) {
      tags.push(["a", ref]);
    }
  }
  tags.push(...(await readerCopies(pubkey, params, plaintext)), ...fileHashTags(params));

  return {
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: EVENT_KINDS.MUSIC_ALBUM,
    tags,
    content: encryptedContent,
  };
}

export function buildPlaylistEvent(
  pubkey: string,
  params: PlaylistEventParams,
): UnsignedEvent {
  const tags: string[][] = [
    ["d", params.slug],
    ["title", params.title],
  ];

  if (params.imageUrl) tags.push(["image", params.imageUrl]);

  if (params.trackRefs) {
    for (const ref of params.trackRefs) {
      tags.push(["a", ref]);
    }
  }

  addVisibilityTags(tags, params);

  return {
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: EVENT_KINDS.MUSIC_PLAYLIST,
    tags,
    content: params.description ?? "",
  };
}

export function buildAnnotationEvent(
  pubkey: string,
  params: {
    /** Unique ID for this annotation (nanoid or similar) */
    annotationId: string;
    /** Addressable ID of the target track or album */
    targetRef: string;
    /** Freeform text content (markdown) */
    content: string;
    /** Optional soft label */
    label?: string;
    /** Custom label text */
    customLabel?: string;
    /** Only for the author and `viewers`. Never combined with `spaceIds`:
     *  a private event stays private whatever space it names. */
    isPrivate?: boolean;
    /** Who else a private annotation is for. */
    viewers?: readonly string[];
    /** Pin this annotation to the top */
    isPinned?: boolean;
    /** Scope the annotation to these spaces (one `h` tag each). */
    spaceIds?: readonly string[];
    /** With `spaceIds`: only for members who can open this channel. */
    channelId?: string;
  },
): UnsignedEvent {
  const tags: string[][] = [
    ["d", `ann:${params.annotationId}`],
    ["a", params.targetRef],
  ];

  if (params.label) {
    tags.push(["label", params.label === "custom" && params.customLabel ? params.customLabel : params.label]);
  }
  if (params.isPrivate) {
    tags.push(["visibility", "private"]);
  }
  if (params.isPinned) {
    tags.push(["pinned", "true"]);
  }

  if (params.isPrivate) {
    // A p-tag lets that person read a private event, so it names exactly who
    // the note is for.
    for (const viewer of new Set(params.viewers)) {
      if (viewer !== pubkey) tags.push(["p", viewer]);
    }
  } else {
    for (const id of new Set(params.spaceIds)) tags.push(["h", id]);
    if (params.spaceIds?.length && params.channelId) tags.push(["channel", params.channelId]);
    // If annotating someone else's content, tag the owner
    const [, ownerPubkey] = params.targetRef.split(":");
    if (ownerPubkey && ownerPubkey !== pubkey) {
      tags.push(["p", ownerPubkey]);
    }
  }

  return {
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: EVENT_KINDS.MUSIC_TRACK_NOTES,
    tags,
    content: params.content,
  };
}

export function buildProposalEvent(
  pubkey: string,
  params: {
    proposalId: string;
    targetAlbum: string;
    ownerPubkey: string;
    title: string;
    description?: string;
    changes: ProposalChange[];
  },
): UnsignedEvent {
  const tags: string[][] = [
    ["d", params.proposalId],
    ["a", params.targetAlbum],
    ["p", params.ownerPubkey],
    ["status", "open"],
  ];

  const content = JSON.stringify({
    title: params.title,
    description: params.description,
    changes: params.changes,
  });

  return {
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: EVENT_KINDS.MUSIC_PROPOSAL,
    tags,
    content,
  };
}
