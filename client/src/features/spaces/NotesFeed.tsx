import { useState, useMemo, useCallback, useRef, memo } from "react";
import { ChevronDown, ChevronUp, ImageIcon, Film } from "lucide-react";
import { useAppSelector } from "../../store/hooks";
import { usePlaybackBarSpacing } from "../../hooks/usePlaybackBarSpacing";
import { selectSpaceRootNotes, selectSpaceRootNoteIds, selectActiveSpace } from "./spaceSelectors";
import { Avatar } from "../../components/ui/Avatar";
import { RichContent } from "../../components/content/RichContent";
import { useProfile } from "../profile/useProfile";
import { useUserPopover } from "../profile/UserPopoverContext";
import { useMusicNote } from "../../lib/media/useNoteMedia";
import { useAnchoredScrollRestore } from "../../hooks/useAnchoredScrollRestore";
import { readFeedScroll, writeFeedScroll } from "../../hooks/feedScrollMemory";
import { useRetainedState } from "../../hooks/useRetainedState";
import { useFeedPagination } from "./useFeedPagination";
import { FeedToolbar } from "./FeedToolbar";
import { LoadMoreButton } from "./LoadMoreButton";
import { VirtualFeed, type VirtualFeedHandle, type VirtualFeedRange } from "../../components/virtual/VirtualFeed";
import { useEngagementRange } from "../profile/engagementCollector";
import { parseQuoteRef } from "./noteParser";
import { useMutedBy } from "../../hooks/useMutedBy";
import { FRIENDS_FEED_ID } from "../friends/friendsFeedConstants";
import { FeedPlaceholder } from "../friends/FeedPlaceholder";
import { FeedOrderPicker } from "../friends/FeedOrderPicker";
import { FeedSourcePicker } from "../friends/FeedSourcePicker";
import { RankedListNotice } from "../friends/RankedListNotice";
import { NewPostsButton } from "../friends/NewPostsButton";
import { QuotedNote } from "./notes/QuotedNote";
import { NoteFooter } from "./notes/NoteFooter";
import type { NostrEvent } from "../../types/nostr";
import { EVENT_KINDS } from "../../types/nostr";
import { MusicEmbedCard } from "../../components/content/MusicEmbedCard";
import { MusicPostMedia } from "../../components/content/MusicPostMedia";
import { RepostHeader } from "../profile/RepostHeader";
import { useRepostedEvent } from "../profile/useRepostedEvent";
import { NoteComposer, type NoteComposerHandle } from "../profile/NoteComposer";
import { Button } from "../../components/ui/Button";
import { isEncryptedSpaceId } from "./e2ee/spaceIdFormat";
import { PollNoteCard } from "../polls/PollNoteCard";
import { selectFriendsFeedNotes, selectFriendsFeedNoteIds } from "../friends/friendsFeedSelectors";
import { selectHiddenPubkeySet } from "../../store/slices/feedPrefsSlice";
import { FeedPrefsButton } from "../friends/FeedPrefsButton";
import { ContentWarning } from "@/components/content/ContentWarning";
import { ItemBoundary } from "@/components/ui/ErrorBoundary";

/** Height guess for a note card that was never measured (text + footer). */
const NOTE_HEIGHT_ESTIMATE = 220;
/** Space between cards (the old `space-y-4`). */
const NOTE_GAP = 16;
/** Cards that fade in on first paint. */
const INTRO_CARDS = 15;

const noteKey = (event: NostrEvent) => event.id;

