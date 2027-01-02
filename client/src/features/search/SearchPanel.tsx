import { useState, useRef, useEffect, useLayoutEffect, useCallback, type ReactNode, type RefObject } from "react";
import {
  Search,
  X,
  User,
  Hash,
  Link2,
  AtSign,
  Calendar,
  Clock,
  Trash2,
  Users,
} from "lucide-react";
import { Avatar } from "@/components/ui/Avatar";
import { TimeAgo } from "@/components/ui/TimeAgo";
import { Spinner } from "@/components/ui/Spinner";
import { ItemBoundary } from "@/components/ui/ErrorBoundary";
import { useProfile } from "@/features/profile/useProfile";
import { formatAgo, formatRelativeVerbose } from "@/hooks/useRelativeTime";
import { useAppSelector } from "@/store/hooks";
import { roomTitle, type DMContact } from "@/store/slices/dmSlice";
import { getDisplayName } from "@/features/dm/dmUtils";
import { cn } from "@/lib/utils";
import { isInputMethodKey } from "@/components/content/useListKeys";
import {
  useMessageSearch,
  withoutFilter,
  type FilterName,
  type SearchMode,
  type MessageSearchResult,
} from "./useMessageSearch";
import type { SpaceChannel } from "@/types/space";

// ── Props ──

interface SearchPanelProps {
  mode: SearchMode;
  spaceId?: string | null;
  channels?: SpaceChannel[];
  /** DM: null = search all conversations, string = specific conversation */
  partnerPubkey?: string | null;
  /**
   * "popover" (default): a box in a header, with the answers in a panel that
   * hangs below it and closes on a click elsewhere. "inline": the search fills
   * the column it is in and stays until it is closed.
   */
  layout?: "popover" | "inline";
  onClose: () => void;
  onJumpToMessage?: (result: MessageSearchResult) => void;
  /** All conversations: one was picked by the name of its person or room. */
  onOpenConversation?: (id: string) => void;
}

/** The popover's width where there is room for it, and its distance to the edge. */
const POPOVER_WIDTH = 380;
const POPOVER_MARGIN = 8;

const WAITING_FOR: Record<FilterName, string> = {
  from: "Type a name, an npub, or “me”",
  mentions: "Type a name, an npub, or “me”",
  in: "Type the name of a channel",
  has: "Type link, image, video or file",
  before: "Type a date, such as 2026-01-31 or yesterday",
  after: "Type a date, such as 2026-01-31 or yesterday",
};

function unknownText({ name, value }: { name: FilterName; value: string }): string {
  switch (name) {
    case "from":
    case "mentions":
      return `Nobody called “${value}” is known here`;
    case "in":
      return `There is no channel called “${value}”`;
    case "has":
      return `“${value}” is not one of link, image, video or file`;
    default:
      return `“${value}” is not a date`;
  }
}

// ── Helpers ──

/**
 * How wide a panel may be that hangs from the right edge of `ref`: up to where
 * the pane around it cuts it off. Narrow windows and open side panels leave
 * less than its full width.
 */
function usePopoverWidth(ref: RefObject<HTMLElement | null>, active: boolean): number {
  const [width, setWidth] = useState(POPOVER_WIDTH);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    let pane = el.parentElement;
    while (pane && getComputedStyle(pane).overflowX === "visible") pane = pane.parentElement;
    const measure = () => {
      const left = pane ? pane.getBoundingClientRect().left : 0;
      const room = el.getBoundingClientRect().right - left - POPOVER_MARGIN;
      if (room > 0) setWidth(Math.min(POPOVER_WIDTH, room));
    };
    measure();
    if (!pane || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [ref, active]);
  return width;
}

/** `lead` is how much of the text stays in front of the match. */
function getSnippet(content: string, query: string, maxLen = 120, lead = 40): string {
  if (!query || content.length <= maxLen) return content.slice(0, maxLen);
  const idx = content.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return content.slice(0, maxLen) + "…";
  const start = Math.max(0, idx - lead);
  const end = Math.min(content.length, idx + query.length + 80);
  let snippet = content.slice(start, end);
  if (start > 0) snippet = "…" + snippet;
  if (end < content.length) snippet += "…";
  return snippet;
}

