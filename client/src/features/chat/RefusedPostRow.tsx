import { AlertCircle } from "lucide-react";
import { RichContent } from "../../components/content/RichContent";
import { ItemBoundary } from "@/components/ui/ErrorBoundary";
import { postRefusal, slowModeEnd } from "../spaces/postingLimits";
import type { RefusedPost } from "../../store/slices/spacePostsSlice";

interface RefusedPostRowProps {
  post: RefusedPost;
  /** Absent while sending it again would be refused the same way. */
  onRetry?: () => void;
  onDiscard: () => void;
}

/** A message the space's relay refused: what was written, why it isn't in the
 *  channel, and a way to send it again or let it go. */
export function RefusedPostRow({ post, onRetry, onDiscard }: RefusedPostRowProps) {
  const { event, message } = post;
  const isEdit = event.tags.some((t) => t[0] === "e" && t[3] === "edit");
  // Until when is counted down at the composer; standing still here it would soon be wrong.
  const why = slowModeEnd(message) ? "Slow mode is on." : postRefusal(message);
  return (
    <div className="px-5 py-1.5">
      <div className="text-sm text-soft opacity-60">
        <ItemBoundary id={event.id} label="chat-refused" noun="message">
          <RichContent
            content={event.content}
            emojiTags={event.tags.filter((t) => t[0] === "emoji")}
            event={event}
            layout="message"
          />
        </ItemBoundary>
      </div>
      <div role="alert" className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-red-400">
        <AlertCircle size={12} className="shrink-0" />
        <span>
          {isEdit ? "Edit not saved." : "Not sent."} {why}
        </span>
        {onRetry && (
          <button type="button" onClick={onRetry} className="font-medium hover:text-red-300">
            Try again
          </button>
        )}
        <button type="button" onClick={onDiscard} className="text-muted hover:text-soft">
          Discard
        </button>
      </div>
    </div>
  );
}
