import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore } from "react-redux";
import { useNavigate } from "react-router-dom";
import type { RootState } from "@/store";
import { useAppSelector } from "@/store/hooks";
import { useEventsByIds } from "@/store/eventSelectors";
import { getTrending, type TrendingPost } from "@/lib/api/feeds";
import { searchPosts, type PostType } from "@/lib/api/search";
import { processIncomingEvent } from "@/lib/nostr/eventPipeline";
import { PROFILE_RELAYS } from "@/lib/nostr/constants";
import { contentWarningOf } from "@/lib/content/contentWarning";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import { Avatar } from "@/components/ui/Avatar";
import { ItemBoundary } from "@/components/ui/ErrorBoundary";
import { EmbeddedNote } from "@/components/content/EmbeddedNote";
import { VirtualFeed, type VirtualFeedHandle } from "@/components/virtual/VirtualFeed";
import { matchesMutedWord } from "@/features/friends/feedVisibility";
import { selectMutedPubkeySet, selectMutedWordList } from "@/features/friends/friendsFeedSelectors";
import { ArticleCard } from "@/features/longform/ArticleCard";
import { parseLongFormEvent } from "@/features/longform/useLongForm";
import { useEngagementRange } from "@/features/profile/engagementCollector";
import { useProfile } from "@/features/profile/useProfile";
import { useAnchoredScrollRestore, type SavedScrollPosition } from "@/hooks/useAnchoredScrollRestore";
import { usePlaybackBarSpacing } from "@/hooks/usePlaybackBarSpacing";
import { peekRetained, retain, useActiveAccount, useRetainedState } from "@/hooks/useRetainedState";
import { cn } from "@/lib/utils";
import { ChipRow, type ChipOption } from "./components/ChipRow";
import { EmptyState } from "./components/EmptyState";
import { SectionHeader } from "./components/SectionHeader";
import { RowSkeleton } from "./components/Skeletons";
import { sortDisclosure } from "./ranking";

const LIMIT = 30;
const DEBOUNCE_MS = 300;
/** A server that has not answered by then is not going to. */
const REQUEST_MS = 15_000;
/** How long a list is shown again the way the reader left it. */
const KEEP_MS = 30 * 60_000;
const KEPT = "discover:posts:answer";
/** Space between rows; every row brings as much again at its top. */
const ROW_GAP = 8;
const ROW_HEIGHT_ESTIMATE = 240;

const TYPES: ChipOption<PostType>[] = [
  { value: "note", label: "Notes" },
  { value: "article", label: "Articles" },
  { value: "media", label: "Media" },
];

interface Answer {
  /** What was asked for: the kind, and the words of a search. */
  type: PostType;
  words: string;
  at: number;
  ids: string[];
  /** The ones people engaged with; the others are only new. */
  engaged: ReadonlySet<string>;
  /** How many of them the pipeline let through. */
  stored: number;
  failed: boolean;
  /** Where the reader is in the list. Written while they scroll. */
  place?: SavedScrollPosition;
}

type Row = { key: string; event: NostrEvent } | { key: string; heading: string; disclosure: string | null };

/**
 * Public posts: what trends, or a search of their text. The server's events go
 * through the pipeline, signature check included, and are read from the store.
 */
