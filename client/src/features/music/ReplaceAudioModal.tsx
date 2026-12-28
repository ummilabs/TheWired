import { useState, useRef } from "react";
import { X, Upload, Music, FileAudio, ChevronLeft } from "lucide-react";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { store } from "@/store";
import { useAppSelector } from "@/store/hooks";
import { uploadAudio } from "@/lib/api/music";
import { spacePublishRelaysForAll } from "./spacePublish";
import { signAndPublish } from "@/lib/nostr/publish";
import { buildTrackVersion, editAuthorFor, trackFieldsFrom } from "./sharedKey/releaseEdit";
import { projectRefFor } from "./releaseListing";
import { selectAudioSource } from "./trackParser";
import { readAudioMetadata } from "./trackFileParser";
import { isTagReaderLoadError } from "./tagReaderError";
import { TagReaderNotice } from "./TagReaderNotice";
import type { MusicTrack } from "@/types/music";

const ALLOWED_AUDIO_TYPES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/ogg",
  "audio/flac",
  "audio/wav",
  "audio/x-wav",
  "audio/aac",
  "audio/mp4",
  "audio/webm",
]);

interface ReplaceAudioModalProps {
  track: MusicTrack;
  onClose: () => void;
  onBack?: () => void;
}

function formatDuration(seconds?: number): string {
  if (!seconds || !isFinite(seconds)) return "--:--";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function getFilenameFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const segments = pathname.split("/");
    return decodeURIComponent(segments[segments.length - 1] || "audio file");
  } catch {
    return "audio file";
  }
}

function formatMime(mime?: string): string {
  if (!mime) return "Unknown";
  const map: Record<string, string> = {
    "audio/mpeg": "MP3",
    "audio/mp3": "MP3",
    "audio/ogg": "OGG",
    "audio/flac": "FLAC",
    "audio/wav": "WAV",
    "audio/x-wav": "WAV",
    "audio/aac": "AAC",
    "audio/mp4": "M4A",
    "audio/webm": "WebM",
  };
  return map[mime] ?? mime;
}

