import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/** A stand-in for the hls.js default export that records what was done to it. */
const hls = vi.hoisted(() => {
  const state = {
    supported: true,
    imports: 0,
    instances: [] as Array<{
      loadSource: ReturnType<typeof vi.fn>;
      attachMedia: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
      startLoad: ReturnType<typeof vi.fn>;
      recoverMediaError: ReturnType<typeof vi.fn>;
      config: { autoStartLoad?: boolean };
      handlers: Record<string, (event: string, data: { fatal: boolean; type?: string }) => void>;
    }>,
  };
  class FakeHls {
    static Events = { ERROR: "hlsError", MANIFEST_PARSED: "parsed", FRAG_BUFFERED: "buffered" };
    static isSupported() {
      return state.supported;
    }
    loadSource = vi.fn();
    attachMedia = vi.fn();
    destroy = vi.fn();
    startLoad = vi.fn();
    recoverMediaError = vi.fn();
    handlers: Record<string, (event: string, data: { fatal: boolean; type?: string }) => void> = {};
    constructor(public config: { autoStartLoad?: boolean }) {
      state.instances.push(this);
    }
    on(event: string, fn: (event: string, data: { fatal: boolean; type?: string }) => void) {
      this.handlers[event] = fn;
    }
  }
  return { state, FakeHls };
});

vi.mock("hls.js", () => {
  hls.state.imports += 1;
  return { default: hls.FakeHls };
});

import { attachVideoSource, isHlsDriven, loadHls } from "../hls";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("attachVideoSource", () => {
  let video: HTMLVideoElement;

  beforeEach(() => {
    video = document.createElement("video");
    hls.state.supported = true;
    hls.state.instances.length = 0;
  });

  it("assigns a plain file directly and never touches hls.js", async () => {
    const cleanup = attachVideoSource(video, "https://cdn.example/clip.mp4", { isHls: false });
    await flush();

    expect(video.src).toBe("https://cdn.example/clip.mp4");
    expect(hls.state.instances).toHaveLength(0);
    expect(() => cleanup()).not.toThrow();
  });

  it("attaches hls.js for a manifest where MSE is supported", async () => {
    attachVideoSource(video, "https://cdn.example/live.m3u8", { isHls: true });
    await flush();

    expect(hls.state.instances).toHaveLength(1);
    expect(hls.state.instances[0].loadSource).toHaveBeenCalledWith("https://cdn.example/live.m3u8");
    expect(hls.state.instances[0].attachMedia).toHaveBeenCalledWith(video);
    expect(video.getAttribute("src")).toBeNull();
  });

  it("hands the manifest to the element where MSE is not supported (native HLS)", async () => {
    hls.state.supported = false;
    attachVideoSource(video, "https://cdn.example/live.m3u8", { isHls: true });
    await flush();

    expect(hls.state.instances).toHaveLength(0);
    expect(video.src).toBe("https://cdn.example/live.m3u8");
  });

  it("cleanup before the library arrives cancels the attach", async () => {
    const cleanup = attachVideoSource(video, "https://cdn.example/live.m3u8", { isHls: true });
    cleanup();
    await flush();

    expect(hls.state.instances).toHaveLength(0);
    expect(video.getAttribute("src")).toBeNull();
  });

  it("cleanup after attach destroys the instance", async () => {
    const cleanup = attachVideoSource(video, "https://cdn.example/live.m3u8", { isHls: true });
    await flush();
    cleanup();

    expect(hls.state.instances[0].destroy).toHaveBeenCalledTimes(1);
  });

  it("reports only fatal hls.js errors", async () => {
    const onFatalError = vi.fn();
    attachVideoSource(video, "https://cdn.example/live.m3u8", { isHls: true, onFatalError });
    await flush();

    const onError = hls.state.instances[0].handlers.hlsError;
    onError("hlsError", { fatal: false });
    expect(onFatalError).not.toHaveBeenCalled();
    onError("hlsError", { fatal: true });
    expect(onFatalError).toHaveBeenCalledTimes(1);
  });

  it("imports the library once however many players ask", async () => {
    const before = hls.state.imports;
    await Promise.all([loadHls(), loadHls(), loadHls()]);
    attachVideoSource(video, "a.m3u8", { isHls: true });
    attachVideoSource(document.createElement("video"), "b.m3u8", { isHls: true });
    await flush();

    expect(hls.state.imports - before).toBeLessThanOrEqual(1);
    expect(hls.state.instances).toHaveLength(2);
  });
});

