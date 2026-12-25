/**
 * hls.js, loaded on demand.
 *
 * The library is about half a megabyte minified and only matters when an HLS
 * (`.m3u8`) source is actually played somewhere without native support, so it
 * must never be a static import. This is the only module that imports it:
 * video components attach a source through `attachVideoSource`, and the audio
 * player takes the constructor from `loadHls`. A download that fails is not
 * kept, so the next source that needs the library fetches it again.
 */
import type Hls from "hls.js";
import { preloadable } from "@/lib/lazyPreload";

const loadHlsModule = preloadable(() => import("hls.js"));

/** The hls.js constructor. One shared import however many players ask. */
export async function loadHls(): Promise<typeof Hls> {
  return (await loadHlsModule()).default;
}

export interface AttachVideoSourceOptions {
  /** Whether `src` is an HLS manifest. Each player keeps its own detection. */
  isHls: boolean;
  /** Called once when an HLS source has failed for good (see Recovery below). */
  onFatalError?: () => void;
  /**
   * Fetch only the manifest of an HLS source until the reader presses play.
   * For players in a feed: otherwise every stream scrolled past starts
   * downloading segments. The poster has to stand in for the first frame.
   */
  deferLoad?: boolean;
}

/** Fatal errors in a row, with no progress in between, before giving up. */
const MAX_RECOVERIES = 2;
const RECOVERY_DELAY_MS = 1000;
/** Seconds played past a decoder reset after which the next one counts as new. */
const DECODER_OK_AFTER_S = 10;

/** Elements whose errors hls.js playback handles here, not the component. */
const hlsDriven = new WeakSet<HTMLVideoElement>();

/** True while an `error` event of `video` is dealt with by `attachVideoSource`. */
export function isHlsDriven(video: HTMLVideoElement): boolean {
  return hlsDriven.has(video);
}

/**
 * Point `video` at `src`. A plain file is assigned directly. An HLS manifest
 * goes through hls.js where Media Source Extensions are available, and is
 * handed to the element otherwise (WebKit plays HLS natively). Returns a
 * cleanup that also cancels an attach still waiting for the library.
 *
 * For a manifest the source is attached once the library has arrived, not
 * before this returns. A `play()` issued in between is not lost: the element
 * has no source yet, so it stays in its "playing requested" state and starts
 * when the source is attached (checked in Chromium and WebKit). What does
 * differ is the promise that `play()` returned: Chromium resolves it when
 * playback starts, WebKit rejects it with AbortError at the moment the source
 * is assigned and plays anyway. Callers must not leave that promise unhandled.
 *
 * Recovery: hls.js retries single requests itself and calls an error fatal
 * once it has given up. A stream that was already loading is then resumed (a
 * dropped connection) or has its decoder reset (a bad segment), a few times;
 * a manifest that cannot be read, or lists nothing this browser can decode, is
 * not, so a dead link fails at once.
 */
export function attachVideoSource(
  video: HTMLVideoElement,
  src: string,
  { isHls, onFatalError, deferLoad }: AttachVideoSourceOptions,
): () => void {
  if (!isHls) {
    video.src = src;
    return () => {};
  }

  let cancelled = false;
  let hls: Hls | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let networkTries = 0;
  let mediaTries = 0;
  let lastResetAt = 0;
  let manifestRead = false;

  const stop = () => {
    cancelled = true;
    clearTimeout(timer);
    hlsDriven.delete(video);
    video.removeEventListener("error", recoverMedia);
    video.removeEventListener("play", startLoad);
    hls?.destroy();
    hls = null;
  };
  const giveUp = () => {
    stop();
    onFatalError?.();
  };
  function startLoad() {
    video.removeEventListener("play", startLoad);
    hls?.startLoad();
  }
  function recoverMedia() {
    // Loading again proves nothing here (the bad segment loads fine), playing does.
    if (video.currentTime > lastResetAt + DECODER_OK_AFTER_S) mediaTries = 0;
    lastResetAt = video.currentTime;
    // With no manifest there is nothing to reset, and hls.js would stay silent.
    if (manifestRead && mediaTries++ < MAX_RECOVERIES) hls?.recoverMediaError();
    else giveUp();
  }

  loadHls().then(
    (HlsCtor) => {
      if (cancelled) return;
      if (!HlsCtor.isSupported()) {
        video.src = src;
        return;
      }
      const player = new HlsCtor({ enableWorker: true, lowLatencyMode: false, autoStartLoad: !deferLoad });
      hls = player;
      player.on(HlsCtor.Events.MANIFEST_PARSED, () => {
        manifestRead = true;
      });
      player.on(HlsCtor.Events.FRAG_BUFFERED, () => {
        networkTries = 0;
      });
      player.on(HlsCtor.Events.ERROR, (_event, data) => {
        if (!data.fatal || cancelled) return;
        const type: string = data.type;
        if (type === "mediaError") {
          recoverMedia();
        } else if (type === "networkError" && manifestRead && networkTries < MAX_RECOVERIES) {
          networkTries += 1;
          clearTimeout(timer);
          timer = setTimeout(() => hls?.startLoad(), RECOVERY_DELAY_MS * networkTries);
        } else {
          giveUp();
        }
      });
      hlsDriven.add(video);
      video.addEventListener("error", recoverMedia);
      player.loadSource(src);
      player.attachMedia(video);
      if (deferLoad) {
        // Play may have been pressed while the library was on its way.
        if (video.paused) video.addEventListener("play", startLoad);
        else startLoad();
      }
    },
    () => {
      // The library could not be fetched. Let the element try: it plays where
      // HLS is native, and elsewhere raises the normal media error.
      if (!cancelled) video.src = src;
    },
  );

  return stop;
}
