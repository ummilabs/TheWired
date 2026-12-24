import type { MusicAlbum, MusicMember, MusicTrack, MusicVisibility } from "@/types/music";
import type { UnsignedEvent } from "@/types/nostr";
import { buildAlbumEvent, buildPrivateAlbumEvent, buildPrivateTrackEvent, buildTrackEvent } from "../musicEventBuilder";
import { selectAudioSource } from "../trackParser";
import { isSharedRelease } from "./members";
import { signerForRelease, type ReleaseSigner } from "./ownership";

export const NO_PROJECT_KEY_MESSAGE = "This project's key isn't on this device.";

/**
 * Who an edit of a release publishes as: the release's own author when this
 * device can sign as it (my account, or a held shared-project key), otherwise
 * my account (a copy at my address, as before shared keys).
 *
 * A shared release is never copied: a copy would carry its `owner` tags under
 * my key and look like a different shared project. Without the key the member
 * proposes instead, so this throws.
 */
export async function editAuthorFor(
  item: { pubkey: string; owners?: readonly string[] },
  me: string,
): Promise<ReleaseSigner> {
  const own = await signerForRelease(item.pubkey);
  if (own) return own;
  if (isSharedRelease(item)) throw new Error(NO_PROJECT_KEY_MESSAGE);
  return { pubkey: me };
}

/** The members of a private release after its collaborator picker was used:
 *  the picker holds the `collaborator` role, every other role stays. */
export function membersWithCollaborators(
  members: readonly MusicMember[] | undefined,
  collaborators: readonly string[],
): MusicMember[] {
  const rest = (members ?? []).filter((m) => m.role !== "collaborator");
  const seen = new Set(rest.map((m) => m.pubkey + ":" + m.role));
  const added = collaborators
    .filter((pubkey) => !seen.has(pubkey + ":collaborator"))
    .map((pubkey) => ({ pubkey, role: "collaborator" as const }));
  return [...rest, ...added];
}

/** Two member lists as one, each person once per role. */
export function joinedMembers(
  members: readonly MusicMember[] | undefined,
  more: readonly MusicMember[] | undefined,
): MusicMember[] {
  const out = [...(members ?? [])];
  for (const m of more ?? []) {
    if (!out.some((known) => known.pubkey === m.pubkey && known.role === m.role)) out.push(m);
  }
  return out;
}

/**
 * The members a new version of `item` keeps. A p-tag from before roles existed
 * lets its person open a release that isn't public, and is read back as a
 * credit only, so it is kept as the `collaborator` it amounts to.
 */
function keptMembers(item: MusicTrack | MusicAlbum): MusicMember[] | undefined {
  if (item.visibility === "public" || !item.legacyGrants) return item.members;
  return membersWithCollaborators(item.members, [...item.collaborators, ...item.legacyGrants]);
}

/** Who the collaborator picker starts with when `item` is edited. */
export function collaboratorsOf(item: MusicTrack | MusicAlbum): string[] {
  return (keptMembers(item) ?? []).filter((m) => m.role === "collaborator").map((m) => m.pubkey);
}

/** The artists after an edit. Ticking "I am the artist" says I am one of them,
 *  so whoever is credited next to me stays. */
export function editedArtists(before: readonly string[], me: string, iAmArtist: boolean, others: string[]): string[] {
  if (!iAmArtist) return others;
  return before.includes(me) ? [...before] : [me];
}

/** The spaces after an edit. The picker offers one; while that is still the
 *  release's first, the others it is in stay. */
export function editedSpaces(
  before: { spaceId?: string; spaceIds: string[] } | undefined,
  visibility: MusicVisibility,
  spaceId: string,
): string[] {
  if (visibility !== "space") return [];
  return before?.spaceId === spaceId ? before.spaceIds : [spaceId];
}

/**
 * Is the next version of a private release encrypted? Only if this one was. The
 * server keeps a private file behind its check by the file hash in the clear
 * tags, which the encrypted form hides: encrypting a release that had clear
 * tags would open its audio to anyone with the address. A project key can't
 * write the encrypted form at all (NIP-44 here encrypts as the account).
 */