function ReplaceAudioModalInner({ track, onClose, onBack }: ReplaceAudioModalProps) {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [newDuration, setNewDuration] = useState<number | undefined>(undefined);
  const [revisionSummary, setRevisionSummary] = useState("");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The new file's length was not read because the reader did not load. */
  const [tagsUnread, setTagsUnread] = useState(false);
  const [readingTags, setReadingTags] = useState(false);
  const audioInputRef = useRef<HTMLInputElement>(null);

  const currentUrl = selectAudioSource(track.variants);
  const currentFilename = currentUrl ? getFilenameFromUrl(currentUrl) : "Unknown";
  const currentMime = track.variants[0]?.mimeType;

  const handleAudioChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    if (file && !ALLOWED_AUDIO_TYPES.has(file.type)) {
      setError("Invalid audio format. Supported: MP3, OGG, FLAC, WAV, AAC, M4A, WebM");
      setAudioFile(null);
      e.target.value = "";
      return;
    }
    setError(null);
    setAudioFile(file);
    setTagsUnread(false);
    setNewDuration(undefined);

    if (file) await readLength(file);
  };

  /** Read the new file's length. Also the notice's "Try again". */
  const readLength = async (file: File) => {
    setReadingTags(true);
    try {
      const meta = await readAudioMetadata(file);
      setTagsUnread(false);
      if (meta.duration) {
        setNewDuration(meta.duration);
      }
    } catch (err) {
      if (!isTagReaderLoadError(err)) throw err;
      setTagsUnread(true);
    } finally {
      setReadingTags(false);
    }
  };

  const handleSubmit = async () => {
    if (!audioFile || !pubkey) return;
    setError(null);
    setUploading(true);

    try {
      // A shared track's audio is uploaded AS its project key: the backend
      // gates a blob by its uploader, so a human-signed upload under a
      // project-signed private track would be public by URL.
      const author = await editAuthorFor(track, pubkey);
      const auth = { signer: author.signer };

      // Upload the new audio file
      const audioResult = await uploadAudio(audioFile, {
        title: track.title,
        artist: track.artist,
      }, auth);

      // The same release with another file: its scope, members, listing and
      // everything else are republished as they were.
      const unsigned = await buildTrackVersion(author, track, {
        ...trackFieldsFrom(track),
        albumRef: projectRefFor(track, track.albumRef, store.getState().music.albums),
        duration: newDuration ?? audioResult.duration ?? track.duration,
        audioUrl: audioResult.url,
        audioHash: audioResult.sha256,
        audioSize: audioResult.size,
        audioMime: audioResult.mimeType,
        revisionSummary: revisionSummary || undefined,
      });

      const targetRelays =
        track.visibility === "space" ? await spacePublishRelaysForAll(track.spaceIds) : undefined;
      await signAndPublish(unsigned, targetRelays, auth);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to replace audio");
    } finally {
      setUploading(false);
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
            <ModalTitle className="text-lg font-semibold text-heading">Replace Audio</ModalTitle>
          </div>
          <button onClick={onClose} className="text-soft hover:text-heading">
            <X size={18} />
          </button>
        </div>

        <div className="space-y-4">
          {/* Current audio info */}
          <div className="rounded-xl border border-border bg-surface/50 p-3">
            <p className="mb-2 text-xs font-medium text-soft">Current Audio</p>
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-card">
                <FileAudio size={18} className="text-muted" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-heading">{currentFilename}</p>
                <div className="flex items-center gap-2 text-xs text-muted">
                  <span>{formatMime(currentMime)}</span>
                  <span className="text-border">|</span>
                  <span>{formatDuration(track.duration)}</span>
                </div>
              </div>
            </div>
          </div>

          {/* New audio file picker */}
          <div>
            <label className="mb-1 block text-xs font-medium text-soft">
              New Audio File *
            </label>
            <input
              ref={audioInputRef}
              type="file"
              accept=".mp3,.ogg,.flac,.wav,.aac,.m4a,.webm,.mpeg"
              className="hidden"
              onChange={handleAudioChange}
            />
            <button
              onClick={() => audioInputRef.current?.click()}
              className="flex w-full items-center gap-2 rounded-xl border border-dashed border-border px-4 py-3 text-sm text-soft transition-colors hover:border-primary/40 hover:text-heading"
            >
              {audioFile ? (
                <>
                  <Music size={16} />
                  <span className="truncate">{audioFile.name}</span>
                  {newDuration && (
                    <span className="ml-auto shrink-0 text-xs text-muted">
                      {formatDuration(newDuration)}
                    </span>
                  )}
                </>
              ) : (
                <>
                  <Upload size={16} />
                  <span>Choose replacement audio file</span>
                </>
              )}
            </button>
            {tagsUnread && audioFile && (
              <TagReaderNotice onRetry={() => void readLength(audioFile)} retrying={readingTags}>
                The new file's length couldn't be read, so the track may keep its old one. Check your connection and
                try again, or reload the app if it keeps failing.
              </TagReaderNotice>
            )}
          </div>

          {/* Revision summary (Phase 2 prep) */}
          <div>
            <label className="mb-1 block text-xs font-medium text-soft">
              What changed? <span className="text-muted">(optional)</span>
            </label>
            <input
              type="text"
              value={revisionSummary}
              onChange={(e) => setRevisionSummary(e.target.value)}
              className="w-full rounded-xl border border-border bg-field px-3 py-1.5 text-sm text-heading outline-none focus:border-primary/30"
              placeholder="e.g., Remastered mix, fixed intro timing..."
            />
          </div>

          {/* Duration change notice */}
          {audioFile && newDuration && track.duration && Math.abs(newDuration - track.duration) > 1 && (
            <div className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-400">
              Duration will change from {formatDuration(track.duration)} to {formatDuration(newDuration)}
            </div>
          )}

          {error && <p className="text-xs text-red-400">{error}</p>}

          <button
            onClick={handleSubmit}
            disabled={!audioFile || uploading}
            className="w-full rounded-xl bg-primary py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 press-effect disabled:opacity-50"
          >
            {uploading ? "Uploading & Replacing..." : "Replace Audio"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export const ReplaceAudioModal = withModalBoundary(ReplaceAudioModalInner, "replace-audio");
