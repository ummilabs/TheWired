/**
 * Pauses the music player did not ask for.
 *
 * pre-fix: every `pause` event on the audio element was taken as the user
 * stopping the music. A WebView pauses a playing element on its own on an
 * audio route change (an AirPlay speaker dropping, the mic starting voice
 * processing for a call) or an interruption, so the music stopped and stayed
 * stopped.
 * post-fix asserts: such a pause is resumed once; a second one straight
 * after, or a resume that is refused, is accepted as a stop; our own pauses
 * and the end of a track are never resumed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ReactNode } from "react";
import { renderHook, act } from "@testing-library/react";
import { Provider } from "react-redux";
import { store, resetAll } from "@/store";
import { setIsPlaying } from "@/store/slices/musicSlice";
import { useAudioPlayer, getAudio } from "../useAudioPlayer";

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

const isPlaying = () => store.getState().music.player.isPlaying;

let now = 1_000_000;
let unmount: () => void = () => {};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  now += 60_000; // well past the previous test's resume
  vi.setSystemTime(now);
  store.dispatch(resetAll());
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

describe("a pause the player did not ask for", () => {
  it("is resumed, and the player keeps showing as playing", async () => {
    webviewPauses();
    await act(async () => {});
    expect(play).toHaveBeenCalledTimes(1);
    expect(media.paused).toBe(false);
    expect(isPlaying()).toBe(true);
  });

  it("is accepted as a stop when it comes again straight after the resume", async () => {
    webviewPauses();
    await act(async () => {});
    vi.setSystemTime(now + 300);
    webviewPauses();
    expect(play).toHaveBeenCalledTimes(1);
    expect(isPlaying()).toBe(false);
  });

  it("is accepted as a stop when resuming is refused", async () => {
    play.mockImplementationOnce(async () => {
      throw new DOMException("needs a gesture", "NotAllowedError");
    });
    webviewPauses();
    await act(async () => {});
    expect(isPlaying()).toBe(false);
  });
});

describe("pauses that are real stops", () => {
  it("the user's own pause is never resumed", async () => {
    act(() => {
      store.dispatch(setIsPlaying(false));
    });
    expect(pause).toHaveBeenCalledTimes(1);
    act(() => {
      el.dispatchEvent(new Event("pause"));
    });
    await act(async () => {});
    expect(play).not.toHaveBeenCalled();
    expect(isPlaying()).toBe(false);
  });

  it("the end of a track is not resumed", () => {
    media.ended = true;
    webviewPauses();
    expect(play).not.toHaveBeenCalled();
    expect(isPlaying()).toBe(false);
  });

  it("a pause that was already undone by a play changes nothing", () => {
    act(() => {
      el.dispatchEvent(new Event("pause"));
    });
    expect(play).not.toHaveBeenCalled();
    expect(isPlaying()).toBe(true);
  });
});
