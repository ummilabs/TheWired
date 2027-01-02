import { useRef } from "react";
import { useAppSelector } from "@/store/hooks";
import { parseChannelIdPart } from "@/features/spaces/spaceSelectors";
import { NotesFeed } from "@/features/spaces/NotesFeed";
import { MediaFeed } from "@/features/spaces/MediaFeed";
import { LongFormView } from "@/features/longform/LongFormView";
import { selectFeedSource } from "@/store/slices/feedPrefsSlice";
import { EmptyState } from "@/features/discover/components/EmptyState";
import { FeedSourcePicker } from "./FeedSourcePicker";
import { switchFeedSource } from "./switchFeedSource";

const CHANNEL_COMPONENTS: Record<string, React.ComponentType> = {
  notes: NotesFeed,
  media: MediaFeed,
  articles: LongFormView,
};

export function FriendsFeedPanel() {
  const activeChannelId = useAppSelector((s) => s.spaces.activeChannelId);
  const followCount = useAppSelector((s) => s.identity.followList.length);
  const source = useAppSelector(selectFeedSource);
  const channelIdPart = parseChannelIdPart(activeChannelId);

  // Track visited channels for keep-alive rendering
  const visitedRef = useRef(new Set<string>());
  if (channelIdPart) {
    visitedRef.current.add(channelIdPart);
  }

  if (source === "following" && followCount === 0) {
    return (
      <div className="flex flex-1 flex-col overflow-hidden">
        <div className="flex items-center gap-2 border-b border-border px-5 py-2.5">
          <FeedSourcePicker />
        </div>
        <div className="flex flex-1 items-center justify-center">
          <EmptyState
            title="You don't follow anyone yet"
            message="What the people you follow post shows up here."
            action={{ label: "See what's on The Wired", onClick: () => switchFeedSource("wired") }}
          />
        </div>
      </div>
    );
  }

  return (
    <>
      {[...visitedRef.current].map((type) => {
        const Component = CHANNEL_COMPONENTS[type];
        if (!Component) return null;

        const isActive = type === channelIdPart;
        return (
          <div
            key={type}
            className={isActive ? "flex flex-1 overflow-hidden" : "hidden"}
          >
            <Component />
          </div>
        );
      })}
    </>
  );
}
