import { useState, useEffect, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { usePlaybackBarSpacing } from "@/hooks/usePlaybackBarSpacing";
import { Avatar } from "../../components/ui/Avatar";
import { TimeAgo } from "../../components/ui/TimeAgo";
import { Spinner } from "../../components/ui/Spinner";
import { PostText } from "@/features/translate/PostText";
import { NoteActionBar } from "../spaces/notes/NoteActionBar";
import { useZap } from "../wallet/WalletProvider";
import { QuotedNote } from "../spaces/notes/QuotedNote";
import { ReplyComposer } from "../spaces/notes/ReplyComposer";
import { useProfile } from "./useProfile";
import { Nip05Handle } from "./Nip05Handle";
import { useProfileNoteActions } from "./useProfileNoteActions";
import { useNoteEngagement } from "../spaces/useNoteEngagement";
import { EngagementCollectorProvider, useEngagementReporter } from "./engagementCollector";
import { parseQuoteRef } from "../spaces/noteParser";
import { useMusicNote } from "../../lib/media/useNoteMedia";
import { useMediaGrant } from "../../lib/media/mediaGrant";
import { MusicPostMedia } from "../../components/content/MusicPostMedia";
import { embedMediaForEvent } from "../../components/content/EmbeddedNote";
import { useAppSelector } from "../../store/hooks";
import { useEventsByIds } from "../../store/eventSelectors";
import { eventsSelectors } from "../../store/slices/eventsSlice";
import { subscriptionManager } from "../../lib/nostr/subscriptionManager";
import { PROFILE_RELAYS } from "../../lib/nostr/constants";
import { EVENT_KINDS, type NostrEvent } from "../../types/nostr";
import { ItemBoundary } from "@/components/ui/ErrorBoundary";
import { NoteNotFound } from "./NoteNotFound";
import { FollowThreadButton } from "@/features/notifications/FollowThreadButton";
import { useAskAI, useCanAskAI } from "@/features/ai/context/useAskAI";
import { buildThreadContext } from "@/features/ai/context/aiContext";
import { parseThreadRef } from "../spaces/noteParser";
import { ContentWarning } from "@/components/content/ContentWarning";
import { Muted } from "@/components/content/Muted";
import { useReplyFold } from "@/components/content/ReplyFold";
import { replyFilters } from "@/lib/content/replies";
import { formatAgo } from "@/hooks/useRelativeTime";

function formatTime(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

interface NoteThreadPageProps {
  /** Hex event id. */
  noteId: string;
  /** Extra relays to look for the note on (from an `nevent` link). */
  relayHints?: string[];
}

export function NoteThreadPage({ noteId, relayHints }: NoteThreadPageProps) {
  const navigate = useNavigate();
  const { scrollPaddingClass } = usePlaybackBarSpacing();
  const event = useAppSelector((s) => eventsSelectors.selectById(s.events, noteId));
  const [fetching, setFetching] = useState(!event);

  // Fetch the root note if not in store
  useEffect(() => {
    if (event) {
      setFetching(false);
      return;
    }
    const relayUrls = relayHints?.length ? [...new Set([...PROFILE_RELAYS, ...relayHints])] : PROFILE_RELAYS;
    const subId = subscriptionManager.subscribe({
      filters: [{ ids: [noteId] }],
      relayUrls,
      priority: "view",
      onEOSE: () => setFetching(false),
    });
    return () => { subscriptionManager.close(subId); };
    // relayHints is left out on purpose: a new array each render, and it only
    // matters for the first fetch of this note.
  }, [noteId, event]);

  // Fetch replies
  const replyIds = useAppSelector((s) => s.events.replies[noteId]);
  const replyEvents = useEventsByIds(replyIds);
  const rootId = event ? parseThreadRef(event).rootId : null;

  useEffect(() => {
    const subId = subscriptionManager.subscribe({
      filters: replyFilters(noteId, rootId, 100),
      relayUrls: PROFILE_RELAYS,
      priority: "view",
    });
    return () => { subscriptionManager.close(subId); };
  }, [noteId, rootId]);

  const replies = useMemo(
    () => [...replyEvents].sort((a, b) => a.created_at - b.created_at),
    [replyEvents],
  );
  const { list, button } = useReplyFold(noteId, event?.pubkey, replies);

  // Engagement is fetched per-card (root + each reply) as it scrolls into view
  // via the EngagementCollectorProvider below — no longer truncated at 20.

  if (fetching) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  if (!event) return <NoteNotFound />;

  return (
    <EngagementCollectorProvider relayUrls={PROFILE_RELAYS}>
    <div className={`flex min-h-0 flex-1 flex-col overflow-y-auto ${scrollPaddingClass}`}>
      {/* Header */}
      <div className="flex items-center gap-3 border-b border-border px-4 py-3 shrink-0">
        <button
          onClick={() => navigate(-1)}
          className="rounded-full p-1.5 text-muted hover:text-heading hover:bg-surface-hover transition-colors"
        >
          <ArrowLeft size={18} />
        </button>
        <h2 className="text-lg font-semibold text-heading">Note</h2>
        <div className="ml-auto">
          <FollowThreadButton rootId={rootId ?? event.id} />
        </div>
      </div>

      {/* Main note — expanded view */}
      <div className="px-6 py-5 border-b border-border">
        <ItemBoundary id={event.id} label="thread-root" noun="note">
          <Muted event={event}>
            <RootNoteExpanded event={event} />
          </Muted>
        </ItemBoundary>
      </div>

      {/* Replies */}
      <div className="px-6 py-4 flex-1">
        {replies.length > 0 && (
          <p className="label-caps mb-4">
            {replies.length} {replies.length === 1 ? "Reply" : "Replies"}
          </p>
        )}
        <div className="flex flex-col gap-3">
          {list.map((reply, i) => (
            <ItemBoundary key={reply.id} id={reply.id} label="thread-reply" noun="reply">
              <Muted event={reply} variant="reply">
                <ReplyCard
                  event={reply}
                  index={i + 1}
                  animationDelay={i < 15 ? i * 40 : undefined}
                />
              </Muted>
            </ItemBoundary>
          ))}
        </div>
        {button}
        {replies.length === 0 && (
          <p className="py-8 text-center text-sm text-muted">No replies yet</p>
        )}
      </div>
    </div>
    </EngagementCollectorProvider>
  );
}

/** The root note in expanded/detail form */
function RootNoteExpanded({ event }: { event: NostrEvent }) {
  const { profile } = useProfile(event.pubkey);
  const engagement = useNoteEngagement(event.id);
  const actions = useProfileNoteActions(event);
  const { openZap } = useZap();
  const navigate = useNavigate();
  const [showReplyComposer, setShowReplyComposer] = useState(false);
  const [showQuoteComposer, setShowQuoteComposer] = useState(false);

  const displayName = profile?.display_name || profile?.name || event.pubkey.slice(0, 12) + "...";
  const quoteRef = useMemo(() => parseQuoteRef(event), [event]);
  const { media: linked, text: cleanedContent, musicRefs } = useMusicNote(event);
  // A picture or a video posted as one has its file and its title in tags.
  const grant = useMediaGrant();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const tagged = useMemo(() => embedMediaForEvent(event), [event, grant]);
  const media = tagged.length > 0 ? tagged : linked;
  const title = event.kind === EVENT_KINDS.SHORT_TEXT ? undefined : event.tags.find((t) => t[0] === "title")?.[1];
  const askAI = useAskAI();
  const canAskAI = useCanAskAI(event);

  const engagementRef = useEngagementReporter(event.id, 0);

  return (
    <div ref={engagementRef}>
      {/* Author row */}
      <div className="mb-4 flex items-center gap-3">
        <button
          onClick={() => navigate(`/profile/${event.pubkey}`)}
          className="rounded-full shrink-0"
        >
          <Avatar src={profile?.picture} alt={displayName} size="md" />
        </button>
        <div className="min-w-0 flex-1">
          <button
            onClick={() => navigate(`/profile/${event.pubkey}`)}
            className="text-sm font-semibold text-heading hover:underline"
          >
            {displayName}
          </button>
          <Nip05Handle pubkey={event.pubkey} nip05={profile?.nip05} className="text-xs" />
        </div>
      </div>

      <ContentWarning event={event}>
        {title && <h3 className="mb-2 break-words text-lg font-semibold text-heading">{title}</h3>}
        {/* Content — larger text for expanded view */}
        {cleanedContent && (
          <div className="mb-3">
            <PostText
              className="text-[15px] leading-relaxed text-body"
              content={cleanedContent}
              event={event}
              suppressEventIds={quoteRef ? [quoteRef.eventId] : undefined}
            />
          </div>
        )}

        {/* Media + the post's music */}
        {(media.length > 0 || musicRefs.length > 0) && (
          <MusicPostMedia media={media} refs={musicRefs} density="expanded" heroHeight="h-[26rem]" />
        )}

        {quoteRef && (
          <QuotedNote eventId={quoteRef.eventId} relayHint={quoteRef.relayHint} pubkey={quoteRef.pubkey} />
        )}
      </ContentWarning>
      {/* Timestamp */}
      <p className="mt-3 mb-3 text-xs text-muted border-b border-border pb-3">
        {formatTime(event.created_at)}
      </p>

      {/* Engagement bar */}
      <NoteActionBar
        engagement={engagement}
        canInteract={actions.canInteract}
        canWrite={actions.canWrite}
        onReply={() => setShowReplyComposer((v) => !v)}
        onRepost={actions.repost}
        onLike={actions.like}
        onQuote={() => setShowQuoteComposer((v) => !v)}
        onZap={() => openZap({ recipientPubkey: event.pubkey, event })}
        onAskAI={canAskAI ? () => askAI(buildThreadContext(event.id)) : undefined}
      />

      {showReplyComposer && (
        <ReplyComposer
          targetPubkey={event.pubkey}
          onSend={(content) => {
            actions.reply(content);
            setShowReplyComposer(false);
          }}
          onCancel={() => setShowReplyComposer(false)}
        />
      )}

      {showQuoteComposer && (
        <ReplyComposer
          targetPubkey={event.pubkey}
          label="Quoting"
          placeholder="Add a comment…"
          onSend={(content) => {
            actions.quote(content);
            setShowQuoteComposer(false);
          }}
          onCancel={() => setShowQuoteComposer(false)}
        />
      )}
    </div>
  );
}

/** Individual reply card */
function ReplyCard({ event, index, animationDelay }: { event: NostrEvent; index: number; animationDelay?: number }) {
  const { profile } = useProfile(event.pubkey);
  const engagement = useNoteEngagement(event.id);
  const actions = useProfileNoteActions(event);
  const { openZap } = useZap();
  const navigate = useNavigate();
  const [showReplyComposer, setShowReplyComposer] = useState(false);
  const [showQuoteComposer, setShowQuoteComposer] = useState(false);

  const displayName = profile?.display_name || profile?.name || event.pubkey.slice(0, 12) + "...";

  const { media, text: cleanedContent, musicRefs } = useMusicNote(event);

  const engagementRef = useEngagementReporter(event.id, index);

  return (
    <div
      ref={engagementRef}
      className="animate-fade-in-up border-l-2 border-border pl-4 py-3"
      style={animationDelay ? { animationDelay: `${animationDelay}ms` } : undefined}
    >
      <div className="mb-2 flex items-center gap-2">
        <button
          onClick={() => navigate(`/profile/${event.pubkey}`)}
          className="rounded-full shrink-0"
        >
          <Avatar src={profile?.picture} alt={displayName} size="xs" />
        </button>
        <button
          onClick={() => navigate(`/profile/${event.pubkey}`)}
          className="text-xs font-medium text-heading hover:underline"
        >
          {displayName}
        </button>
        <span className="text-xs text-muted"><TimeAgo at={event.created_at} format={formatAgo} /></span>
      </div>

      <ContentWarning event={event}>
        {cleanedContent && (
          <div className="mb-2">
            <PostText className="text-sm leading-relaxed text-body" content={cleanedContent} event={event} />
          </div>
        )}

        {(media.length > 0 || musicRefs.length > 0) && (
          <MusicPostMedia media={media} refs={musicRefs} density="compact" heroHeight="h-[16rem]" />
        )}
      </ContentWarning>
      <NoteActionBar
        engagement={engagement}
        canInteract={actions.canInteract}
        canWrite={actions.canWrite}
        onReply={() => setShowReplyComposer((v) => !v)}
        onRepost={actions.repost}
        onLike={actions.like}
        onQuote={() => setShowQuoteComposer((v) => !v)}
        onZap={() => openZap({ recipientPubkey: event.pubkey, event })}
      />

      {showReplyComposer && (
        <ReplyComposer
          targetPubkey={event.pubkey}
          onSend={(content) => {
            actions.reply(content);
            setShowReplyComposer(false);
          }}
          onCancel={() => setShowReplyComposer(false)}
        />
      )}

      {showQuoteComposer && (
        <ReplyComposer
          targetPubkey={event.pubkey}
          label="Quoting"
          placeholder="Add a comment…"
          onSend={(content) => {
            actions.quote(content);
            setShowQuoteComposer(false);
          }}
          onCancel={() => setShowQuoteComposer(false)}
        />
      )}
    </div>
  );
}