function highlightMatch(text: string, query: string): ReactNode {
  if (!query) return text;
  const lower = text.toLowerCase();
  const qLower = query.toLowerCase();
  const idx = lower.indexOf(qLower);
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded-sm bg-primary/25 text-heading px-0.5">
        {text.slice(idx, idx + query.length)}
      </mark>
      {text.slice(idx + query.length)}
    </>
  );
}

// ── Sub-components ──

function ResultItem({
  result,
  textQuery,
  mode,
  onClick,
}: {
  result: MessageSearchResult;
  textQuery: string;
  mode: SearchMode;
  onClick: () => void;
}) {
  const { profile } = useProfile(result.authorPubkey);
  const name =
    profile?.display_name || profile?.name || result.authorPubkey.slice(0, 8) + "…";
  const snippet = getSnippet(result.content, textQuery);

  return (
    <button
      onClick={onClick}
      className="group flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-surface-hover"
    >
      <Avatar src={profile?.picture} alt={name} size="xs" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[11px]">
          <span className="font-semibold text-heading truncate">{name}</span>
          {mode === "space" && result.channelLabel && (
            <>
              <span className="text-faint">·</span>
              <span className="text-muted">#{result.channelLabel}</span>
            </>
          )}
          <span className="ml-auto shrink-0 text-faint">
            <TimeAgo at={result.timestamp} format={formatRelativeVerbose} />
          </span>
        </div>
        <p className="mt-0.5 text-xs text-soft leading-relaxed line-clamp-2 break-words">
          {highlightMatch(snippet, textQuery)}
        </p>
      </div>
    </button>
  );
}

function ConversationAvatar({ room, picture, name }: { room: boolean; picture?: string; name: string }) {
  return room ? (
    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
      <Users size={12} />
    </span>
  ) : (
    <Avatar src={picture} alt={name} size="xs" />
  );
}

/** A conversation found by its name. */
function ConversationItem({ contact, onClick }: { contact: DMContact; onClick: () => void }) {
  const isRoom = !!contact.isRoom;
  const { profile } = useProfile(isRoom ? null : contact.pubkey);
  const name = isRoom ? roomTitle(contact) : getDisplayName(profile, contact.pubkey);
  return (
    <button
      onClick={onClick}
      className="flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-surface-hover"
    >
      <ConversationAvatar room={isRoom} picture={profile?.picture} name={name} />
      <span className="min-w-0 flex-1 truncate text-xs font-medium text-heading">{name}</span>
    </button>
  );
}

/** A hit among all conversations: it is called by its conversation, and its line says who wrote it. */
function ConversationHit({
  result,
  conversation,
  textQuery,
  onClick,
}: {
  result: MessageSearchResult;
  conversation: string;
  textQuery: string;
  onClick: () => void;
}) {
  const me = useAppSelector((s) => s.identity.pubkey);
  const contact = useAppSelector((s) => s.dm.contacts.find((c) => c.pubkey === conversation));
  const isRoom = !!contact?.isRoom;
  const { profile } = useProfile(isRoom ? null : conversation);
  const { profile: author } = useProfile(isRoom ? result.authorPubkey : null);
  const name = contact?.isRoom ? roomTitle(contact) : getDisplayName(profile, conversation);
  const writer =
    result.authorPubkey === me ? "You" : isRoom ? getDisplayName(author, result.authorPubkey) : null;

  return (
    <button
      onClick={onClick}
      className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-surface-hover"
    >
      <ConversationAvatar room={isRoom} picture={profile?.picture} name={name} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[11px]">
          <span className="min-w-0 truncate font-semibold text-heading">{name}</span>
          <span className="ml-auto shrink-0 text-faint">
            <TimeAgo at={result.timestamp} format={formatAgo} />
          </span>
        </div>
        <p className="mt-0.5 line-clamp-2 break-words text-xs leading-relaxed text-soft">
          {writer && <span className="text-muted">{writer}: </span>}
          {/* Two short lines: the match has to come early to be on them. */}
          {highlightMatch(getSnippet(result.content, textQuery, 50, 15), textQuery)}
        </p>
      </div>
    </button>
  );
}

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-faint">{children}</div>
  );
}

