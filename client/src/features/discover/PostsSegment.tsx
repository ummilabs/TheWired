import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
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
import { matchesMutedWord } from "@/features/friends/feedVisibility";
import { selectMutedPubkeySet, selectMutedWordList } from "@/features/friends/friendsFeedSelectors";
import { ArticleCard } from "@/features/longform/ArticleCard";
import { parseLongFormEvent } from "@/features/longform/useLongForm";
import { EngagementCollectorProvider, useEngagementReporter } from "@/features/profile/engagementCollector";
import { useProfile } from "@/features/profile/useProfile";
import { usePlaybackBarSpacing } from "@/hooks/usePlaybackBarSpacing";
import { cn } from "@/lib/utils";
import { ChipRow, type ChipOption } from "./components/ChipRow";
import { EmptyState } from "./components/EmptyState";
import { SectionHeader } from "./components/SectionHeader";
import { RowSkeleton } from "./components/Skeletons";
import { sortDisclosure } from "./ranking";

const LIMIT = 30;
const DEBOUNCE_MS = 300;

const TYPES: ChipOption<PostType>[] = [
  { value: "note", label: "Notes" },
  { value: "article", label: "Articles" },
  { value: "media", label: "Media" },
];

interface Answer {
  /** What was asked for. An answer to something else is not shown. */
  view: string;
  ids: string[];
  /** The ones people engaged with; the others are only new. */
  engaged: ReadonlySet<string>;
  failed: boolean;
}

/**
 * Public posts: what trends, or a search of their text. The server's events go
 * through the pipeline, signature check included, and are read from the store.
 */
export function PostsSegment({ query }: { query: string }) {
  const { scrollPaddingClass } = usePlaybackBarSpacing();
  const trimmed = query.trim();
  const searching = trimmed.length > 0;
  const [type, setType] = useState<PostType>("note");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [attempt, setAttempt] = useState(0);
  const seqRef = useRef(0);
  const view = `${searching ? "search" : "trending"}:${type}`;

  useEffect(() => {
    const seq = ++seqRef.current;
    const load = async (): Promise<TrendingPost[]> => {
      if (!searching) return (await getTrending({ type, limit: LIMIT })).data;
      const { data } = await searchPosts(trimmed, { type, limit: LIMIT });
      return data.map((event) => ({ event, engaged: false }));
    };
    const run = async () => {
      let next: Answer;
      try {
        // An older server answers with ids alone.
        const posts = (await load()).filter((post) => post.event);
        await Promise.allSettled(posts.map((post) => processIncomingEvent(post.event, "search")));
        next = {
          view,
          ids: posts.map((post) => post.event.id),
          engaged: new Set(posts.filter((post) => post.engaged).map((post) => post.event.id)),
          failed: false,
        };
      } catch {
        next = { view, ids: [], engaged: new Set(), failed: true };
      }
      if (seq === seqRef.current) setAnswer(next);
    };
    if (!searching) {
      void run();
      return;
    }
    const timer = setTimeout(() => void run(), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searching, trimmed, type, view, attempt]);

  const current = answer?.view === view ? answer : null;
  const events = useEventsByIds(current?.ids);
  const mutedPubkeys = useAppSelector(selectMutedPubkeySet);
  const mutedWords = useAppSelector(selectMutedWordList);
  const [trending, others] = useMemo(() => {
    const shown = events.filter((e) => !mutedPubkeys.has(e.pubkey) && !matchesMutedWord(e.content, mutedWords));
    return [shown.filter((e) => current?.engaged.has(e.id)), shown.filter((e) => !current?.engaged.has(e.id))];
  }, [events, current, mutedPubkeys, mutedWords]);

  const typeChips = (
    <ChipRow options={TYPES} value={type} onSelect={setType} label="Kind of post" variant="text" size="sm" />
  );
  const list = (posts: NostrEvent[], offset = 0) => (
    <div className="space-y-4">
      {posts.map((event, i) => (
        <ItemBoundary key={event.id} id={event.id} label="discover-post" noun="post">
          <PostRow event={event} index={offset + i} />
        </ItemBoundary>
      ))}
    </div>
  );

  if (!current || trending.length + others.length === 0) {
    return (
      <section className="@container max-w-2xl">
        <SectionHeader title={searching ? "Results" : "Posts"} right={typeChips} />
        {!current ? (
          <RowSkeleton />
        ) : current.failed ? (
          <EmptyState
            title="Posts unavailable"
            message="Couldn't reach the server."
            action={{ label: "Try again", onClick: () => setAttempt((n) => n + 1) }}
          />
        ) : searching ? (
          <EmptyState title="No results" message={`Nothing matched “${trimmed}”.`} />
        ) : (
          <EmptyState title="No posts yet" message="Public posts appear here." />
        )}
      </section>
    );
  }

  return (
    <EngagementCollectorProvider relayUrls={PROFILE_RELAYS}>
      <div className={cn("max-w-2xl space-y-9", scrollPaddingClass)}>
        {trending.length > 0 && (
          <section>
            <SectionHeader title="Trending" right={typeChips} />
            {list(trending)}
          </section>
        )}
        {others.length > 0 && (
          <section>
            <SectionHeader
              title={searching ? "Results" : "Recent"}
              // We asked for trending: say so when there is none.
              disclosure={!searching && trending.length === 0 ? sortDisclosure("trending", "recent") : null}
              right={trending.length === 0 && typeChips}
            />
            {list(others, trending.length)}
          </section>
        )}
      </div>
    </EngagementCollectorProvider>
  );
}

function PostRow({ event, index }: { event: NostrEvent; index: number }) {
  const engagementRef = useEngagementReporter(event.id, index);
  if (event.kind === EVENT_KINDS.LONG_FORM) return <ArticleRow event={event} />;
  // A video's title is not part of its text, and the card shows only that. One
  // behind a content warning stays with what it warns about.
  const title =
    event.kind !== EVENT_KINDS.SHORT_TEXT && contentWarningOf(event) === null
      ? event.tags.find((t) => t[0] === "title")?.[1]
      : undefined;
  return (
    <div ref={engagementRef}>
      {title && <h3 className="line-clamp-2 break-words text-sm font-semibold text-heading">{title}</h3>}
      <EmbeddedNote idRef={{ id: event.id }} />
    </div>
  );
}

/** The article card, with its author: a list from everywhere has to say who. */
function ArticleRow({ event }: { event: NostrEvent }) {
  const navigate = useNavigate();
  const { profile } = useProfile(event.pubkey);
  const article = useMemo(() => parseLongFormEvent(event), [event]);
  const name = profile?.display_name || profile?.name || `${event.pubkey.slice(0, 8)}…`;
  return (
    <>
      <button
        type="button"
        onClick={() => navigate(`/profile/${event.pubkey}`)}
        className="mb-2 flex max-w-full items-center gap-1.5 text-xs font-medium text-heading hover:underline"
      >
        <Avatar src={profile?.picture} alt="" size="xs" />
        <span className="truncate">{name}</span>
      </button>
      <ArticleCard article={article} onClick={() => navigate(`/article/${event.id}`)} />
    </>
  );
}
