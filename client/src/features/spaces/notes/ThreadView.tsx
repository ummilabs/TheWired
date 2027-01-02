import { memo, useRef } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Avatar } from "../../../components/ui/Avatar";
import { PostText } from "@/features/translate/PostText";
import { Muted } from "../../../components/content/Muted";
import { useReplyFold } from "../../../components/content/ReplyFold";
import { useProfile } from "../../profile/useProfile";
import { useUserPopover } from "../../profile/UserPopoverContext";
import { useNoteThread } from "../useNoteThread";
import { ReplyIndicator } from "./ReplyIndicator";
import { parseThreadRef } from "../noteParser";
import type { NostrEvent } from "../../../types/nostr";
import { ContentWarning } from "@/components/content/ContentWarning";
import { MusicPostMedia } from "@/components/content/MusicPostMedia";
import { useMusicNote } from "@/lib/media/useNoteMedia";

interface ThreadViewProps {
  note: NostrEvent;
  expanded: boolean;
  onToggle: () => void;
}

const ThreadReply = memo(function ThreadReply({ event, rootId }: { event: NostrEvent; rootId: string }) {
  const { profile } = useProfile(event.pubkey);
  const { openUserPopover } = useUserPopover();
  const avatarRef = useRef<HTMLButtonElement>(null);
  const name = profile?.display_name || profile?.name || event.pubkey.slice(0, 8) + "...";
  const date = new Date(event.created_at * 1000);
  const timeStr = date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  const threadRef = parseThreadRef(event);
  const isNestedReply = threadRef.replyId !== null && threadRef.replyId !== rootId;
  const { media, text, musicRefs } = useMusicNote(event);

  return (
    <div className="border-l-2 border-border pl-4 py-2.5">
      {isNestedReply && threadRef.mentionedPubkeys[0] && (
        <ReplyIndicator pubkey={threadRef.mentionedPubkeys[0]} />
      )}
      <div className="flex items-center gap-2 mb-1">
        <button
          ref={avatarRef}
          type="button"
          onClick={() => {
            if (avatarRef.current) openUserPopover(event.pubkey, avatarRef.current);
          }}
          className="cursor-pointer"
        >
          <Avatar src={profile?.picture} alt={name} size="xs" />
        </button>
        <span className="text-xs font-medium text-heading">{name}</span>
        <span className="text-xs text-muted">{timeStr}</span>
      </div>
      <ContentWarning event={event}>
        {text && (
          <PostText
            className="text-sm leading-relaxed text-body"
            content={text}
            event={event}
            onMentionClick={openUserPopover}
          />
        )}
        {(media.length > 0 || musicRefs.length > 0) && (
          <MusicPostMedia media={media} refs={musicRefs} density="compact" heroHeight="h-[16rem]" />
        )}
      </ContentWarning>
    </div>
  );
});

export const ThreadView = memo(function ThreadView({
  note,
  expanded,
  onToggle,
}: ThreadViewProps) {
  const { replies, replyCount, circle } = useNoteThread(note.id, expanded, parseThreadRef(note).rootId);

  if (replyCount === 0 && !expanded) return null;

  return (
    <div className="mt-3">
      <button
        onClick={onToggle}
        className="flex items-center gap-1.5 text-xs text-soft transition-colors hover:text-heading"
      >
        {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        <span>
          {expanded
            ? "Hide replies"
            : `Show ${replyCount} ${replyCount === 1 ? "reply" : "replies"}`}
        </span>
      </button>

      {expanded && replies.length > 0 && <Replies note={note} replies={replies} circle={circle} />}
    </div>
  );
});

function Replies({
  note,
  replies,
  circle,
}: Pick<ThreadViewProps, "note"> & Pick<ReturnType<typeof useNoteThread>, "replies" | "circle">) {
  const { list, button } = useReplyFold(note.id, note.pubkey, replies, circle);
  return (
    <div className="mt-2.5 space-y-1">
      {list.map((reply) => (
        <Muted key={reply.id} event={reply} variant="reply">
          <ThreadReply event={reply} rootId={note.id} />
        </Muted>
      ))}
      {button}
    </div>
  );
}
