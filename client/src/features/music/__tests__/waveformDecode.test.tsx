/**
 * Waveform decoding never opens an audio output.
 *
 * pre-fix: every track's waveform was decoded in a fresh live AudioContext,
 * which starts an output stream on the current speaker and closes it again.
 * On a Mac playing to a HomePod that is an AirPlay stream per track, next to
 * the music itself.
 * post-fix asserts: the decode runs in an OfflineAudioContext; a live context
 * is only the fallback where there is no offline one, and is closed after.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { makeTrack } from "@/__tests__/fixtures/music";
import { useWaveform } from "../panel/useWaveform";

const samples = new Float32Array(1200).map((_, i) => Math.sin(i / 10));
const audioBuffer = { getChannelData: () => samples };
const trackAt = (url: string) => makeTrack("a".repeat(64), "song", { variants: [{ url, mimeType: "audio/mpeg" }] });

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("waveform decode", () => {
  it("uses an OfflineAudioContext and never builds a live one", async () => {
    stubFetch();
    const offline = vi.fn();
    const live = vi.fn();
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        constructor(...args: unknown[]) {
          offline(...args);
        }
        decodeAudioData = async () => audioBuffer;
      },
    );
    vi.stubGlobal(
      "AudioContext",
      class {
        constructor() {
          live();
        }
      },
    );

    const { result } = renderHook(() => useWaveform(trackAt("https://x/offline.mp3"), false));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(offline).toHaveBeenCalledTimes(1);
    expect(live).not.toHaveBeenCalled();
  });

  it("falls back to a live context where there is no offline one, and closes it", async () => {
    stubFetch();
    vi.stubGlobal("OfflineAudioContext", undefined);
    const close = vi.fn(async () => {});
    vi.stubGlobal(
      "AudioContext",
      class {
        decodeAudioData = async () => audioBuffer;
        close = close;
      },
    );

    const { result } = renderHook(() => useWaveform(trackAt("https://x/live.mp3"), false));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(result.current.error).toBeNull();
  });
});
