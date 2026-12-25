import { useMemo, useState } from "react";
import { useAppSelector } from "../../store/hooks";
import { useEventsByIds } from "../../store/eventSelectors";
import { VideoCard } from "./VideoCard";
import { VideoPlayer } from "./VideoPlayer";
import { parseVideoEvent, selectVideoSource } from "./imetaParser";
import { useMediaGrant } from "@/lib/media/mediaGrant";
import type { NostrEvent } from "../../types/nostr";
import { X } from "lucide-react";
import { ContentWarning } from "@/components/content/ContentWarning";
import { mutedBy, selectMuteRules } from "@/lib/content/muted";
import { useAppSetting } from "@/features/settings/useAppSetting";
import { ItemBoundary } from "@/components/ui/ErrorBoundary";

/** Parses the event inside the item boundary, so a malformed one costs only its own tile. */
function ReelTile({ event, onOpen }: { event: NostrEvent; onOpen: (event: NostrEvent) => void }) {
  // Click-to-load: opening the reel is the click, the picture waits for it.
  const autoLoad = useAppSetting("autoLoadMedia");
  const video = parseVideoEvent(event);
  return <VideoCard video={autoLoad ? video : { ...video, thumbnail: undefined }} onClick={() => onOpen(event)} />;
}

export function ReelsView() {
  // Re-render (re-tokenize video URLs) when the media grant arrives.
  useMediaGrant();
  const activeSpaceId = useAppSelector((s) => s.spaces.activeSpaceId);
  const reelIds = useAppSelector((s) => s.events.reels[activeSpaceId ?? "global"]);
  const loadedReels = useEventsByIds(reelIds);
  const rules = useAppSelector(selectMuteRules);
  const reelEvents = useMemo(
    () => loadedReels.filter((e) => !mutedBy(e, rules)).sort((a, b) => b.created_at - a.created_at),
    [loadedReels, rules],
  );
  const [activeVideo, setActiveVideo] = useState<NostrEvent | null>(null);

  if (activeVideo) {
    const video = parseVideoEvent(activeVideo);
    const sourceUrl = selectVideoSource(video.variants);

    return (
      <div className="flex flex-1 flex-col items-center justify-center bg-black">
        <div className="relative w-full max-w-md">
          <button
            onClick={() => setActiveVideo(null)}
            className="absolute right-2 top-2 z-20 rounded-xl bg-black/50 p-1 text-white hover:bg-black/70 transition-colors"
          >
            <X size={20} />
          </button>
          {sourceUrl ? (
            <VideoPlayer
              src={sourceUrl}
              poster={video.thumbnail}
              className="aspect-[9/16] w-full rounded-lg bg-black"
            />
          ) : (
            <div className="flex aspect-[9/16] w-full items-center justify-center rounded-lg bg-panel">
              <p className="text-sm text-muted">No playable source</p>
            </div>
          )}
          {video.title && (
            <p className="mt-2 text-center text-sm text-white">
              {video.title}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto p-4">
      {reelEvents.length === 0 ? (
        <div className="flex h-full items-center justify-center">
          <p className="text-sm text-muted">No videos yet</p>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
          {reelEvents.map((event) => (
            <ItemBoundary key={event.id} id={event.id} label="reel-tile" noun="video">
              <ContentWarning event={event} shape="tall">
                <ReelTile event={event} onOpen={setActiveVideo} />
              </ContentWarning>
            </ItemBoundary>
          ))}
        </div>
      )}
    </div>
  );
}
