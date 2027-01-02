import { useAppSelector } from "@/store/hooks";
import { selectFeedSource } from "@/store/slices/feedPrefsSlice";
import type { FeedMeta } from "@/store/slices/feedSlice";
import { EmptyState } from "@/features/discover/components/EmptyState";
import { LoadMoreButton } from "@/features/spaces/LoadMoreButton";
import { shownFeedOrder } from "./feedOrders";
import type { FeedSourceId } from "./feedSources";

type FeedChannel = "notes" | "media" | "articles";

const EMPTY: Record<FeedSourceId, { title: (what: FeedChannel) => string; message: string }> = {
  following: {
    title: (what) => `No ${what} yet from people you follow`,
    message: "What they post shows up here.",
  },
  wired: {
    title: (what) => `No ${what} on The Wired yet`,
    message: "What anyone posts to The Wired's relay shows up here.",
  },
  everything: {
    title: (what) => `No ${what} on your relays yet`,
    message: "What anyone posts to them shows up here.",
  },
};

interface FeedPlaceholderProps {
  channelType: FeedChannel;
  meta: FeedMeta;
  onRefresh: () => void;
  onLoadMore: () => void;
}

/** In the Feed's place while it has nothing to show: still loading, out of
 *  reach, or empty. */
export function FeedPlaceholder({ channelType, meta, onRefresh, onLoadMore }: FeedPlaceholderProps) {
  const source = useAppSelector(selectFeedSource);
  const isRanked = useAppSelector((s) => shownFeedOrder(s, channelType) !== "live");

  if (meta.isRefreshing) return <FeedSkeleton channelType={channelType} />;

  // Nothing has been loaded, so this is not about "more".
  if (meta.loadMoreError && !meta.isLoadingMore && !meta.loadedTo) {
    return (
      <div role="alert">
        <EmptyState
          title={
            isRanked
              ? "Couldn't reach the server"
              : source === "wired"
                ? "Couldn't reach The Wired's relay"
                : "Couldn't reach your relays"
          }
          message="Check your connection and try again."
          action={{ label: "Retry", onClick: onRefresh }}
        />
      </div>
    );
  }

  // What was loaded holds nothing that shows here (replies, hidden people).
  if (meta.hasMore) {
    return (
      <div>
        <EmptyState title={`None of the ${isRanked ? "first" : "newest"} ${channelType} show here`} message="There may be some further down." />
        <LoadMoreButton isLoading={meta.isLoadingMore} hasMore onLoadMore={onLoadMore} error={meta.loadMoreError} />
      </div>
    );
  }

  if (isRanked) return <EmptyState title="No notes in this list" message="Choose another order, or come back later." />;

  const { title, message } = EMPTY[source];
  return <EmptyState title={title(channelType)} message={message} />;
}

const BLOCK = "rounded bg-surface-hover";

function FeedSkeleton({ channelType }: { channelType: FeedChannel }) {
  return (
    <div role="status">
      <span className="sr-only">Loading {channelType}</span>
      {channelType === "media" ? (
        <div className="grid animate-pulse grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4" aria-hidden>
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className={`aspect-square ${BLOCK}`} />
          ))}
        </div>
      ) : (
        <div className="animate-pulse space-y-4" aria-hidden>
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="rounded-xl border border-border p-4">
              <div className="flex items-center gap-3">
                <div className="h-9 w-9 rounded-full bg-surface-hover" />
                <div className={`h-2.5 w-32 ${BLOCK}`} />
              </div>
              <div className={`mt-4 h-2.5 w-full ${BLOCK}`} />
              <div className={`mt-2.5 h-2.5 w-2/3 ${BLOCK}`} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
