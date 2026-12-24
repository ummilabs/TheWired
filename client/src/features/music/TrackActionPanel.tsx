import { useState, useCallback, useRef, useEffect, type RefObject } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "motion/react";
import type { MusicTrack } from "@/types/music";
import { useAppSelector, useAppDispatch } from "@/store/hooks";
import { useLibrary } from "./useLibrary";
import { useDeleteMusic } from "./useDeleteMusic";
import { useDownload } from "./useDownload";
import { buildMusicLink } from "./musicLinks";
import { copyToClipboard } from "@/lib/clipboard";
import { addToQueue, insertNextInQueue, setActiveDetailId } from "@/store/slices/musicSlice";
import { selectFeatureEnabled, FEATURE_MUSIC_INSIGHTS } from "@/store/slices/featuresSlice";
import { fetchAudioFile } from "./audioAddress";
import { signAndPublish } from "@/lib/nostr/publish";
import { sendDM } from "@/features/dm/dmService";
import { buildNaddrReference } from "@/lib/nostr/naddrEncode";
import { republishTime } from "./accessGrant";
import { releaseShareBlockReason } from "./musicChannelPost";
import { shareChannelTypes, shareReleaseToSpace } from "./shareRelease";
import { signerForRelease } from "./sharedKey/ownership";
import { NO_PROJECT_KEY_MESSAGE } from "./sharedKey/releaseEdit";
import type { Space, SpaceChannel } from "@/types/space";

import { PanelHeader } from "./panel/PanelHeader";
import { ActionsTab } from "./panel/ActionsTab";
import { NotesTab } from "./panel/NotesTab";
import { AudioTab } from "./panel/AudioTab";
import { HistoryTab } from "./panel/HistoryTab";

import { ReplaceAudioModal } from "./ReplaceAudioModal";
import { MoveTrackModal } from "./MoveTrackModal";
import { AddToFolderModal } from "./AddToFolderModal";
import { RecipientPickerModal } from "@/components/sharing/RecipientPickerModal";
import { SpacePickerModal } from "@/components/sharing/SpacePickerModal";
import { MusicPostModal } from "./MusicPostModal";
import { useProfileShowcase } from "@/features/profile/useProfileShowcase";
import { buildRepost } from "@/lib/nostr/eventBuilder";
import { isGatedTags } from "@/lib/nostr/gatedTargets";
import { getTrackImage } from "./trackImage";
import { useResolvedArtist } from "./useResolvedArtist";
import { isNoteVisibleTo } from "./releaseAccess";
import { useArtistZap } from "./ArtistZapButton";
import { publishDraft } from "./drafts";

type TabId = "actions" | "notes" | "audio" | "history";

interface TrackActionPanelProps {
  track: MusicTrack;
  isOwner: boolean;
  isLocal: boolean;
  open: boolean;
  onClose: () => void;
  onEdit: () => void;
  anchorRef?: RefObject<HTMLButtonElement | null>;
}

function getExtFromMime(mime?: string): string {
  if (!mime) return "mp3";
  const map: Record<string, string> = {
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/ogg": "ogg",
    "audio/flac": "flac",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/aac": "aac",
    "audio/mp4": "m4a",
    "audio/webm": "webm",
  };
  return map[mime] ?? "mp3";
}

function useFlash(duration = 1800): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const trigger = useCallback(() => {
    setOn(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setOn(false), duration);
  }, [duration]);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  return [on, trigger];
}