export function PostsSegment({ query, scrollEl }: { query: string; scrollEl: HTMLDivElement | null }) {
  const { scrollPaddingClass } = usePlaybackBarSpacing();
  const words = query.trim();
  const searching = words.length > 0;
  const account = useActiveAccount();
  const store = useStore<RootState>();
  const [type, setType] = useRetainedState<PostType>("discover:posts:type", "note");
  const [answer, setAnswer] = useState(() => leftOpen(account, store.getState()));
  const settled = answer !== null && answer.type === type && answer.words === words;

  useEffect(() => {
    if (settled) return;
    let wanted = true;
    const ask = async () => {
      const next: Answer = { type, words, at: Date.now(), ids: [], engaged: new Set(), stored: 0, failed: false };
      try {
        const posts = await inTime((signal) => load(type, words, signal));
        await Promise.allSettled(posts.map((post) => processIncomingEvent(post.event, "search")));
        next.ids = posts.map((post) => post.event.id);
        next.engaged = new Set(posts.filter((post) => post.engaged).map((post) => post.event.id));
        next.stored = countStored(next.ids, store.getState());
      } catch {
        next.failed = true;
      }
      if (!wanted) return;
      if (!next.failed) retain(account, KEPT, next);
      setAnswer(next);
    };
    const timer = searching ? setTimeout(() => void ask(), DEBOUNCE_MS) : undefined;
    if (!searching) void ask();
    return () => {
      wanted = false;
      clearTimeout(timer);
    };
  }, [settled, type, words, searching, account, store]);

  const events = useEventsByIds(answer?.ids);
  const mutedPubkeys = useAppSelector(selectMutedPubkeySet);
  const mutedWords = useAppSelector(selectMutedWordList);
  const posts = useMemo(
    () => events.filter((e) => !mutedPubkeys.has(e.pubkey) && !matchesMutedWord(e.content, mutedWords)),
    [events, mutedPubkeys, mutedWords],
  );
  const rows = useMemo(() => (answer ? toRows(posts, answer) : []), [posts, answer]);

  // Results stay while the next word is looked up. That nothing matched, or
  // that the server was away, is only true of what was asked.
  const stays = searching && !!answer?.words && answer.type === type && posts.length > 0;
  const shown = settled || stays ? answer : null;

  // Back from a post, the list opens where the reader was in it. A new list
  // has no such place and opens at its top.
  const feedRef = useRef<VirtualFeedHandle>(null);
  const listKey = shown ? `${shown.type}:${shown.at}:${shown.words}` : "loading";
  const { containerRef } = useAnchoredScrollRestore({
    key: listKey,
    read: () => shown?.place,
    write: (place) => {
      if (shown) shown.place = place;
    },
    cardAttr: "data-feed-anchor",
    scrollToAnchor: (id, offset) => feedRef.current?.scrollToKey(id, offset) ?? false,
  });
  useLayoutEffect(() => {
    containerRef(scrollEl);
    return () => containerRef(null);
  }, [containerRef, scrollEl]);

  const reportVisible = useEngagementRange(PROFILE_RELAYS, "discover-posts");

  // The button that was pressed goes away with the message; the focus must not.
  const sectionRef = useRef<HTMLElement>(null);
  const tryAgain = () => {
    setAnswer(null);
    sectionRef.current?.focus({ preventScroll: true });
  };

  const count = posts.length === 1 ? "1 post" : `${posts.length || "no"} posts`;
  const status = !settled ? "loading" : answer.failed ? "unavailable" : count;

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label="Posts"
      className={cn("max-w-2xl outline-none", scrollPaddingClass)}
    >
      <SectionHeader
        title={searching ? "Results" : "Posts"}
        right={
          <ChipRow options={TYPES} value={type} onSelect={setType} label="Kind of post" variant="text" size="sm" />
        }
        className="mb-1"
      />
      <p role="status" className="sr-only">
        {TYPES.find((t) => t.value === type)?.label}: {status}
      </p>
      {!shown ? (
        <RowSkeleton />
      ) : shown.failed ? (
        <EmptyState
          title="Posts unavailable"
          message="Couldn't reach the server."
          action={{ label: "Try again", onClick: tryAgain }}
        />
      ) : rows.length > 0 ? (
        <div aria-busy={!settled} className={cn("transition-opacity", !settled && "opacity-60")}>
          <VirtualFeed
            handleRef={feedRef}
            items={rows}
            itemKey={rowKey}
            renderItem={renderRow}
            scrollParent={scrollEl}
            listKey={listKey}
            heightScope="discover-posts"
            estimatedItemHeight={ROW_HEIGHT_ESTIMATE}
            gap={ROW_GAP}
            initialAnchor={
              shown.place?.anchorId ? { key: shown.place.anchorId, offset: shown.place.anchorOffset ?? 0 } : null
            }
            onRangeChange={({ startIndex, endIndex }) =>
              reportVisible(rows.slice(startIndex, endIndex + 1).flatMap(idWithCounts), startIndex)
            }
          />
        </div>
      ) : searching ? (
        <EmptyState title="No results" message={`Nothing matched “${words}”.`} />
      ) : (
        <EmptyState title="No posts yet" message="Public posts appear here." />
      )}
    </section>
  );
}

