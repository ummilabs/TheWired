import { useCallback, useEffect, useMemo, useState } from "react";
import { Bookmark } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { EmbeddedNote } from "@/components/content/EmbeddedNote";
import { MentionLink } from "@/components/content/MentionLink";
import { ItemBoundary } from "@/components/ui/ErrorBoundary";
import { Spinner } from "@/components/ui/Spinner";
import { VirtualFeed, type VirtualFeedRange } from "@/components/virtual/VirtualFeed";
import { ChipRow, type ChipOption } from "@/features/discover/components/ChipRow";
import { ArticleCard } from "@/features/longform/ArticleCard";
import { parseLongFormEvent } from "@/features/longform/useLongForm";
import { useEngagementRange } from "@/features/profile/engagementCollector";
import { ProfileNoteCard } from "@/features/profile/NoteCard";
import type { FeedVirtualProps } from "@/features/profile/ProfilePage";
import { useRetainedState } from "@/hooks/useRetainedState";
import { PROFILE_RELAYS } from "@/lib/nostr/constants";
import { cn } from "@/lib/utils";
import { EVENT_KINDS } from "@/types/nostr";
import { SaveIcon } from "./SaveControls";
import { isMusicKind, refOfKey, type SavedKey } from "./savedList";
import { refreshSaved, useSaved, type SavedState } from "./savedStore";
import { useSavedEvent, useSavedRelays } from "./useSavedEvent";
import { useSaveToggle } from "./useSaveToggle";

type Filter = "all" | "reads" | "notes";
const FILTERS: ChipOption<Filter>[] = [
  { value: "all", label: "All" },
  { value: "reads", label: "Reads" },
  { value: "notes", label: "Notes" },
];
const EMPTY: Record<Filter, string> = {
  all: "Nothing saved yet",
  reads: "No articles saved yet",
  notes: "No notes saved yet",
};

const isArticle = (key: SavedKey) => key.startsWith(`a:${EVENT_KINDS.LONG_FORM}:`);
const rowKey = (key: SavedKey) => key;

/** What `rows` were made from. */
interface Shown extends Pick<SavedState, "items" | "pending"> {
  rows: readonly SavedKey[];
  /** Taken off while the tab was open. */
  kept: ReadonlySet<SavedKey>;
}

/**
 * The rows to show, newest first. While the tab is open the list only grows
 * at the top: a row that is taken off here, with its button or in the menu of
 * its card, keeps its place, so that nothing moves under the pointer and it
 * can be saved again.
 */
function useRows({ items, pending }: SavedState): readonly SavedKey[] {
  const [shown, setShown] = useState<Shown>({ items: null, pending: new Map(), rows: [], kept: new Set() });
  if (shown.items === items && shown.pending === pending) return shown.rows;

  const takenOff = [...pending].flatMap(([key, on]) => (on ? [] : [key]));
  const kept = new Set([...shown.kept, ...takenOff]);
  let { rows } = shown;
  if (shown.items !== items) {
    const listed = items?.map((item) => item.key);
    // No list: the account was left, and with it every row.
    rows = listed
      ? [
          ...listed.filter((key) => !shown.rows.includes(key)),
          ...shown.rows.filter((key) => listed.includes(key) || kept.has(key)),
        ]
      : [];
  }
  setShown({ items, pending, rows, kept });
  return rows;
}