describe("recovering a stream", () => {
  let video: HTMLVideoElement;
  let onFatalError: ReturnType<typeof vi.fn<() => void>>;

  async function attach(options: { deferLoad?: boolean } = {}) {
    attachVideoSource(video, "https://cdn.example/live.m3u8", { isHls: true, onFatalError, ...options });
    await flush();
    const player = hls.state.instances[0];
    const emit = (event: string, data: { fatal: boolean; type?: string } = { fatal: false }) =>
      player.handlers[event](event, data);
    return { player, emit };
  }
  const network = { fatal: true, type: "networkError" };
  const media = { fatal: true, type: "mediaError" };

  beforeEach(() => {
    video = document.createElement("video");
    onFatalError = vi.fn<() => void>();
    hls.state.supported = true;
    hls.state.instances.length = 0;
  });
  afterEach(() => vi.useRealTimers());

  it("resumes loading after a dropped connection, and gives up when nothing more arrives", async () => {
    const { player, emit } = await attach();
    vi.useFakeTimers();
    emit("parsed");
    for (let i = 1; i <= 2; i++) {
      emit("hlsError", network);
      vi.advanceTimersByTime(5000);
      expect(player.startLoad).toHaveBeenCalledTimes(i);
    }
    expect(onFatalError).not.toHaveBeenCalled();
    emit("hlsError", network);
    expect(onFatalError).toHaveBeenCalledTimes(1);
    expect(player.destroy).toHaveBeenCalled();
    expect(isHlsDriven(video)).toBe(false);
  });

  it("starts counting again once a segment has arrived", async () => {
    const { emit } = await attach();
    vi.useFakeTimers();
    emit("parsed");
    for (let i = 0; i < 5; i++) {
      emit("hlsError", network);
      vi.advanceTimersByTime(5000);
      emit("buffered");
    }
    expect(onFatalError).not.toHaveBeenCalled();
  });

  it("does not retry a manifest that could not be read", async () => {
    const { player, emit } = await attach();
    emit("hlsError", network);
    expect(player.startLoad).not.toHaveBeenCalled();
    expect(onFatalError).toHaveBeenCalledTimes(1);
  });

  it("resets the decoder for a media error, from hls.js or from the element, a limited number of times", async () => {
    const { player, emit } = await attach();
    expect(isHlsDriven(video)).toBe(true);
    emit("parsed");
    emit("hlsError", media);
    video.dispatchEvent(new Event("error"));
    expect(player.recoverMediaError).toHaveBeenCalledTimes(2);
    expect(onFatalError).not.toHaveBeenCalled();
    emit("hlsError", media);
    expect(onFatalError).toHaveBeenCalledTimes(1);
  });

  it("counts decoder resets again once playback has moved on", async () => {
    const { emit } = await attach();
    emit("parsed");
    for (let i = 1; i <= 5; i++) {
      video.currentTime = i * 60;
      emit("hlsError", media);
    }
    expect(onFatalError).not.toHaveBeenCalled();
  });

  it("gives up at once on a stream with no codec this browser can decode", async () => {
    // hls.js reports it as a media error before any level is parsed, and says
    // nothing more after recoverMediaError().
    const { player, emit } = await attach();
    emit("hlsError", media);
    expect(player.recoverMediaError).not.toHaveBeenCalled();
    expect(onFatalError).toHaveBeenCalledTimes(1);
  });

  it("does not resume after the player has gone", async () => {
    const cleanup = attachVideoSource(video, "https://cdn.example/live.m3u8", { isHls: true });
    await flush();
    const player = hls.state.instances[0];
    vi.useFakeTimers();
    player.handlers.parsed("parsed", { fatal: false });
    player.handlers.hlsError("hlsError", network);
    cleanup();
    vi.advanceTimersByTime(5000);
    expect(player.startLoad).not.toHaveBeenCalled();
  });

  it("deferLoad fetches no segment until play", async () => {
    const { player } = await attach({ deferLoad: true });
    expect(player.config.autoStartLoad).toBe(false);
    expect(player.startLoad).not.toHaveBeenCalled();
    video.dispatchEvent(new Event("play"));
    video.dispatchEvent(new Event("play"));
    expect(player.startLoad).toHaveBeenCalledTimes(1);
  });
});