interface FilterSuggestionProps {
  icon: ReactNode;
  label: string;
  hint: string;
  /** The hint goes below the label, where both do not fit on a line. */
  stacked: boolean;
  onClick: () => void;
}

function FilterSuggestion({ icon, label, hint, stacked, onClick }: FilterSuggestionProps) {
  return (
    <button
      onClick={onClick}
      className="flex w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-surface-hover"
    >
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-surface text-muted">
        {icon}
      </span>
      <span className={cn("flex min-w-0", stacked ? "flex-col" : "items-baseline gap-1.5")}>
        <span className="truncate text-xs font-medium text-heading">{label}</span>
        <span className="truncate text-[11px] text-faint">{hint}</span>
      </span>
    </button>
  );
}

// ── Main Component ──

export function SearchPanel({
  mode,
  spaceId,
  channels,
  partnerPubkey,
  layout = "popover",
  onClose,
  onJumpToMessage,
  onOpenConversation,
}: SearchPanelProps) {
  const inline = layout === "inline";
  const everywhere = mode === "dm" && !partnerPubkey;
  const {
    query,
    setQuery,
    parsed,
    results,
    conversations,
    resultCount,
    isSearching,
    history,
    addToHistory,
    removeFromHistory,
    clearHistory,
  } = useMessageSearch({ mode, spaceId, channels, partnerPubkey });

  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [showDropdown, setShowDropdown] = useState(true);

  // Auto-focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const popoverWidth = usePopoverWidth(containerRef, !inline);

  // A popover closes on a click outside. A search that fills its column stays,
  // so that one hit after another can be looked at.
  useEffect(() => {
    if (inline) return;
    function handleClick(e: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        onClose();
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [onClose, inline]);

  // Close on Escape. A search that stays open hears only its own: elsewhere
  // the key is meant for a dialog or for the conversation.
  useEffect(() => {
    const where: HTMLElement | Document | null = inline ? containerRef.current : document;
    const handleKey = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key === "Escape" && !isInputMethodKey(e)) onClose();
    };
    where?.addEventListener("keydown", handleKey);
    return () => where?.removeEventListener("keydown", handleKey);
  }, [onClose, inline]);

  const insertFilter = useCallback(
    (prefix: string) => {
      setQuery((prev) => {
        const trimmed = prev.trimEnd();
        return trimmed ? `${trimmed} ${prefix}:` : `${prefix}:`;
      });
      inputRef.current?.focus();
    },
    [setQuery],
  );

  const handleSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (query.trim()) {
        addToHistory(query.trim());
      }
    },
    [query, addToHistory],
  );

  const handleResultClick = useCallback(
    (result: MessageSearchResult) => {
      addToHistory(query.trim());
      onJumpToMessage?.(result);
    },
    [query, addToHistory, onJumpToMessage],
  );

  const handleHistoryClick = useCallback(
    (q: string) => {
      setQuery(q);
      inputRef.current?.focus();
    },
    [setQuery],
  );

  // Active filters, for the chips
  const activeFilters: { key: string; label: string; raw: string }[] = [];
  if (parsed) {
    if (parsed.fromRaw)
      activeFilters.push({ key: "from", label: "from", raw: parsed.fromRaw });
    if (parsed.channelRaw)
      activeFilters.push({ key: "in", label: "in", raw: parsed.channelRaw });
    if (parsed.has)
      activeFilters.push({ key: "has", label: "has", raw: parsed.has });
    if (parsed.mentionsRaw)
      activeFilters.push({ key: "mentions", label: "mentions", raw: parsed.mentionsRaw });
    if (parsed.before)
      activeFilters.push({ key: "before", label: "before", raw: new Date(parsed.before * 1000).toLocaleDateString() });
    if (parsed.after)
      activeFilters.push({ key: "after", label: "after", raw: new Date(parsed.after * 1000).toLocaleDateString() });
  }

  const removeFilter = useCallback(
    (key: string) => {
      setQuery((prev) => withoutFilter(prev, key));
      inputRef.current?.focus();
    },
    [setQuery],
  );

  // Only `from:` so far: nothing to search for yet.
  const waitingFor =
    parsed?.incomplete && !parsed.text && activeFilters.length === 0 ? WAITING_FOR[parsed.incomplete] : null;
  const showAnswers = parsed !== null && !waitingFor;
  const nothingFound = !isSearching && results.length === 0 && conversations.length === 0;

  return (
    <div
      ref={containerRef}
      className={inline ? "flex min-h-0 flex-1 flex-col" : "relative"}
    >
      {/* Inline search input */}
      <form onSubmit={handleSubmit} className={cn("flex items-center gap-2", inline && "gap-1 border-b border-border px-2 py-2")}>
        <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg bg-field ring-1 ring-border px-2.5 py-1.5 transition-all focus-within:ring-primary/30 focus-within:shadow-[0_0_12px_var(--focus-glow-color)]">
          <Search size={13} className="shrink-0 text-muted" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setShowDropdown(true);
            }}
            onFocus={() => setShowDropdown(true)}
            placeholder={
              everywhere ? "Search people and messages…" : mode === "space" ? "Search messages…" : "Search conversation…"
            }
            className={cn(inline ? "w-full" : "w-44", "min-w-0 bg-transparent text-xs text-heading placeholder-muted outline-none")}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="shrink-0 text-muted hover:text-heading transition-colors"
              title="Clear"
            >
              <X size={11} />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="shrink-0 rounded-md p-1 text-muted hover:text-heading hover:bg-surface-hover transition-colors"
          title="Close search"
        >
          <X size={14} />
        </button>
      </form>

      {/* Answers, or what can be asked */}
      {(inline || showDropdown) && (
        <div
          data-testid="search-body"
          className={
            inline
              ? "min-h-0 flex-1 overflow-y-auto"
              : "absolute right-0 top-full z-50 mt-1.5 overflow-hidden rounded-xl border border-border-light bg-panel shadow-xl shadow-black/40"
          }
          style={inline ? undefined : { width: popoverWidth }}
        >
          {/* Active filter chips */}
          {activeFilters.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-2">
              {activeFilters.map((f) => (
                <span
                  key={f.key}
                  className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary"
                >
                  <span className="text-primary/60 light:text-primary-soft">{f.label}:</span>
                  <span className="truncate">{f.raw}</span>
                  <button
                    onClick={() => removeFilter(f.key)}
                    title="Remove filter"
                    className="ml-0.5 shrink-0 rounded-sm p-0.5 hover:bg-primary/20 transition-colors"
                  >
                    <X size={9} />
                  </button>
                </span>
              ))}
            </div>
          )}

          {!showAnswers ? (
            <>
              {waitingFor && (
                <p className="border-b border-border px-3 py-2 text-[11px] text-muted">{waitingFor}</p>
              )}
              {/* Filter suggestions */}
              <div className="border-b border-border py-1">
                <SectionTitle>Filters</SectionTitle>
                <FilterSuggestion
                  stacked={inline}
                  icon={<User size={13} />}
                  label="From a specific user"
                  hint="from: name, npub or me"
                  onClick={() => insertFilter("from")}
                />
                {mode === "space" && (
                  <FilterSuggestion
                    stacked={inline}
                    icon={<Hash size={13} />}
                    label="In a specific channel"
                    hint="in: channel"
                    onClick={() => insertFilter("in")}
                  />
                )}
                <FilterSuggestion
                  stacked={inline}
                  icon={<Link2 size={13} />}
                  label="Contains a type of content"
                  hint="has: link, image, video, file"
                  onClick={() => insertFilter("has")}
                />
                {mode === "space" && (
                  <FilterSuggestion
                    stacked={inline}
                    icon={<AtSign size={13} />}
                    label="Mentions a specific user"
                    hint="mentions: name, npub or me"
                    onClick={() => insertFilter("mentions")}
                  />
                )}
                <FilterSuggestion
                  stacked={inline}
                  icon={<Calendar size={13} />}
                  label="After a date"
                  hint="after: 2026-01-31 or yesterday"
                  onClick={() => insertFilter("after")}
                />
                <FilterSuggestion
                  stacked={inline}
                  icon={<Calendar size={13} />}
                  label="Before a date"
                  hint="before: 2026-01-31 or today"
                  onClick={() => insertFilter("before")}
                />
              </div>

              {/* Search history */}
              {history.length > 0 && (
                <div className="py-1">
                  <div className="flex items-center justify-between px-3 py-1.5">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-faint">
                      Recent Searches
                    </span>
                    <button
                      onClick={clearHistory}
                      className="rounded p-0.5 text-faint hover:text-muted transition-colors"
                      title="Clear history"
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                  {history.map((h) => (
                    <div
                      key={h}
                      className="group flex items-center gap-2 px-3 py-1.5 hover:bg-surface-hover transition-colors"
                    >
                      <Clock size={12} className="shrink-0 text-faint" />
                      <button
                        onClick={() => handleHistoryClick(h)}
                        className="min-w-0 flex-1 truncate text-left text-xs text-soft hover:text-heading transition-colors"
                      >
                        {h}
                      </button>
                      <button
                        onClick={() => removeFromHistory(h)}
                        className="shrink-0 rounded p-0.5 text-faint opacity-0 group-hover:opacity-100 hover:text-muted transition-all"
                        title="Remove"
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {history.length === 0 && !inline && !waitingFor && (
                <div className="px-3 py-4 text-center">
                  <Search size={20} className="mx-auto mb-1.5 text-muted/30" />
                  <p className="text-xs text-muted">
                    Search {mode === "space" ? "this space" : "messages"}
                  </p>
                  <p className="mt-0.5 text-[11px] text-faint">
                    Use filters to narrow results
                  </p>
                </div>
              )}
            </>
          ) : (
            <>
              {conversations.length > 0 && (
                <div className={cn("border-b border-border py-1", !inline && "max-h-[200px] overflow-y-auto")}>
                  <SectionTitle>Conversations</SectionTitle>
                  {conversations.map((contact) => (
                    <ItemBoundary key={contact.pubkey} id={contact.pubkey} label="search-conversation" noun="conversation">
                      <ConversationItem
                        contact={contact}
                        onClick={() => {
                          addToHistory(query.trim());
                          onOpenConversation?.(contact.pubkey);
                        }}
                      />
                    </ItemBoundary>
                  ))}
                </div>
              )}

              {/* Results header */}
              <div className="flex items-center justify-between px-3 py-2 border-b border-border">
                {isSearching ? (
                  <div className="flex items-center gap-2">
                    <Spinner size="sm" />
                    <span className="text-[11px] text-muted">Searching…</span>
                  </div>
                ) : (
                  <span className="text-[11px] text-muted">
                    {resultCount === 0
                      ? "No messages"
                      : `${resultCount} message${resultCount !== 1 ? "s" : ""}`}
                    {resultCount > RESULTS_LIMIT_DISPLAY &&
                      ` (showing ${RESULTS_LIMIT_DISPLAY})`}
                  </span>
                )}
              </div>

              {/* Results list */}
              <div className={inline ? undefined : "max-h-[400px] overflow-y-auto overscroll-contain"}>
                {results.map((result) => (
                  <ItemBoundary
                    key={result.id + (result.wrapId ?? "")}
                    id={result.id}
                    label="search-result"
                    noun="message"
                  >
                    {everywhere && result.partnerPubkey ? (
                      <ConversationHit
                        result={result}
                        conversation={result.partnerPubkey}
                        textQuery={parsed.text}
                        onClick={() => handleResultClick(result)}
                      />
                    ) : (
                      <ResultItem
                        result={result}
                        textQuery={parsed.text}
                        mode={mode}
                        onClick={() => handleResultClick(result)}
                      />
                    )}
                  </ItemBoundary>
                ))}

                {nothingFound && (
                  <div className="px-3 py-6 text-center">
                    <Search size={20} className="mx-auto mb-1.5 text-muted/20" />
                    <p className="break-words text-xs text-muted">
                      {parsed.unknown ? unknownText(parsed.unknown) : everywhere ? "Nothing found" : "No messages found"}
                    </p>
                    {!parsed.unknown && (
                      <p className="mt-0.5 text-[11px] text-faint">Try different keywords or filters</p>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

const RESULTS_LIMIT_DISPLAY = 50;