function staysEncrypted(
  author: ReleaseSigner,
  previous: MusicTrack | MusicAlbum,
  visibility: MusicVisibility | undefined,
): boolean {
  return visibility === "private" && !!previous.encrypted && !author.signer;
}

/** The event for a new version of `previous`, in the form that one had. */
export async function buildTrackVersion(
  author: ReleaseSigner,
  previous: MusicTrack,
  params: Parameters<typeof buildTrackEvent>[1],
): Promise<UnsignedEvent> {
  const build = staysEncrypted(author, previous, params.visibility) ? buildPrivateTrackEvent : buildTrackEvent;
  return build(author.pubkey, params);
}

/** See buildTrackVersion. */
export async function buildAlbumVersion(
  author: ReleaseSigner,
  previous: MusicAlbum,
  params: Parameters<typeof buildAlbumEvent>[1],
): Promise<UnsignedEvent> {
  const build = staysEncrypted(author, previous, params.visibility) ? buildPrivateAlbumEvent : buildAlbumEvent;
  return build(author.pubkey, params);
}

/** buildAlbumEvent params that republish `album` unchanged (members included);
 *  spread overrides on top. */
export function albumParamsFrom(album: MusicAlbum) {
  return {
    title: album.title,
    artist: album.artist,
    slug: album.addressableId.split(":").slice(2).join(":"),
    genre: album.genre || undefined,
    imageUrl: album.imageUrl,
    trackRefs: album.trackRefs.length > 0 ? album.trackRefs : undefined,
    featuredArtists: album.featuredArtists.length > 0 ? album.featuredArtists : undefined,
    artistPubkeys: album.artistPubkeys.length > 0 ? album.artistPubkeys : undefined,
    hashtags: album.hashtags.length > 0 ? album.hashtags : undefined,
    projectType: album.projectType,
    visibility: album.visibility,
    spaceIds: album.visibility === "space" ? album.spaceIds : undefined,
    channelId: album.visibility === "space" ? album.channelId : undefined,
    sharingDisabled: album.sharingDisabled,
    revisionSummary: album.revisionSummary,
    members: keptMembers(album),
  };
}

/** trackParamsFrom without the audio, for an edit that brings another file. */
export function trackFieldsFrom(track: MusicTrack) {
  return {
    title: track.title,
    artist: track.artist,
    slug: track.addressableId.split(":").slice(2).join(":"),
    duration: track.duration,
    genre: track.genre || undefined,
    imageUrl: track.imageUrl,
    hashtags: track.hashtags.length > 0 ? track.hashtags : undefined,
    albumRef: track.albumRef,
    license: track.license,
    artistPubkeys: track.artistPubkeys.length > 0 ? track.artistPubkeys : undefined,
    featuredArtists: track.featuredArtists.length > 0 ? track.featuredArtists : undefined,
    visibility: track.visibility,
    spaceIds: track.visibility === "space" ? track.spaceIds : undefined,
    channelId: track.visibility === "space" ? track.channelId : undefined,
    sharingDisabled: track.sharingDisabled,
    inCatalog: track.inCatalog,
    revisionSummary: track.revisionSummary,
    members: keptMembers(track),
  };
}

/** buildTrackEvent params that republish `track` unchanged (audio imeta,
 *  scope, catalog flag and members included), or null when its audio URL
 *  can't be resolved. Spread overrides on top. */
export function trackParamsFrom(track: MusicTrack) {
  const audioUrl = selectAudioSource(track.variants);
  if (!audioUrl) return null;
  const variant = track.variants.find((v) => v.url === audioUrl) ?? track.variants[0];
  return {
    ...trackFieldsFrom(track),
    audioUrl,
    // The file's hash is what the server keeps a protected file behind.
    audioHash: variant?.hash,
    audioSize: variant?.size,
    audioMime: variant?.mimeType,
  };
}
