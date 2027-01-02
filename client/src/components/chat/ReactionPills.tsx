import { memo } from "react";
import { emojiSrc, reactionKey, shortcodeOf } from "@/features/emoji/customEmoji";
import type { ReactionPill } from "@/store/slices/reactionsSlice";

interface ReactionPillsProps {
  pills: ReactionPill[];
  /** Tap handler — same emoji you already set = un-react, otherwise add. */
  onToggle?: (content: string, emojiUrl?: string) => void;
  /** Why new reactions can't be added here; your own can still be removed. */
  addBlocked?: string | null;
  className?: string;
}

/**
 * The emoji-pill row under a chat or DM message. Pills you reacted with are
 * highlighted; tapping a pill toggles that emoji for you (when `onToggle` is
 * given). A custom `:shortcode:` is drawn with the image its own reaction
 * brought (NIP-30).
 */
export const ReactionPills = memo(function ReactionPills({
  pills,
  onToggle,
  addBlocked = null,
  className = "",
}: ReactionPillsProps) {
  if (pills.length === 0) return null;
  return (
    <div className={`flex flex-wrap gap-1 ${className}`}>
      {pills.map(({ content, emojiUrl, count, mine }) => {
        const toggle = onToggle && (mine || !addBlocked) ? onToggle : undefined;
        return (
          <button
            key={reactionKey(content, emojiUrl)}
            type="button"
            onClick={toggle ? () => toggle(content, emojiUrl) : undefined}
            disabled={!toggle}
            aria-pressed={mine}
            title={mine ? "Remove your reaction" : (addBlocked ?? "React")}
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs border transition-colors ${
              mine
                ? "bg-primary/15 border-primary/50 text-heading"
                : "bg-surface-hover border-border text-body"
            } ${toggle ? "cursor-pointer hover:border-primary/40" : "cursor-default"}`}
          >
            <ReactionEmoji content={content} url={emojiUrl} />
            {count > 1 && <span className="text-muted">{count}</span>}
          </button>
        );
      })}
    </div>
  );
});

function ReactionEmoji({ content, url }: { content: string; url?: string }) {
  const shortcode = shortcodeOf(content);
  const src = shortcode && emojiSrc(shortcode, url);
  if (!src) return <span>{content}</span>;
  return <img src={src} alt={content} className="inline-block h-5 w-5 object-contain" />;
}
