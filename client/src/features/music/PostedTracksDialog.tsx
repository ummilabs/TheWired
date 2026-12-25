import { useId, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import type { MusicTrack } from "@/types/music";
import { deleteReleases } from "./useDeleteMusic";

interface PostedTracksDialogProps {
  tracks: MusicTrack[];
  onKeep: () => void;
  onDeleted: () => void;
  onClose: () => void;
}

/**
 * Asked when a post is cancelled after some of its tracks went out. No note
 * names them, so nobody would come across them and their author would not
 * know they are still published.
 */
function PostedTracksDialogInner({ tracks, onKeep, onDeleted, onClose }: PostedTracksDialogProps) {
  // As they were when asked: each leaves the composer's list once it is deleted.
  const [asked] = useState(tracks);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bodyId = useId();
  const one = asked.length === 1;

  async function handleDelete() {
    setBusy(true);
    setError(null);
    try {
      await deleteReleases(asked);
      onDeleted();
    } catch (err) {
      console.error("[music] Delete failed:", err);
      setError(`Couldn't delete ${one ? "it" : "all of them"}. Try again in a moment.`);
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={busy ? () => {} : onClose} role="alertdialog" describedBy={bodyId}>
      <div className="w-full max-w-sm rounded-2xl card-glass p-6 shadow-2xl">
        <ModalTitle className="mb-2 text-base font-bold text-heading">
          {one ? `“${asked[0].title}” is already published` : `${asked.length} tracks are already published`}
        </ModalTitle>
        <p id={bodyId} className="text-sm text-soft">
          {one
            ? "The post it was for is not. Keep it for your next post, or delete it?"
            : "The post they were for is not. Keep them for your next post, or delete them?"}
        </p>
        {error && (
          <p role="alert" className="mt-3 text-xs text-red-400">
            {error}
          </p>
        )}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Back
          </Button>
          <button
            type="button"
            onClick={handleDelete}
            disabled={busy}
            aria-busy={busy}
            className="rounded-xl bg-red-500/15 px-4 py-2 text-sm font-semibold text-red-400 transition-colors hover:bg-red-500/25 disabled:opacity-50"
          >
            {busy ? "Deleting…" : one ? "Delete it" : "Delete them"}
          </button>
          <Button type="button" onClick={onKeep} disabled={busy}>
            Keep for next post
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export const PostedTracksDialog = withModalBoundary(PostedTracksDialogInner, "posted-tracks");