const NoteCard = memo(function NoteCard({ event }: { event: NostrEvent }) {
  const { profile } = useProfile(event.pubkey);
  const { openUserPopover } = useUserPopover();
  // Kept while the card is outside the feed's rendered window.
  const [showMedia, setShowMedia] = useRetainedState(`note:${event.id}:media`, true);
  const avatarRef = useRef<HTMLButtonElement>(null);

  const quoteRef = useMemo(() => parseQuoteRef(event), [event]);

  const name =
    profile?.display_name || profile?.name || event.pubkey.slice(0, 8) + "...";
  const date = new Date(event.created_at * 1000);
  const timeStr = date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  const { text: cleanText, media, musicRefs } = useMusicNote(event);

  const imageCount = media.filter((m) => m.type === "image").length;
  const videoCount = media.filter((m) => m.type === "video").length;

  return (
    <div className="rounded-lg border-primary-glow bg-card p-4 hover-lift transition-all duration-150 hover:glow-primary">
      <div className="mb-2 flex items-center gap-2">
        <button
          ref={avatarRef}
          type="button"
          onClick={() => {
            if (avatarRef.current) openUserPopover(event.pubkey, avatarRef.current);
          }}
          className="cursor-pointer"
        >
          <Avatar src={profile?.picture} alt={name} size="sm" />
        </button>
        <span className="text-sm font-medium text-heading">{name}</span>
        <span className="text-xs text-muted">{timeStr}</span>
      </div>

      <ContentWarning event={event}>
        {cleanText && (
          <div className="text-sm leading-relaxed text-body">
            <RichContent
              content={cleanText}
              event={event}
              onMentionClick={openUserPopover}
              suppressEventIds={quoteRef ? [quoteRef.eventId] : undefined}
            />
          </div>
        )}

        {quoteRef && (
          <QuotedNote eventId={quoteRef.eventId} relayHint={quoteRef.relayHint} pubkey={quoteRef.pubkey} />
        )}

        {media.length > 0 && (
          <div className="mt-2">
            <button
              onClick={() => setShowMedia((v) => !v)}
              className="flex items-center gap-1.5 rounded-md bg-card-hover/60 px-2.5 py-1 text-xs text-soft transition-colors hover:bg-card-hover hover:text-heading"
            >
              {showMedia ? (
                <ChevronUp size={13} />
              ) : (
                <ChevronDown size={13} />
              )}
              {imageCount > 0 && (
                <span className="flex items-center gap-0.5">
                  <ImageIcon size={12} /> {imageCount}
                </span>
              )}
              {videoCount > 0 && (
                <span className="flex items-center gap-0.5">
                  <Film size={12} /> {videoCount}
                </span>
              )}
              <span>{showMedia ? "Hide media" : "Show media"}</span>
            </button>
          </div>
        )}

        {/* Media + the post's music (a track on its picture, or rows). Hiding
            media keeps it mounted, and keeps the music as rows. */}
        {(media.length > 0 || musicRefs.length > 0) && (
          <MusicPostMedia media={media} refs={musicRefs} mediaHidden={!showMedia} />
        )}
      </ContentWarning>
      {/* Engagement counts, actions, replies, thread, share — isolated in a
          memoized subtree so the kind 7/6/1 event-storm (and interaction
          toggles) never re-render the text or media above. */}
      <NoteFooter event={event} />
    </div>
  );
});

/** Repost (kind:6) card: "Reposted by" header + the original note, resolved
 *  via useRepostedEvent (embedded JSON is schnorr-verified by the pipeline —
 *  never rendered directly). */
const RepostCard = memo(function RepostCard({ event }: { event: NostrEvent }) {
  const original = useRepostedEvent(event);
  const muted = useMutedBy(original ?? undefined);
  const hidden = useAppSelector(selectHiddenPubkeySet);

  if (!original) {
    return (
      <div className="rounded-lg border-primary-glow bg-card p-4">
        <RepostHeader pubkey={event.pubkey} />
        <p className="text-sm text-muted">Loading reposted note...</p>
      </div>
    );
  }

  // The feed selectors vet the reposter; the original resolves async, so it
  // gets the same two checks here.
  if (muted || hidden.has(original.pubkey)) return null;

  if (
    original.kind === EVENT_KINDS.MUSIC_TRACK ||
    original.kind === EVENT_KINDS.MUSIC_ALBUM ||
    original.kind === EVENT_KINDS.MUSIC_PLAYLIST
  ) {
    const dTag = original.tags.find((t) => t[0] === "d")?.[1] ?? "";
    return (
      <div>
        <RepostHeader pubkey={event.pubkey} />
        <div className="rounded-lg border-primary-glow bg-card p-4">
          <MusicEmbedCard
            kind={original.kind}
            pubkey={original.pubkey}
            identifier={dTag}
          />
        </div>
      </div>
    );
  }

  if (original.kind === EVENT_KINDS.POLL) {
    return (
      <div>
        <RepostHeader pubkey={event.pubkey} />
        <PollNoteCard event={original} />
      </div>
    );
  }

  return (
    <div>
      <RepostHeader pubkey={event.pubkey} />
      <NoteCard event={original} />
    </div>
  );
});

