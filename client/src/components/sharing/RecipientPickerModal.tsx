import { useState } from "react";
import { X, Search, Send, ChevronLeft, Users } from "lucide-react";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { Avatar } from "@/components/ui/Avatar";
import { useAppSelector } from "@/store/hooks";
import { roomTitle, type DMContact } from "@/store/slices/dmSlice";
import { notePerson } from "@/lib/nostr/dmPlacement";
import { useUserSearch } from "@/features/search/useUserSearch";
import { useProfile } from "@/features/profile/useProfile";

interface RecipientPickerModalProps {
  open: boolean;
  onClose: () => void;
  onBack?: () => void;
  onSelect: (pubkey: string) => void;
  title?: string;
}

function ContactRow({
  pubkey,
  room,
  onSelect,
}: {
  pubkey: string;
  /** Set when the row is a room and `pubkey` its id. */
  room?: DMContact;
  onSelect: (pubkey: string, room?: DMContact) => void;
}) {
  const { profile } = useProfile(room ? null : pubkey);
  const name = room ? roomTitle(room) : profile?.display_name || profile?.name || pubkey.slice(0, 12) + "...";

  return (
    <button
      onClick={() => onSelect(pubkey, room)}
      className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors hover:bg-surface"
    >
      {room ? (
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
          <Users size={14} />
        </div>
      ) : (
        <Avatar src={profile?.picture} alt={name} size="sm" />
      )}
      <div className="min-w-0 flex-1 text-left">
        <p className="truncate text-sm text-heading">{name}</p>
        {!room && <p className="truncate text-xs text-muted">{pubkey.slice(0, 16)}...</p>}
      </div>
      <Send size={14} className="shrink-0 text-muted" />
    </button>
  );
}

function RecipientPickerModalInner({
  open,
  onClose,
  onBack,
  onSelect,
  title = "Send to DM",
}: RecipientPickerModalProps) {
  const dmContacts = useAppSelector((s) => s.dm.contacts);
  const friends = useAppSelector((s) =>
    s.friendRequests.requests
      .filter((r) => r.status === "accepted")
      .map((r) => r.pubkey),
  );
  const { query, setQuery, results, isSearching } = useUserSearch();
  const [sending, setSending] = useState(false);

  const handleSelect = async (pubkey: string, room?: DMContact) => {
    if (sending) return;
    setSending(true);
    if (!room) notePerson(pubkey);
    try {
      await onSelect(pubkey);
      onClose();
    } catch {
      // Let caller handle errors
    } finally {
      setSending(false);
    }
  };

  // DM conversations, then the friends without one
  const chats = new Set(dmContacts.filter((c) => !c.isRoom).map((c) => c.pubkey));
  const rows: { pubkey: string; room?: DMContact }[] = [
    ...dmContacts.map((c) => ({ pubkey: c.pubkey, room: c.isRoom ? c : undefined })),
    ...[...new Set(friends)].filter((pk) => !chats.has(pk)).map((pubkey) => ({ pubkey })),
  ];

  const showSearchResults = query.trim().length > 0;

  return (
    <Modal open={open} onClose={onClose}>
      <div className="w-full max-w-sm max-h-[90vh] overflow-y-auto rounded-2xl border border-border card-glass p-6 shadow-xl">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            {onBack && (
              <button onClick={onBack} className="text-soft hover:text-heading">
                <ChevronLeft size={18} />
              </button>
            )}
            <ModalTitle className="text-lg font-semibold text-heading">{title}</ModalTitle>
          </div>
          <button onClick={onClose} className="text-soft hover:text-heading">
            <X size={18} />
          </button>
        </div>

        {/* Search input */}
        <div className="relative mb-3">
          <Search
            size={14}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-muted"
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by name or npub..."
            className="w-full rounded-xl border border-border bg-field pl-9 pr-3 py-2 text-sm text-heading placeholder-muted outline-none focus:border-primary/30"
            autoFocus
          />
        </div>

        {sending && (
          <div className="mb-2 flex items-center gap-2 text-xs text-soft">
            <div className="h-3 w-3 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            Sending...
          </div>
        )}

        <div className="max-h-72 overflow-y-auto">
          {showSearchResults ? (
            <>
              {results.length === 0 && !isSearching && (
                <p className="py-4 text-center text-sm text-soft">
                  No users found
                </p>
              )}
              {isSearching && results.length === 0 && (
                <p className="py-4 text-center text-sm text-soft">
                  Searching...
                </p>
              )}
              {results.map((r) => (
                <ContactRow
                  key={r.pubkey}
                  pubkey={r.pubkey}
                  onSelect={handleSelect}
                />
              ))}
            </>
          ) : (
            <>
              {rows.length === 0 ? (
                <p className="py-4 text-center text-sm text-soft">
                  No contacts yet. Search for a user above.
                </p>
              ) : (
                <>
                  <p className="mb-1 px-1 label-caps">
                    Recent
                  </p>
                  {rows.map(({ pubkey, room }) => (
                    <ContactRow
                      key={room ? `room:${pubkey}` : pubkey}
                      pubkey={pubkey}
                      room={room}
                      onSelect={handleSelect}
                    />
                  ))}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

export const RecipientPickerModal = withModalBoundary(RecipientPickerModalInner, "recipient-picker");
