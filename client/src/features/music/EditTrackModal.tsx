import { useState, useRef, useMemo } from "react";
import { X } from "lucide-react";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { useAppSelector } from "@/store/hooks";
import { uploadCoverArt } from "@/lib/api/music";
import { CatalogToggle } from "./CatalogToggle";
import { signAndPublish } from "@/lib/nostr/publish";
import { spacePublishRelaysForAll } from "./spacePublish";
import { isSharedRelease } from "./sharedKey/members";
import { useIsMine } from "./sharedKey/ownership";
import {
  buildTrackVersion,
  collaboratorsOf,
  editAuthorFor,
  editedArtists,
  editedSpaces,
  membersWithCollaborators,
  trackParamsFrom,
} from "./sharedKey/releaseEdit";
import { FeaturedArtistsInput } from "./FeaturedArtistsInput";
import { HashtagInput } from "./HashtagInput";
import { GenrePicker } from "./GenrePicker";
import { VisibilityPicker, SHARED_VISIBILITIES } from "./VisibilityPicker";
import { ExportToggle } from "./ExportToggle";
import { keepOnlyHere } from "./drafts";
import { deleteWiderCopies } from "./releaseDeletion";
import { PROJECT_NOT_NAMED, mayName, projectRefFor } from "./releaseListing";
import { takeOffProject } from "./projectTracks";
import { useProfile } from "@/features/profile/useProfile";
import type { MusicTrack } from "@/types/music";
import type { MusicVisibility } from "@/types/music";

interface EditTrackModalProps {
  track: MusicTrack;
  onClose: () => void;
}

