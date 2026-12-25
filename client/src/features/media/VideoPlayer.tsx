import { useRef } from "react";
import { useVideoSource } from "./useVideoSource";
import { VideoError } from "./VideoError";

interface VideoPlayerProps {
  src: string;
  poster?: string;
  className?: string;
}

export function VideoPlayer({ src, poster, className }: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const { failed, onError, retry } = useVideoSource(videoRef, src);

  return (
    <div className="relative">
      <video
        ref={videoRef}
        poster={poster}
        controls
        playsInline
        onError={onError}
        className={className ?? "h-full w-full rounded-lg bg-black"}
      />
      {failed && <VideoError onRetry={retry} />}
    </div>
  );
}
