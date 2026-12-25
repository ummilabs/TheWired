import { useState } from "react";
import { X, Search, Users, Share, ChevronLeft, Music, MessageSquare, FileText, Image, Hash } from "lucide-react";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { useAppSelector } from "@/store/hooks";
import { usePermissions } from "@/features/spaces/usePermissions";
import { offersPosting } from "@/features/spaces/postingLimits";
import type { Space, SpaceChannel, SpaceChannelType } from "@/types/space";

interface SpacePickerModalProps {
  open: boolean;
  onClose: () => void;
  onBack?: () => void;
  /** Reject to keep the picker open with the reason. */
  onSelect: (space: Space, channel: SpaceChannel) => void | Promise<void>;
  title?: string;
  /** Only show channels of these types. Shows every channel I can post in if omitted. */
  channelTypes?: SpaceChannelType[];
  /** Why a space can't be chosen, shown on its row; null when it can. */
  blockedReason?: (space: Space) => string | null;
}

function getChannelIcon(type: SpaceChannelType) {
  switch (type) {
    case "music": return <Music size={14} />;
    case "chat": return <MessageSquare size={14} />;
    case "articles": return <FileText size={14} />;
    case "media": return <Image size={14} />;
    default: return <Hash size={14} />;
  }
}

function SpaceRow({
  space,
  blocked,
  onSelect,
}: {
  space: Space;
  blocked?: string | null;
  onSelect: (space: Space) => void;
}) {
  return (
    <button
      onClick={() => onSelect(space)}
      disabled={!!blocked}
      className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors hover:bg-surface disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent"
    >
      {space.picture ? (
        <img
          src={space.picture}
          alt={space.name}
          className="h-8 w-8 rounded-lg object-cover"
        />
      ) : (
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-card">
          <Users size={14} className="text-muted" />
        </div>
      )}
      <div className="min-w-0 flex-1 text-left">
        <p className="truncate text-sm text-heading">{space.name}</p>
        <p className="truncate text-xs text-muted">
          {blocked ?? `${space.memberPubkeys.length} member${space.memberPubkeys.length !== 1 ? "s" : ""}`}
        </p>
      </div>
      {!blocked && <Share size={14} className="shrink-0 text-muted" />}
    </button>
  );
}

function ChannelRow({
  channel,
  onSelect,
}: {
  channel: SpaceChannel;
  onSelect: (channel: SpaceChannel) => void;
}) {
  return (
    <button
      onClick={() => onSelect(channel)}
      className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors hover:bg-surface"
    >
      <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-card text-muted">
        {getChannelIcon(channel.type)}
      </div>
      <div className="min-w-0 flex-1 text-left">
        <p className="truncate text-sm text-heading">{channel.label}</p>
        <p className="truncate text-xs text-muted">{channel.type}</p>
      </div>
    </button>
  );
}

