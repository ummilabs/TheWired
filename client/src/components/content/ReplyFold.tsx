import { useMemo, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useRetainedState } from "@/hooks/useRetainedState";
import { foldReplies } from "@/lib/content/replies";
import { useAppSelector } from "@/store/hooks";
import type { NostrEvent } from "@/types/nostr";

interface ReplyFoldOptions {
  /** All that is known of the conversation, where `replies` is only a part. */
  thread?: readonly NostrEvent[];
  /** Who is no stranger here, followed or not: the members of a space. */
  circle?: readonly string[];
}

/**
 * The replies to a note as every list of them shows them: `list` is what to
 * render, `button` brings out those of people the reader does not follow
 * (`foldReplies` has the rule). A muted reply is in the list like any other;
 * wrap each in `<Muted>`.
 */
export function useReplyFold(
  noteId: string,
  author: string | undefined,
  replies: readonly NostrEvent[],
  { thread, circle }: ReplyFoldOptions = {},
): { list: NostrEvent[]; button: ReactNode } {
  const me = useAppSelector((s) => s.identity.pubkey);
  const follows = useAppSelector((s) => s.identity.followList);
  const [open, setOpen] = useRetainedState(`strangers:${noteId}`, false);

  const { shown, folded } = useMemo(() => {
    const reader = { me, author, circle: new Set([...follows, ...(circle ?? [])]), strangers: follows.length === 0 };
    return foldReplies(replies, reader, thread);
  }, [replies, thread, me, author, follows, circle]);
  const list = useMemo(() => (open ? [...shown, ...folded] : shown), [open, shown, folded]);

  const Chevron = open ? ChevronUp : ChevronDown;
  return {
    list,
    button: folded.length > 0 && (
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="mt-3 flex items-center gap-1.5 text-xs text-soft transition-colors hover:text-heading"
      >
        <Chevron size={14} aria-hidden="true" />
        {open ? "Hide" : "Show"} {folded.length} {folded.length === 1 ? "reply" : "replies"} from people you don't follow
      </button>
    ),
  };
}
