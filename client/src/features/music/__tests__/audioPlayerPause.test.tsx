/**
 * Pauses the music player did not ask for.
 *
 * Before #262 every `pause` event on the audio element was taken as the user
 * stopping the music. #262 first resumed any such pause once, which also
 * undid the pause that follows an output device going away: AirPods
 * disconnect, the system falls back to the Mac's speakers, and the music
 * started again out loud.
 * Asserts: the only pause undone is one that follows our own mic start (on
 * macOS, voice processing for a call can pause other media), once per start,
 * and never when a device came or went around it. Every other pause the
 * player did not ask for is a stop, as in every other player. Our own pauses
 * and the end of a track are never resumed. The Media Session "stop" action
 * stops the music.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ReactNode } from "react";
import { renderHook, act } from "@testing-library/react";
import { Provider } from "react-redux";
import { store, resetAll } from "@/store";
import { setIsPlaying } from "@/store/slices/musicSlice";
import { noteMicCaptureStart, __resetMicCaptureForTests } from "@/lib/audio/micCapture";

// The WebView's device list and Media Session, before the player registers.
const mediaDevices = new EventTarget();
const sessionHandlers = new Map<string, () => void>();
Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices });
Object.defineProperty(navigator, "mediaSession", {
  configurable: true,
  value: {
    metadata: null,
    setActionHandler: (action: string, fn: (() => void) | null) => {
      if (fn) sessionHandlers.set(action, fn);
      else sessionHandlers.delete(action);
    },
  },
});

const { useAudioPlayer, getAudio } = await import("../useAudioPlayer");

const el = getAudio();
const media = { paused: true, ended: false };
const play = vi.fn(async () => {
  media.paused = false;
});
const pause = vi.fn(() => {
  media.paused = true;
});
Object.defineProperties(el, {
  paused: { configurable: true, get: () => media.paused },
  ended: { configurable: true, get: () => media.ended },
  src: { configurable: true, get: () => "blob:track", set: () => {} },
  play: { configurable: true, value: play },
  pause: { configurable: true, value: pause },
});

function wrapper({ children }: { children: ReactNode }) {
  return <Provider store={store}>{children}</Provider>;
}

/** The WebView pausing the element by itself. */
function webviewPauses() {
  media.paused = true;
  act(() => {
    el.dispatchEvent(new Event("pause"));
  });
}

/** A device came or went (AirPods connecting or disconnecting). */
function deviceChanges() {
  mediaDevices.dispatchEvent(new Event("devicechange"));
}

/** Let the player decide what to do about a pause. */
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
}

const isPlaying = () => store.getState().music.player.isPlaying;

let unmount: () => void = () => {};
let clock = Date.now();

beforeEach(async () => {
  vi.useFakeTimers();
  clock += 600_000; // well past any mic start or device change a test left
  vi.setSystemTime(clock);
  store.dispatch(resetAll());
  __resetMicCaptureForTests();
  play.mockReset(); // drops a one-off implementation a test left unused
  media.paused = true;
  media.ended = false;
  ({ unmount } = renderHook(() => useAudioPlayer(), { wrapper }));
  act(() => {
    store.dispatch(setIsPlaying(true));
  });
  await act(async () => {});
  expect(media.paused).toBe(false);
  play.mockClear();
  pause.mockClear();
});

afterEach(() => {
  unmount();
  vi.useRealTimers();
});

describe("a pause the WebView makes on its own", () => {
  it("is a stop when nothing of ours caused it: AirPods disconnecting must not restart the music on the speakers", async () => {
    deviceChanges();
    webviewPauses();
    await settle();
    expect(play).not.toHaveBeenCalled();
    expect(isPlaying()).toBe(false);
  });

  it("is a stop even with no device change seen (an output-only device leaving)", async () => {
    webviewPauses();
    await settle();
    expect(play).not.toHaveBeenCalled();
    expect(isPlaying()).toBe(false);
  });

  it("is resumed when it follows our own mic start, and the player keeps showing as playing", async () => {
    noteMicCaptureStart();
    webviewPauses();
    await settle();
    expect(play).toHaveBeenCalledTimes(1);
    expect(media.paused).toBe(false);
    expect(isPlaying()).toBe(true);
  });

  it("is resumed once per mic start: a second pause is a stop", async () => {
    noteMicCaptureStart();
    webviewPauses();
    await settle();
    webviewPauses();
    await settle();
    expect(play).toHaveBeenCalledTimes(1);
    expect(isPlaying()).toBe(false);
  });

  it("is a stop after a mic start when a device changes just after it", async () => {
    noteMicCaptureStart();
    webviewPauses();
    deviceChanges();
    await settle();
    expect(play).not.toHaveBeenCalled();
    expect(isPlaying()).toBe(false);
  });

  it("is a stop after a mic start when a device changed just before it", async () => {
    noteMicCaptureStart();
    deviceChanges();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    webviewPauses();
    await settle();
    expect(play).not.toHaveBeenCalled();
    expect(isPlaying()).toBe(false);
  });

  it("is a stop when the mic started too long ago", async () => {
    noteMicCaptureStart();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    webviewPauses();
    await settle();
    expect(play).not.toHaveBeenCalled();
    expect(isPlaying()).toBe(false);
  });

  it("is a stop when resuming is refused", async () => {
    play.mockImplementationOnce(async () => {
      throw new DOMException("needs a gesture", "NotAllowedError");
    });
    noteMicCaptureStart();
    webviewPauses();
    await settle();
    expect(isPlaying()).toBe(false);
  });
});

describe("pauses that are real stops", () => {
  it("the user's own pause is never resumed", async () => {
    noteMicCaptureStart();
    act(() => {
      store.dispatch(setIsPlaying(false));
    });
    expect(pause).toHaveBeenCalledTimes(1);
    act(() => {
      el.dispatchEvent(new Event("pause"));
    });
    await settle();
    expect(play).not.toHaveBeenCalled();
    expect(isPlaying()).toBe(false);
  });

  it("the end of a track is not resumed", async () => {
    noteMicCaptureStart();
    media.ended = true;
    webviewPauses();
    await settle();
    expect(play).not.toHaveBeenCalled();
    expect(isPlaying()).toBe(false);
  });

  it("a pause that was already undone by a play changes nothing", async () => {
    act(() => {
      el.dispatchEvent(new Event("pause"));
    });
    await settle();
    expect(play).not.toHaveBeenCalled();
    expect(isPlaying()).toBe(true);
  });
});

describe("Media Session", () => {
  it("the stop action stops the music", () => {
    act(() => {
      sessionHandlers.get("stop")?.();
    });
    expect(sessionHandlers.has("stop")).toBe(true);
    expect(isPlaying()).toBe(false);
  });
});
