import { useState, useMemo } from "react";
import { X, ChevronLeft } from "lucide-react";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { useAppSelector } from "@/store/hooks";
import { signAndPublish } from "@/lib/nostr/publish";
import { spacePublishRelaysForAll } from "./spacePublish";
import { isSharedRelease } from "./sharedKey/members";
import { signerForRelease, useIsMine, type ReleaseSigner } from "./sharedKey/ownership";
import {
  albumParamsFrom,
  buildAlbumVersion,
  buildTrackVersion,
  editAuthorFor,
  joinedMembers,
  trackParamsFrom,
} from "./sharedKey/releaseEdit";
import { mayName, projectRefFor } from "./releaseListing";
import { useResolvedArtist } from "./useResolvedArtist";
import type { MusicAlbum, MusicTrack } from "@/types/music";
import type { UnsignedEvent } from "@/types/nostr";

interface MoveTrackModalProps {
  track: MusicTrack;
  onClose: () => void;
  onBack?: () => void;
}

/** Send a new version of `item` to where `item` already is. */
async function publish(author: ReleaseSigner, item: MusicTrack | MusicAlbum, unsigned: UnsignedEvent): Promise<void> {
  const relays = item.visibility === "space" ? await spacePublishRelaysForAll(item.spaceIds) : undefined;
  await signAndPublish(unsigned, relays, { signer: author.signer });
}

function MoveTrackModalInner({ track, onClose, onBack }: MoveTrackModalProps) {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const albums = useAppSelector((s) => s.music.albums);
  const isMine = useIsMine();
  // A shared track moves only between its own project key's projects.
  const shared = isSharedRelease(track) || (isMine(track.pubkey) && track.pubkey !== pubkey);

  // Own albums (shared ones whose key I hold included) + albums where user is
  // a featured collaborator
  const availableAlbums = useMemo(() => {
    if (!pubkey) return [];
    if (shared) return Object.values(albums).filter((a) => a.pubkey === track.pubkey);
    return Object.values(albums).filter(
      (a) => isMine(a.pubkey) || a.featuredArtists.includes(pubkey),
    );
  }, [albums, pubkey, shared, track.pubkey, isMine]);

  const resolvedArtist = useResolvedArtist(track.artist, track.artistPubkeys);
  const [targetAlbumId, setTargetAlbumId] = useState<string>("");
  const [revisionSummary, setRevisionSummary] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentAlbum = track.albumRef ? albums[track.albumRef] : null;
  const currentAlbumTitle = currentAlbum?.title ?? null;

  // Prevent no-op moves
  const isSameAlbum =
    (!targetAlbumId && !track.albumRef) ||
    targetAlbumId === track.albumRef;

  const target = targetAlbumId ? albums[targetAlbumId] : undefined;
  // The project's track list goes where the project goes.
  const blocked = !!target && !mayName(target, track);

  const handleMove = async () => {
    if (!pubkey || blocked) return;
    setSubmitting(true);
    setError(null);

    try {
      const current = trackParamsFrom(track);
      if (!current) throw new Error("Could not resolve audio URL");
      const targetAuthor = target ? await signerForRelease(target.pubkey) : null;
      if (target?.visibility === "private" && !targetAuthor) {
        throw new Error("Only the owner of a private project can add tracks to it.");
      }

      // 1. The track, as its own author when that's me or a shared-project key
      //    I hold. Whoever may open the project may open its tracks; an owner
      //    holds the project's key, which is no key to a track of my own.
      const author = await editAuthorFor(track, pubkey);
      const viewers = target?.members?.map((m) =>
        m.role === "owner" && target.pubkey !== track.pubkey ? { ...m, role: "collaborator" as const } : m,
      );
      await publish(author, track, await buildTrackVersion(author, track, {
        ...current,
        albumRef: projectRefFor(track, targetAlbumId || undefined, albums),
        revisionSummary: revisionSummary || undefined,
        members: track.visibility === "public" ? current.members : joinedMembers(current.members, viewers),
      }));

      // 2. Take it out of the project it was in, if that is mine to republish
      const source = track.albumRef ? albums[track.albumRef] : undefined;
      const sourceAuthor = source ? await signerForRelease(source.pubkey) : null;
      if (source && sourceAuthor) {
        await publish(sourceAuthor, source, await buildAlbumVersion(sourceAuthor, source, {
          ...albumParamsFrom(source),
          trackRefs: source.trackRefs.filter((r) => r !== track.addressableId),
        }));
      }

      // 3. Add it to the target. A held shared project signs as its key.
      if (target) {
        const as = targetAuthor ?? { pubkey: target.pubkey };
        await publish(as, target, await buildAlbumVersion(as, target, {
          ...albumParamsFrom(target),
          trackRefs: [...target.trackRefs.filter((r) => r !== track.addressableId), track.addressableId],
        }));
      }

      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to move track");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open={true} onClose={onClose}>
      <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl border border-border card-glass p-6 shadow-xl">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            {onBack && (
              <button onClick={onBack} className="text-soft hover:text-heading">
                <ChevronLeft size={18} />
              </button>
            )}
            <ModalTitle className="text-lg font-semibold text-heading">Move Track</ModalTitle>
          </div>
          <button onClick={onClose} className="text-soft hover:text-heading">
            <X size={18} />
          </button>
        </div>

        <div className="space-y-3">
          {/* Track being moved */}
          <div className="rounded-xl border border-border bg-surface px-3 py-2">
            <p className="text-sm font-medium text-heading">{track.title}</p>
            <p className="text-xs text-muted">{resolvedArtist}</p>
          </div>

          {/* Current location */}
          <div>
            <label className="mb-1 block text-xs font-medium text-soft">
              Current location
            </label>
            <p className="text-sm text-heading">
              {currentAlbumTitle
                ? `Currently in: ${currentAlbumTitle}`
                : "Not in any project"}
            </p>
          </div>

          {/* Target album dropdown */}
          <div>
            <label className="mb-1 block text-xs font-medium text-soft">
              Move to
            </label>
            <select
              value={targetAlbumId}
              onChange={(e) => setTargetAlbumId(e.target.value)}
              className="w-full rounded-xl border border-border bg-field px-3 py-1.5 text-sm text-heading outline-none focus:border-primary/30"
            >
              <option value="">None (single)</option>
              {availableAlbums.map((a) => (
                <option key={a.addressableId} value={a.addressableId}>
                  {a.title}
                  {!isMine(a.pubkey) ? " (collaboration)" : ""}
                </option>
              ))}
            </select>
            {blocked && (
              <p role="status" className="mt-1 text-[11px] leading-snug text-amber-400">
                This track is for fewer people than that project, so the project can't list it. Change the track's
                visibility first.
              </p>
            )}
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
              placeholder="e.g. Moved to final album"
            />
          </div>

          {error && <p className="text-xs text-red-400">{error}</p>}

          <button
            onClick={handleMove}
            disabled={isSameAlbum || blocked || submitting}
            className="w-full rounded-xl bg-primary py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 press-effect disabled:opacity-50"
          >
            {submitting ? "Moving..." : "Move Track"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export const MoveTrackModal = withModalBoundary(MoveTrackModalInner, "move-track");