export function TrackActionPanel({
  track,
  isOwner,
  isLocal,
  open,
  onClose,
  onEdit,
  anchorRef: _anchorRef,
}: TrackActionPanelProps) {
  const dispatch = useAppDispatch();
  const insightsEnabled = useAppSelector(selectFeatureEnabled(FEATURE_MUSIC_INSIGHTS));
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const isCollaborator = !!pubkey && (
    track.featuredArtists.includes(pubkey) || track.collaborators.includes(pubkey)
  );
  const canManage = isOwner || isCollaborator;
  const annotationCount = useAppSelector((s) => {
    const anns = s.music.annotations[track.addressableId];
    if (!anns) return 0;
    return anns.filter((a) => isNoteVisibleTo(a, pubkey)).length;
  });
  const { saveTrack, unsaveTrack, isTrackSaved, favoriteTrack, unfavoriteTrack, isTrackFavorited } = useLibrary();
  const { deleteTrack, deleting, deleteError } = useDeleteMusic();
  const { downloadTrack, removeDownload, isDownloaded, downloading, error: downloadError } = useDownload();

  const saved = !isLocal && isTrackSaved(track.addressableId);
  const favorited = !isLocal && isTrackFavorited(track.addressableId);
  const downloaded = isDownloaded(track.addressableId);
  const isDownloading = downloading === track.addressableId;
  const sharingDisabled = !!track.sharingDisabled;
  const inCatalog = track.inCatalog !== false;
  const resolvedArtist = useResolvedArtist(track.artist, track.artistPubkeys);
  // Tip the artist(s), or fall back to the uploader for name-only tracks. Hidden
  // for your own / local-only tracks (no point tipping yourself).
  const artistZap = useArtistZap(track);

  // Tab state
  const [activeTab, setActiveTab] = useState<TabId>("actions");

  // Modal state
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [replaceAudioOpen, setReplaceAudioOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const [dmPickerOpen, setDmPickerOpen] = useState(false);
  const [spacePickerOpen, setSpacePickerOpen] = useState(false);
  const [policyChange, setPolicyChange] = useState<"sharing" | "catalog" | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  // Flash states for async actions
  const [dmSentFlash, triggerDmSent] = useFlash();
  const [spaceSharedFlash, triggerSpaceShared] = useFlash();
  const [showcaseFlash, triggerShowcase] = useFlash();
  const [repostFlash, triggerRepost] = useFlash();
  const [exportedFlash, triggerExported] = useFlash();
  const [postModalOpen, setPostModalOpen] = useState(false);

  // Profile showcase (picks)
  const { addItem: addShowcaseItem, removeItem: removeShowcaseItem, isInShowcase } = useProfileShowcase(pubkey ?? null);
  const trackInShowcase = isInShowcase(track.addressableId);

  const anyModalOpen = replaceAudioOpen || moveOpen || folderOpen || dmPickerOpen || spacePickerOpen || postModalOpen;

  const albums = useAppSelector((s) => s.music.albums);
  const originalEvent = useAppSelector((s) => s.events.entities[track.eventId]);

  const isPublic = track.visibility === "public";

  const handleRepost = async () => {
    // A repost embeds the whole event in a public kind:6 — never for a gated release.
    if (!pubkey || !originalEvent || isGatedTags(originalEvent.tags)) return;
    try {
      const unsigned = buildRepost(
        pubkey,
        { id: originalEvent.id, pubkey: originalEvent.pubkey },
        JSON.stringify(originalEvent),
      );
      await signAndPublish(unsigned);
      triggerRepost();
    } catch {
      // Best-effort
    }
  };

  const panelRef = useRef<HTMLDivElement>(null);

  // Escape key — skip when a sub-modal is open (modal handles its own escape)
  useEffect(() => {
    if (!open || anyModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose, anyModalOpen]);

  // Reset tab + confirm state when panel opens
  useEffect(() => {
    if (open) {
      setActiveTab("actions");
      setConfirmDelete(false);
    }
  }, [open]);

  // ── Handlers ──

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      const blob = await fetchAudioFile(track);
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `${resolvedArtist} - ${track.title}.${getExtFromMime(track.variants[0]?.mimeType)}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
      triggerExported();
    } catch (err) {
      setExportError(err instanceof Error ? err.message : "Couldn't export the file.");
    } finally {
      setExporting(false);
    }
  };

  const handleCopyLink = () => {
    copyToClipboard(buildMusicLink(track.addressableId));
  };

  const handleSendToDM = async (recipientPubkey: string) => {
    const content = buildNaddrReference(track.addressableId);
    await sendDM(recipientPubkey, content);
    triggerDmSent();
  };

  const handleShareToSpace = async (space: Space, channel: SpaceChannel) => {
    await shareReleaseToSpace({ kind: "track", track }, space, channel);
    triggerSpaceShared();
  };

  const handlePlayNext = () => {
    dispatch(insertNextInQueue(track.addressableId));
  };

  const handleAddToQueue = () => {
    dispatch(addToQueue(track.addressableId));
  };

  /**
   * Publish the track again with one of its policy tags changed. The signed
   * event is copied, not rebuilt: the file's hash and size, the `h` tags and
   * the encrypted content of a private track stay as they are.
   */
  const changePolicy = async (tag: "sharing" | "catalog", value: string | null) => {
    setPolicyChange(tag);
    setPolicyError(null);
    try {
      if (!originalEvent) throw new Error("This track isn't loaded yet. Try again in a moment.");
      const author = await signerForRelease(track.pubkey);
      if (!author) throw new Error(NO_PROJECT_KEY_MESSAGE);
      const tags = originalEvent.tags.filter((t) => t[0] !== tag);
      if (value) tags.push([tag, value]);
      await signAndPublish(
        {
          pubkey: author.pubkey,
          kind: originalEvent.kind,
          created_at: republishTime(originalEvent),
          tags,
          content: originalEvent.content,
        },
        undefined,
        { signer: author.signer },
      );
    } catch (err) {
      setPolicyError(err instanceof Error ? err.message : "Couldn't change it.");
    } finally {
      setPolicyChange(null);
    }
  };

  const handlePublish = async () => {
    setPublishing(true);
    setPolicyError(null);
    try {
      await publishDraft(track);
      onClose();
    } catch (err) {
      setPolicyError(err instanceof Error ? err.message : "Couldn't publish it.");
    } finally {
      setPublishing(false);
    }
  };

  const handleSaveToggle = () => {
    if (saved) unsaveTrack(track.addressableId);
    else saveTrack(track.addressableId);
  };

  const handleFavoriteToggle = () => {
    if (favorited) unfavoriteTrack(track.addressableId);
    else favoriteTrack(track.addressableId);
  };

  const handleShowcaseToggle = async () => {
    if (trackInShowcase) {
      await removeShowcaseItem(track.addressableId);
    } else {
      await addShowcaseItem({ type: "track", addressableId: track.addressableId });
    }
    triggerShowcase();
  };

  const handleDelete = async () => {
    if (!(await deleteTrack(track))) return;
    setConfirmDelete(false);
    onClose();
  };

  // ── Tab definitions ──

  const tabs: { id: TabId; label: string; badge?: number; show: boolean }[] = [
    { id: "actions", label: "Actions", show: true },
    { id: "notes", label: "Notes", badge: annotationCount > 0 ? annotationCount : undefined, show: true },
    { id: "audio", label: "Audio", show: true },
    { id: "history", label: "History", show: canManage },
  ];

  const visibleTabs = tabs.filter((t) => t.show);

  // ── Render ──

  const panelContent = (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
          onClick={(e) => { e.stopPropagation(); if (!anyModalOpen) onClose(); }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <motion.div
            ref={panelRef}
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            transition={{ type: "spring", duration: 0.25, bounce: 0.1 }}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            className="flex w-[480px] max-h-[80vh] flex-col rounded-2xl border border-border/60 card-glass shadow-2xl"
          >
            {/* Header */}
            <PanelHeader track={track} onClose={onClose} />

            {/* Tab bar */}
            <div className="flex border-b border-border/40 px-2">
              {visibleTabs.map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative px-3 py-2 text-xs font-medium transition-colors ${
                    activeTab === tab.id
                      ? "text-heading"
                      : "text-muted hover:text-soft"
                  }`}
                >
                  {tab.label}
                  {tab.badge !== undefined && (
                    <span className="ml-1 rounded-full bg-primary/15 px-1.5 py-0.5 text-[9px] font-semibold text-primary">
                      {tab.badge}
                    </span>
                  )}
                  {activeTab === tab.id && (
                    <span className="absolute bottom-0 left-1/2 h-0.5 w-6 -translate-x-1/2 rounded-full bg-primary" />
                  )}
                </button>
              ))}
            </div>

            {/* Tab content */}
            <div className="flex-1 overflow-y-auto">
              {activeTab === "actions" && (
                <ActionsTab
                  isOwner={isOwner}
                  isCollaborator={isCollaborator}
                  isLocal={isLocal}
                  isPublic={isPublic}
                  saved={saved}
                  favorited={favorited}
                  downloaded={downloaded}
                  isDownloading={isDownloading}
                  sharingDisabled={sharingDisabled}
                  inCatalog={inCatalog}
                  policyChange={policyChange}
                  policyError={policyError}
                  exporting={exporting}
                  exportedFlash={exportedFlash}
                  fileError={downloadError ?? exportError}
                  publishing={publishing}
                  deleting={deleting}
                  deleteError={deleteError}
                  confirmDelete={confirmDelete}
                  dmSentFlash={dmSentFlash}
                  spaceSharedFlash={spaceSharedFlash}
                  onPlayNext={handlePlayNext}
                  onAddToQueue={handleAddToQueue}
                  onSaveToggle={handleSaveToggle}
                  onFavoriteToggle={handleFavoriteToggle}
                  onAddToFolder={() => setFolderOpen(true)}
                  onCopyLink={handleCopyLink}
                  onSendToDM={() => setDmPickerOpen(true)}
                  onShareToSpace={track.visibility !== "private" ? () => setSpacePickerOpen(true) : undefined}
                  onEditTrack={() => { onClose(); onEdit(); }}
                  onMove={() => setMoveOpen(true)}
                  onToggleSharing={() => changePolicy("sharing", sharingDisabled ? null : "disabled")}
                  onToggleListing={() => changePolicy("catalog", inCatalog ? "none" : null)}
                  onPublish={handlePublish}
                  onInsights={
                    insightsEnabled
                      ? () => {
                          onClose();
                          dispatch(setActiveDetailId({ view: "insights", id: track.addressableId }));
                        }
                      : undefined
                  }
                  onDownload={() => downloadTrack(track)}
                  onRemoveDownload={() => removeDownload(track.addressableId)}
                  onExport={handleExport}
                  onDeleteStart={() => setConfirmDelete(true)}
                  onDeleteConfirm={handleDelete}
                  onShowcaseToggle={pubkey && (isPublic || trackInShowcase) ? handleShowcaseToggle : undefined}
                  inShowcase={trackInShowcase}
                  showcaseFlash={showcaseFlash}
                  onRepost={!isLocal && originalEvent ? handleRepost : undefined}
                  repostFlash={repostFlash}
                  onPostWithNote={!isLocal ? () => setPostModalOpen(true) : undefined}
                  onZapArtist={!isOwner && !isLocal ? artistZap.onZap : undefined}
                  zapArtistLabel={artistZap.label}
                />
              )}
              {activeTab === "notes" && (
                <NotesTab
                  targetRef={track.addressableId}
                  targetName={track.title}
                  ownerPubkey={track.pubkey}
                />
              )}
              {activeTab === "audio" && (
                <AudioTab
                  track={track}
                  isOwner={isOwner}
                  isCollaborator={isCollaborator}
                  onReplaceAudio={() => setReplaceAudioOpen(true)}
                  onExport={handleExport}
                  exporting={exporting}
                  exportError={exportError}
                />
              )}
              {activeTab === "history" && canManage && (
                <HistoryTab addressableId={track.addressableId} />
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  return (
    <>
      {createPortal(panelContent, document.body)}

      {/* Artist picker for multi-artist tracks */}
      {artistZap.picker}

      {/* Modals rendered outside the panel */}
      {replaceAudioOpen && (
        <ReplaceAudioModal
          track={track}
          onClose={() => setReplaceAudioOpen(false)}
          onBack={() => setReplaceAudioOpen(false)}
        />
      )}
      {moveOpen && (
        <MoveTrackModal
          track={track}
          onClose={() => setMoveOpen(false)}
          onBack={() => setMoveOpen(false)}
        />
      )}
      {folderOpen && (
        <AddToFolderModal
          open={folderOpen}
          onClose={() => setFolderOpen(false)}
          onBack={() => setFolderOpen(false)}
          itemAddrId={track.addressableId}
        />
      )}
      {dmPickerOpen && (
        <RecipientPickerModal
          open={dmPickerOpen}
          onClose={() => setDmPickerOpen(false)}
          onBack={() => setDmPickerOpen(false)}
          onSelect={handleSendToDM}
        />
      )}
      {spacePickerOpen && (
        <SpacePickerModal
          open={spacePickerOpen}
          onClose={() => setSpacePickerOpen(false)}
          onBack={() => setSpacePickerOpen(false)}
          onSelect={handleShareToSpace}
          channelTypes={shareChannelTypes(track.visibility)}
          blockedReason={(space) => releaseShareBlockReason(track, space.id)}
        />
      )}
      {postModalOpen && (
        <MusicPostModal
          open={postModalOpen}
          onClose={() => setPostModalOpen(false)}
          target={{
            addressableId: track.addressableId,
            eventId: track.eventId,
            pubkey: track.pubkey,
            title: track.title,
            artist: resolvedArtist,
            imageUrl: getTrackImage(track, albums),
            kind: "track",
            visibility: track.visibility,
          }}
        />
      )}
    </>
  );
}
