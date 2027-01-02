import { ArrowUp } from "lucide-react";
import { useAppSelector } from "@/store/hooks";
import { showWaiting } from "@/lib/nostr/feedPager";
import { selectWaitingCount } from "./friendsFeedSelectors";

interface NewPostsButtonProps {
  channelType: "notes" | "media" | "articles";
  feedKey: string;
  /** The list's scroller: the new posts are at its top. */
  scroller: HTMLElement | null;
}

/** Over the top of the list, once something came in that waits for the reader. */
export function NewPostsButton({ channelType, feedKey, scroller }: NewPostsButtonProps) {
  const count = useAppSelector(selectWaitingCount[channelType]);
  if (count === 0) return null;
  const noun = channelType === "media" ? "post" : channelType.slice(0, -1);
  return (
    // Takes no room: it lies over the list that comes after it.
    <div className="relative z-20">
      <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
        <button
          type="button"
          onClick={() => {
            showWaiting(feedKey);
            scroller?.scrollTo({ top: 0 });
          }}
          className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border-light bg-panel px-3.5 py-1.5 text-xs font-medium text-heading shadow-lg transition-colors hover:bg-card"
        >
          <ArrowUp size={13} />
          {count > 99 ? "99+" : count} new {noun}
          {count === 1 ? "" : "s"}
        </button>
      </div>
    </div>
  );
}
