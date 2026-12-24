import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { attachVideoSource, isHlsDriven } from "@/lib/media/hls";

/**
 * Attaches `src` to a player's element and says when it cannot be played.
 * `retry` attaches it again and carries on from where playback stopped.
 * Give `onError` to the element: it covers plain files and native HLS, where
 * the element is the only one that hears about a failure.
 */
export function useVideoSource(videoRef: RefObject<HTMLVideoElement | null>, src: string) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const resumeAt = useRef(0);
  const retrying = useRef(false);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return;
    const resume = () => {
      const at = resumeAt.current;
      if (at > 0 && Number.isFinite(video.duration) && at < video.duration) video.currentTime = at;
      void video.play()?.catch(() => {});
    };
    if (retrying.current) video.addEventListener("loadedmetadata", resume, { once: true });
    retrying.current = false;
    const detach = attachVideoSource(video, src, {
      isHls: src.includes("m3u8"),
      onFatalError: () => setFailedSrc(src),
    });
    return () => {
      video.removeEventListener("loadedmetadata", resume);
      detach();
    };
  }, [videoRef, src, attempt]);

  // Kept while playing: a failed stream has already let go of the element.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    resumeAt.current = 0;
    const remember = () => {
      if (video.currentTime > 0) resumeAt.current = video.currentTime;
    };
    video.addEventListener("timeupdate", remember);
    return () => video.removeEventListener("timeupdate", remember);
  }, [videoRef, src]);

  const onError = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement>) => {
      if (!isHlsDriven(e.currentTarget)) setFailedSrc(src);
    },
    [src],
  );

  const retry = useCallback(() => {
    retrying.current = true;
    setFailedSrc(null);
    setAttempt((n) => n + 1);
  }, []);

  return { failed: failedSrc !== null && failedSrc === src, onError, retry };
}