/** The signed-in person's saved notes and articles, on their own profile. */
export function SavedTab({ virtual }: { virtual: FeedVirtualProps }) {
  const saved = useSaved();
  const { items, reading, problem } = saved;
  useEffect(() => void refreshSaved(), []);
  const rows = useRows(saved);
  const [filter, setFilter] = useRetainedState<Filter>("saved:filter", "all");
  const shown = useMemo(
    () => (filter === "all" ? rows : rows.filter((key) => isArticle(key) === (filter === "reads"))),
    [rows, filter],
  );

  const relays = useSavedRelays();
  const renderRow = useCallback((key: SavedKey) => <SavedRow savedKey={key} relays={relays} />, [relays]);
  const listKey = `${virtual.listKey}:${filter}`;
  const showEngagement = useEngagementRange(PROFILE_RELAYS, listKey);
  const handleRange = ({ startIndex, endIndex }: VirtualFeedRange) =>
    showEngagement(
      shown.slice(startIndex, endIndex + 1).flatMap((key) => (key.startsWith("e:") ? [key.slice(2)] : [])),
      startIndex,
    );

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <ChipRow options={FILTERS} value={filter} onSelect={setFilter} label="Show" />
        <p className="text-xs text-muted">Only you can see what you save here.</p>
      </div>
      {problem && (
        <p role="alert" className="mb-4 text-xs text-red-400">
          {problem} <Retry onClick={refreshSaved} />
        </p>
      )}
      {shown.length > 0 ? (
        <VirtualFeed
          handleRef={virtual.feedRef}
          items={shown}
          itemKey={rowKey}
          renderItem={renderRow}
          scrollParent={virtual.scrollParent}
          listKey={listKey}
          heightScope="saved"
          estimatedItemHeight={200}
          gap={12}
          initialAnchor={virtual.initialAnchor}
          onRangeChange={handleRange}
        />
      ) : problem ? null : items && !reading ? (
        <div className="flex flex-col items-center gap-3 py-12 text-center">
          <Bookmark size={32} className="text-faint" />
          <p className="text-sm text-muted">{EMPTY[filter]}</p>
          <p className="text-xs text-muted">
            Save a note from its share menu, or an article from the top of its page, to find it here later.
          </p>
        </div>
      ) : (
        // Until the relays have answered, an empty list may only be an old copy.
        <div className="flex justify-center py-8">
          <Spinner size="md" />
        </div>
      )}
    </>
  );
}

function Retry({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="font-medium text-primary hover:underline">
      Retry
    </button>
  );
}

function SavedRow({ savedKey, relays }: { savedKey: SavedKey; relays: string[] }) {
  const { saved, isPublic, change, reason, toggle } = useSaveToggle(savedKey, true);
  const label = saved ? "Remove from saved" : "Save again";
  return (
    <div data-feed-anchor={savedKey} className="flex items-start gap-2">
      <div className={cn("min-w-0 flex-1", !saved && "opacity-50")}>
        <ItemBoundary id={savedKey} label="saved-item" noun="saved item">
          <SavedCard savedKey={savedKey} relays={relays} />
        </ItemBoundary>
        {(reason || isPublic) && (
          <p role={reason ? "alert" : undefined} className={cn("mt-1 text-xs", reason ? "text-red-400" : "text-muted")}>
            {reason ?? "Another app saved this publicly: everybody can see that you did."}
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={toggle}
        title={label}
        aria-label={label}
        className="rounded-lg p-2 text-muted transition-colors hover:bg-surface-hover hover:text-heading"
      >
        <SaveIcon saved={saved} change={change} size={16} />
      </button>
    </div>
  );
}

function SavedCard({ savedKey, relays }: { savedKey: SavedKey; relays: string[] }) {
  const ref = refOfKey(savedKey);
  // Another client's: music is looked up in the music library's own way.
  if (ref.type === "address" && isMusicKind(ref.kind)) return <EmbeddedNote addrRef={ref} />;
  return <SavedEvent savedKey={savedKey} relays={relays} />;
}

function SavedEvent({ savedKey, relays }: { savedKey: SavedKey; relays: string[] }) {
  const navigate = useNavigate();
  const { event, notFound, retry } = useSavedEvent(savedKey, relays);

  if (notFound) {
    return (
      // Late, because the last answer can arrive a moment before the event is shown.
      <p className="animate-fade-in rounded-xl border border-border p-5 text-sm text-muted" style={{ animationDelay: "0.4s" }}>
        This {isArticle(savedKey) ? "article" : "note"} could not be found. It may have been deleted, or its relay did
        not answer. <Retry onClick={retry} />
      </p>
    );
  }
  if (!event) return <div className="h-24 animate-pulse rounded-xl bg-surface" />;

  switch (event.kind) {
    case EVENT_KINDS.LONG_FORM:
      return (
        <ArticleCard article={parseLongFormEvent(event)} onClick={() => navigate(`/article/${event.id}`)}>
          {/* The card does not say whose it is: elsewhere the page does. */}
          <p className="mt-1 text-xs text-muted">
            By <MentionLink pubkey={event.pubkey} />
          </p>
        </ArticleCard>
      );
    case EVENT_KINDS.SHORT_TEXT:
    case EVENT_KINDS.POLL:
      return (
        <ProfileNoteCard
          item={{ event, repostedEventId: null, reposterPubkey: null }}
          showThreadContext
          animate={false}
        />
      );
    default:
      return <EmbeddedNote idRef={event} />;
  }
}