function EditTrackModalInner({ track, onClose }: EditTrackModalProps) {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const allAlbums = useAppSelector((s) => s.music.albums);
  const isMine = useIsMine();
  // A shared track is edited as its project key: it may only scope to public /
  // private and sit in that key's own projects.
  const shared = isSharedRelease(track) || (isMine(track.pubkey) && track.pubkey !== pubkey);
  const albumAuthor = isMine(track.pubkey) ? track.pubkey : pubkey;
  const userAlbums = useMemo(() => {
    if (!albumAuthor) return [];
    return Object.values(allAlbums).filter((a) => a.pubkey === albumAuthor);
  }, [allAlbums, albumAuthor]);
  const [title, setTitle] = useState(track.title);
  // Don't pre-fill hex pubkeys in the artist input — the profile name
  // will be used as fallback on submit via the prevention logic.
  const [artist, setArtist] = useState(
    /^[0-9a-f]{64}$/i.test(track.artist) ? "" : track.artist,
  );
  const [genre, setGenre] = useState(track.genre ?? "");
  const [hashtags, setHashtags] = useState<string[]>(track.hashtags);
  const [albumRef, setAlbumRef] = useState(track.albumRef ?? "");
  const [iAmArtist, setIAmArtist] = useState(
    track.artistPubkeys.includes(pubkey!) ||
    (track.artistPubkeys.length === 0 && track.artist === pubkey),
  );
  const [artistPubkeys, setArtistPubkeys] = useState<string[]>(
    track.artistPubkeys.filter((pk) => pk !== pubkey),
  );
  const [featuredArtists, setFeaturedArtists] = useState<string[]>(track.featuredArtists);
  const [visibility, setVisibility] = useState<MusicVisibility>(track.visibility);
  const [spaceId, setSpaceId] = useState(track.spaceId ?? "");
  const [channelId, setChannelId] = useState(track.channelId ?? "");
  const [collaborators, setCollaborators] = useState<string[]>(() => collaboratorsOf(track));
  const [takeOff, setTakeOff] = useState(true);
  const [allowExport, setAllowExport] = useState(!track.sharingDisabled);
  const [inCatalog, setInCatalog] = useState(track.inCatalog);
  const { profile: myProfile } = useProfile(pubkey);
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [revisionSummary, setRevisionSummary] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const coverInputRef = useRef<HTMLInputElement>(null);

  const spaceIds = editedSpaces(track, visibility, spaceId);
  const audience = { visibility, spaceIds };
  const namedProject = projectRefFor(audience, albumRef, allAlbums);
  // Projects of mine that list the track, and are for more people than it is
  // for with this change. Their list says that the track exists.
  const widerProjects = Object.values(allAlbums).filter(
    (a) => a.trackRefs.includes(track.addressableId) && isMine(a.pubkey) && mayName(a, track) && !mayName(a, audience),
  );

  const handleSubmit = async () => {
    if (!pubkey || !title.trim()) return;
    setError(null);
    setSubmitting(true);

    try {
      const author = await editAuthorFor(track, pubkey);
      const auth = { signer: author.signer };
      const current = trackParamsFrom(track);
      if (!current) {
        setError("Could not resolve audio URL from track");
        setSubmitting(false);
        return;
      }

      // Upload new cover if provided, otherwise keep existing
      const imageUrl = coverFile ? (await uploadCoverArt(coverFile, auth)).url : track.imageUrl;

      const artists = editedArtists(track.artistPubkeys, pubkey, iAmArtist, artistPubkeys);

      // Everything the form doesn't show (the address, the audio and its hash,
      // the license, members with other roles) is republished as it was.
      const unsigned = await buildTrackVersion(author, track, {
        ...current,
        title,
        artist: artist || myProfile?.display_name || myProfile?.name || pubkey,
        genre: genre || undefined,
        hashtags: hashtags.length > 0 ? hashtags : undefined,
        imageUrl,
        albumRef: namedProject,
        artistPubkeys: artists.length > 0 ? artists : undefined,
        featuredArtists: featuredArtists.length > 0 ? featuredArtists : undefined,
        visibility,
        spaceIds,
        channelId: visibility === "space" && channelId ? channelId : undefined,
        revisionSummary: revisionSummary.trim() || undefined,
        sharingDisabled: !allowExport,
        inCatalog,
        members:
          visibility === "private" ? membersWithCollaborators(current.members, collaborators) : current.members,
      });

      // Before the track changes: a project that can't be saved then stops the
      // edit, and saving again picks up where this left off.
      if (takeOff && author.pubkey === track.pubkey) {
        for (const project of widerProjects) await takeOffProject(project, track.addressableId);
      }

      if (visibility === "local") {
        await keepOnlyHere([unsigned], author);
      } else {
        const targetRelays =
          visibility === "space" ? await spacePublishRelaysForAll(spaceIds) : undefined;
        await signAndPublish(unsigned, targetRelays, auth);
        if (author.pubkey === track.pubkey) void deleteWiderCopies([track], audience, auth).catch(() => {});
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save changes");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open={true} onClose={onClose}>
      <div className="w-full max-w-md max-h-[90vh] rounded-2xl border border-border card-glass shadow-xl flex flex-col">
        <div className="shrink-0 flex items-center justify-between p-6 pb-0 mb-4">
          <ModalTitle className="text-lg font-semibold text-heading">Edit Track</ModalTitle>
          <button onClick={onClose} className="text-soft hover:text-heading">
            <X size={18} />
          </button>
        </div>

        <div className="space-y-3 overflow-y-auto px-6 pb-6">
          <div>
            <label className="mb-1 block text-xs font-medium text-soft">Title *</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full rounded-xl border border-border bg-field px-3 py-1.5 text-sm text-heading outline-none focus:border-primary/30"
              placeholder="Track title"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-soft">Artist</label>
            <input
              type="text"
              value={artist}
              onChange={(e) => setArtist(e.target.value)}
              className="w-full rounded-xl border border-border bg-field px-3 py-1.5 text-sm text-heading outline-none focus:border-primary/30"
              placeholder="Artist name"
            />
          </div>

          {/* Artist identity */}
          <label className="flex items-center gap-2 text-xs text-soft">
            <input
              type="checkbox"
              checked={iAmArtist}
              onChange={(e) => setIAmArtist(e.target.checked)}
              className="h-4 w-4 rounded border-2 border-border bg-field checked:bg-primary checked:border-primary accent-purple-400"
            />
            I am the artist
          </label>

          {!iAmArtist && (
            <FeaturedArtistsInput
              value={artistPubkeys}
              onChange={setArtistPubkeys}
              label="Artist Identity (npub)"
              placeholder="Paste artist npub or hex pubkey..."
            />
          )}

          <GenrePicker value={genre} onChange={setGenre} />

          <HashtagInput value={hashtags} onChange={setHashtags} />

          {/* Album */}
          <div>
            <label className="mb-1 block text-xs font-medium text-soft">Album</label>
            <select
              value={albumRef}
              onChange={(e) => setAlbumRef(e.target.value)}
              className="w-full rounded-xl border border-border bg-field px-3 py-1.5 text-sm text-heading outline-none focus:border-primary/30"
            >
              <option value="">None (single)</option>
              {userAlbums.map((a) => (
                <option key={a.addressableId} value={a.addressableId}>
                  {a.title}
                </option>
              ))}
            </select>
            {albumRef && !namedProject && (
              <p role="status" className="mt-1 text-[10px] leading-snug text-muted">{PROJECT_NOT_NAMED}</p>
            )}
          </div>

          {/* Featured Artists */}
          <FeaturedArtistsInput value={featuredArtists} onChange={setFeaturedArtists} />

          {/* Visibility */}
          <VisibilityPicker
            value={visibility}
            onChange={setVisibility}
            spaceId={spaceId}
            onSpaceIdChange={setSpaceId}
            channelId={channelId}
            onChannelIdChange={setChannelId}
            options={shared ? SHARED_VISIBILITIES : undefined}
            published={isMine(track.pubkey) && track.visibility !== "local"}
          />
          {widerProjects.length > 0 && (
            <label className="flex items-center gap-2 text-xs text-soft">
              <input
                type="checkbox"
                checked={takeOff}
                onChange={(e) => setTakeOff(e.target.checked)}
                className="h-4 w-4 rounded border-2 border-border bg-field checked:bg-primary checked:border-primary accent-purple-400"
              />
              {widerProjects.length === 1
                ? `Take it off “${widerProjects[0].title}”, which is for more people`
                : `Take it off ${widerProjects.length} projects that are for more people`}
            </label>
          )}

          {/* Collaborators (for private visibility) */}
          {visibility === "private" && (
            <FeaturedArtistsInput
              value={collaborators}
              onChange={setCollaborators}
              label="Collaborators (can view this private track)"
              placeholder="Paste collaborator npub or hex pubkey..."
            />
          )}

          {/* Export policy */}
          <ExportToggle value={allowExport} onChange={setAllowExport} />

          {/* Catalog listing (tracks only; albums never carry it) */}
          <CatalogToggle value={inCatalog} onChange={setInCatalog} />

          {/* Cover art */}
          <div>
            <label className="mb-1 block text-xs font-medium text-soft">Cover Art</label>
            <input
              ref={coverInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => setCoverFile(e.target.files?.[0] ?? null)}
            />
            <button
              onClick={() => coverInputRef.current?.click()}
              className="text-xs text-soft hover:text-heading"
            >
              {coverFile
                ? coverFile.name
                : track.imageUrl
                  ? "Replace cover image"
                  : "Choose image (optional)"}
            </button>
          </div>

          {/* Revision summary */}
          <div>
            <label className="mb-1 block text-xs font-medium text-soft">
              What changed? <span className="text-muted">(optional)</span>
            </label>
            <input
              type="text"
              value={revisionSummary}
              onChange={(e) => setRevisionSummary(e.target.value)}
              className="w-full rounded-xl border border-border bg-field px-3 py-1.5 text-sm text-heading outline-none focus:border-primary/30"
              placeholder="e.g. Fixed vocal mix, updated cover art..."
              maxLength={200}
            />
          </div>

          {error && <p className="text-xs text-red-400">{error}</p>}

          <button
            onClick={handleSubmit}
            disabled={!title.trim() || submitting || (visibility === "space" && !spaceId)}
            className="w-full rounded-xl bg-primary py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 press-effect disabled:opacity-50"
          >
            {submitting
              ? "Saving..."
              : visibility === "local"
                ? "Save Locally"
                : "Save Changes"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export const EditTrackModal = withModalBoundary(EditTrackModalInner, "edit-track");