export function NotesFeed() {
  const activeChannelId = useAppSelector((s) => s.spaces.activeChannelId);
  const activeSpaceId = useAppSelector((s) => s.spaces.activeSpaceId);
  const activeSpace = useAppSelector(selectActiveSpace);
  const isFriendsFeed = activeSpaceId === FRIENDS_FEED_ID;
  // The Feed also leaves out accounts hidden on this device, and has reply and
  // repost settings. Selector identity only flips on space switch, so the
  // conditional is safe for memoization.
  const notes = useAppSelector(
    isFriendsFeed ? selectFriendsFeedNotes : selectSpaceRootNotes,
  );
  const noteIds = useAppSelector(
    isFriendsFeed ? selectFriendsFeedNoteIds : selectSpaceRootNoteIds,
  );
  const { key: feedKey, meta, refresh, loadMore } = useFeedPagination("notes");
  // Each source and order of the Feed is a list of its own, with its own place.
  // A new list in the place of an old one starts at its top.
  const listId = !isFriendsFeed ? activeChannelId : meta.list ? `${feedKey}#${meta.list.no}` : feedKey;
  const { scrollPaddingClass } = usePlaybackBarSpacing();

  // A space's feed has no content of its own: it shows the public notes of its
  // authors (members, or a read-only space's chosen sources). So the composer
  // is offered to someone whose note would show up here, and it says that the
  // note is public, because a composer inside a space reads as "post to this
  // space".
  // An encrypted space gets no public composer at all: nothing typed inside
  // one should be able to leave it in the clear.
  const myPubkey = useAppSelector((s) => s.identity.pubkey);
  const sourced = activeSpace?.mode === "read";
  const feedAuthors = sourced ? activeSpace?.feedPubkeys : activeSpace?.memberPubkeys;
  const postsShowHere =
    !isFriendsFeed &&
    !!myPubkey &&
    !!feedAuthors?.includes(myPubkey) &&
    !isEncryptedSpaceId(activeSpace?.id);
  const composerRef = useRef<NoteComposerHandle>(null);
  const spaceName = activeSpace?.name ?? "this space";

  // The feed is virtualized: only the cards around the viewport are mounted,
  // each still carrying its own profile sub, media and engagement subtree.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const feedRef = useRef<VirtualFeedHandle>(null);

  // Leaving and coming back lands on the same card. The card is the anchor
  // (not a pixel offset): cards outside the window are not measured, so pixel
  // positions mean nothing until the list has rendered there.
  const { containerRef } = useAnchoredScrollRestore({
    key: listId,
    read: () => readFeedScroll(listId),
    write: (pos) => writeFeedScroll(listId, pos),
    cardAttr: "data-feed-anchor",
    scrollToAnchor: (id, offset) => feedRef.current?.scrollToKey(id, offset) ?? false,
  });
  const attachScroller = useCallback(
    (node: HTMLDivElement | null) => {
      containerRef(node);
      setScrollEl(node);
    },
    [containerRef],
  );
  const savedPosition = readFeedScroll(listId);

  // For Friends Feed and read-only spaces, replies/reactions live on repliers' own relays,
  // not a single host relay — use all read relays (undefined).
  const engagementRelays = useMemo(
    () =>
      isFriendsFeed || activeSpace?.mode === "read"
        ? undefined
        : activeSpace?.hostRelay
          ? [activeSpace.hostRelay]
          : undefined,
    [isFriendsFeed, activeSpace?.mode, activeSpace?.hostRelay],
  );

  // Engagement follows the rendered range: each note is fetched once, the
  // first time it comes into the window, however far down the feed it is.
  const reportVisible = useEngagementRange(engagementRelays, listId ?? "");
  const noteIdsRef = useRef(noteIds);
  noteIdsRef.current = noteIds;
  const handleRange = useCallback(
    ({ startIndex, endIndex }: VirtualFeedRange) => {
      reportVisible(noteIdsRef.current.slice(startIndex, endIndex + 1), startIndex);
    },
    [reportVisible],
  );

  const renderNote = useCallback(
    (event: NostrEvent, index: number, intro: boolean) => {
      const animate = intro && index < INTRO_CARDS;
      return (
        <div
          data-feed-anchor={event.id}
          className={animate ? "animate-fade-in-up" : undefined}
          style={animate ? { animationDelay: `${index * 50}ms` } : undefined}
        >
          <ItemBoundary id={event.id} label="note" noun="note">
            {event.kind === EVENT_KINDS.REPOST ? (
              <RepostCard event={event} />
            ) : event.kind === EVENT_KINDS.POLL ? (
              <PollNoteCard event={event} />
            ) : (
              <NoteCard event={event} />
            )}
          </ItemBoundary>
        </div>
      );
    },
    [],
  );

  const loadMoreButton = (
    <LoadMoreButton
      isLoading={meta.isLoadingMore}
      hasMore={meta.hasMore}
      onLoadMore={loadMore}
      error={meta.loadMoreError}
    />
  );
  // A page can hold nothing that shows here (replies, muted people).
  const loadMoreWhenEmpty = meta.hasMore && !meta.isRefreshing && loadMoreButton;

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <FeedToolbar
        isRefreshing={meta.isRefreshing}
        onRefresh={refresh}
        rightSlot={isFriendsFeed ? <FeedPrefsButton channelType="notes" /> : undefined}
      >
        {isFriendsFeed && (
          <>
            <FeedSourcePicker />
            <FeedOrderPicker />
          </>
        )}
      </FeedToolbar>
      {isFriendsFeed && <RankedListNotice list={meta.list} />}
      {isFriendsFeed && <NewPostsButton channelType="notes" feedKey={feedKey} scroller={scrollEl} />}
      <div ref={attachScroller} className={`flex-1 overflow-y-auto p-5 ${scrollPaddingClass}`}>
        {/* One composer for the Feed and for spaces, so a draft survives
            moving between them: it is the same public note either way. */}
        {(isFriendsFeed || postsShowHere) && (
          <NoteComposer
            handleRef={composerRef}
            className="mb-4 w-full"
            prompt={postsShowHere ? "Write a public post" : undefined}
            notice={
              !postsShowHere
                ? undefined
                : sourced
                  ? `Public post. It goes on your profile, and shows here because you are one of ${spaceName}'s feed sources.`
                  : `Public post. It goes on your profile, and shows here because you are a member of ${spaceName}.`
            }
          />
        )}
        {notes.length === 0 ? (
          isFriendsFeed ? (
            <FeedPlaceholder channelType="notes" meta={meta} onRefresh={refresh} onLoadMore={loadMore} />
          ) : postsShowHere ? (
            <div className="flex flex-col items-center gap-3 py-16 text-center">
              <div>
                <p className="text-sm font-medium text-heading">No posts here yet</p>
                <p className="mt-1 max-w-sm text-sm text-muted">
                  {sourced
                    ? `This feed shows public posts from ${spaceName}'s feed sources. Yours show up here too.`
                    : `This feed shows public posts from people in ${spaceName}. Yours show up here too.`}
                </p>
              </div>
              <Button variant="accent" size="sm" onClick={() => composerRef.current?.open()}>
                Write a post
              </Button>
              {loadMoreWhenEmpty}
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center">
              <p className="text-sm text-muted">
                {sourced
                  ? "No notes yet -- add feed sources to see content here"
                  : "No notes yet from space members"}
              </p>
              {loadMoreWhenEmpty}
            </div>
          )
        ) : (
          <>
            <VirtualFeed
              handleRef={feedRef}
              items={notes}
              itemKey={noteKey}
              renderItem={renderNote}
              scrollParent={scrollEl}
              listKey={listId ?? "notes"}
              heightScope="notes"
              estimatedItemHeight={NOTE_HEIGHT_ESTIMATE}
              gap={NOTE_GAP}
              initialAnchor={
                savedPosition?.anchorId
                  ? { key: savedPosition.anchorId, offset: savedPosition.anchorOffset ?? 0 }
                  : null
              }
              onRangeChange={handleRange}
            />
            {/* Everything fetched is in the list; older notes come from the relay. */}
            <div className="mt-4">{loadMoreButton}</div>
          </>
        )}
      </div>
    </div>
  );
}