function SpacePickerModalInner({
  open,
  onClose,
  onBack,
  onSelect,
  title = "Share to Space",
  channelTypes,
  blockedReason,
}: SpacePickerModalProps) {
  const spaces = useAppSelector((s) => s.spaces.list);
  const allChannels = useAppSelector((s) => s.spaces.channels);
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const [searchQuery, setSearchQuery] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedSpace, setSelectedSpace] = useState<Space | null>(null);
  const { rights } = usePermissions(selectedSpace?.id ?? null);

  // Only show read-write spaces the user can post to
  const writableSpaces = spaces.filter((s) => s.mode === "read-write");

  const filtered = searchQuery.trim()
    ? writableSpaces.filter((s) =>
        s.name.toLowerCase().includes(searchQuery.toLowerCase()),
      )
    : writableSpaces;

  // Channels of the selected space: the types asked for, then those I can post in
  const matchingChannels = selectedSpace
    ? (allChannels[selectedSpace.id] ?? []).filter((ch) => !channelTypes || channelTypes.includes(ch.type))
    : [];
  const knownAdmin = !rights && !!pubkey && !!selectedSpace?.adminPubkeys.includes(pubkey);
  const availableChannels = matchingChannels.filter((ch) => knownAdmin || offersPosting(rights, ch));

  const handleSpaceClick = (space: Space) => {
    setSelectedSpace(space);
    setSearchQuery("");
    setError(null);
  };

  const handleChannelSelect = async (channel: SpaceChannel) => {
    if (sending || !selectedSpace) return;
    setSending(true);
    setError(null);
    try {
      await onSelect(selectedSpace, channel);
      setSelectedSpace(null);
      onClose();
    } catch (err) {
      // Stay here, with the reason and the other channels to pick from.
      setError(err instanceof Error ? err.message : "Couldn't share it.");
    } finally {
      setSending(false);
    }
  };

  const handleClose = () => {
    setSelectedSpace(null);
    setSearchQuery("");
    setError(null);
    onClose();
  };

  const handleBack = () => {
    setSelectedSpace(null);
    setSearchQuery("");
    setError(null);
  };

  return (
    <Modal open={open} onClose={handleClose}>
      <div className="w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-2xl border border-border card-glass p-6 shadow-xl">
        <div className="mb-4 flex items-center justify-between">
          {selectedSpace ? (
            <div className="flex items-center gap-2">
              <button onClick={handleBack} className="text-soft hover:text-heading">
                <ChevronLeft size={18} />
              </button>
              <ModalTitle className="text-lg font-semibold text-heading">
                {selectedSpace.name}
              </ModalTitle>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              {onBack && (
                <button onClick={onBack} className="text-soft hover:text-heading">
                  <ChevronLeft size={18} />
                </button>
              )}
              <ModalTitle className="text-lg font-semibold text-heading">{title}</ModalTitle>
            </div>
          )}
          <button onClick={handleClose} className="text-soft hover:text-heading">
            <X size={18} />
          </button>
        </div>

        {sending && (
          <div className="mb-2 flex items-center gap-2 text-xs text-soft">
            <div className="h-3 w-3 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            Sharing...
          </div>
        )}
        {error && (
          <p role="alert" className="mb-2 text-xs text-red-400">
            {error}
          </p>
        )}

        {selectedSpace ? (
          /* Step 2: Channel selection */
          <>
            <p className="mb-3 text-xs text-muted">Select a channel</p>
            <div className="max-h-72 overflow-y-auto">
              {availableChannels.length === 0 ? (
                <p className="py-4 text-center text-sm text-soft">
                  {matchingChannels.length > 0
                    ? "You can't post in the matching channels of this space."
                    : "No matching channels in this space."}
                </p>
              ) : (
                availableChannels.map((channel) => (
                  <ChannelRow
                    key={channel.id}
                    channel={channel}
                    onSelect={handleChannelSelect}
                  />
                ))
              )}
            </div>
          </>
        ) : (
          /* Step 1: Space selection */
          <>
            {writableSpaces.length > 5 && (
              <div className="relative mb-3">
                <Search
                  size={14}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-muted"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search spaces..."
                  className="w-full rounded-xl border border-border bg-field pl-9 pr-3 py-2 text-sm text-heading placeholder-muted outline-none focus:border-primary/30"
                  autoFocus
                />
              </div>
            )}

            <div className="max-h-72 overflow-y-auto">
              {filtered.length === 0 ? (
                <p className="py-4 text-center text-sm text-soft">
                  {writableSpaces.length === 0
                    ? "No writable spaces. Join or create a space first."
                    : "No spaces match your search."}
                </p>
              ) : (
                filtered.map((space) => (
                  <SpaceRow
                    key={space.id}
                    space={space}
                    blocked={blockedReason?.(space)}
                    onSelect={handleSpaceClick}
                  />
                ))
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

export const SpacePickerModal = withModalBoundary(SpacePickerModalInner, "space-picker");