/** What the server has for this. An older one ignores the kind and leaves the
 *  signature out, or sends ids alone: those are not the posts asked for. */
async function load(type: PostType, words: string, signal: AbortSignal): Promise<TrendingPost[]> {
  const posts = words
    ? (await searchPosts(words, { type, limit: LIMIT, signal })).data.map((event) => ({ event, engaged: false }))
    : (await getTrending({ type, limit: LIMIT, signal })).data;
  return posts.filter((post) => post.event?.sig);
}

/** Fails once the time is up, also while the request still waits for its turn
 *  behind others. */
function inTime<T>(ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(REQUEST_MS);
  const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  return Promise.race([ask(signal), late]);
}

function countStored(ids: readonly string[], { events }: RootState): number {
  return ids.filter((id) => events.entities[id]).length;
}

/** The list as it was left, if it is recent and none of it has left the store. */
function leftOpen(account: string | null, state: RootState): Answer | null {
  const kept = peekRetained<Answer>(account, KEPT);
  return kept && Date.now() - kept.at < KEEP_MS && countStored(kept.ids, state) >= kept.stored ? kept : null;
}

/** Trending holds only what people engaged with; what is only new is Recent. */
function toRows(posts: NostrEvent[], { words, engaged }: Answer): Row[] {
  const under = (heading: string, list: NostrEvent[], disclosure: string | null = null): Row[] =>
    list.length > 0 ? [{ key: heading, heading, disclosure }, ...list.map(postRow)] : [];
  if (words) return posts.map(postRow);
  const trending = under("Trending", posts.filter((e) => engaged.has(e.id)));
  return [
    ...trending,
    // We asked for trending: say so when there is none.
    ...under(
      "Recent",
      posts.filter((e) => !engaged.has(e.id)),
      trending.length > 0 ? null : sortDisclosure("trending", "recent"),
    ),
  ];
}

const postRow = (event: NostrEvent): Row => ({ key: event.id, event });
const rowKey = (row: Row) => row.key;
/** An article's card shows no counts. */
const idWithCounts = (row: Row) => ("event" in row && row.event.kind !== EVENT_KINDS.LONG_FORM ? [row.event.id] : []);

function renderRow(row: Row, index: number) {
  if (!("event" in row)) {
    return (
      <SectionHeader title={row.heading} disclosure={row.disclosure} className={index > 0 ? "mb-0 pt-7" : "mb-0"} />
    );
  }
  return (
    // The row is measured by its box: `flow-root` keeps the card's margin in it.
    <div data-feed-anchor={row.event.id} className="flow-root">
      <ItemBoundary id={row.event.id} label="discover-post" noun="post">
        <PostRow event={row.event} />
      </ItemBoundary>
    </div>
  );
}

function PostRow({ event }: { event: NostrEvent }) {
  if (event.kind === EVENT_KINDS.LONG_FORM) return <ArticleRow event={event} />;
  // A video's title is not part of its text, and the card shows only that. One
  // behind a content warning stays with what it warns about.
  const title =
    event.kind !== EVENT_KINDS.SHORT_TEXT && contentWarningOf(event) === null
      ? event.tags.find((t) => t[0] === "title")?.[1]
      : undefined;
  return (
    <>
      {title && <h3 className="line-clamp-2 break-words pt-2 text-sm font-semibold text-heading">{title}</h3>}
      <EmbeddedNote idRef={{ id: event.id }} />
    </>
  );
}

/** The article card, with its author: a list from everywhere has to say who. */
function ArticleRow({ event }: { event: NostrEvent }) {
  const navigate = useNavigate();
  const { profile } = useProfile(event.pubkey);
  const article = useMemo(() => parseLongFormEvent(event), [event]);
  const name = profile?.display_name || profile?.name || `${event.pubkey.slice(0, 8)}…`;
  return (
    <div className="pt-2">
      <button
        type="button"
        onClick={() => navigate(`/profile/${event.pubkey}`)}
        className="mb-2 flex max-w-full items-center gap-1.5 text-xs font-medium text-heading hover:underline"
      >
        <Avatar src={profile?.picture} alt="" size="xs" />
        <span className="truncate">{name}</span>
      </button>
      <ArticleCard article={article} onClick={() => navigate(`/article/${event.id}`)} />
    </div>
  );
}
