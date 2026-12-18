/**
 * The shared AudioContext (call tones, mic level meter) runs only while used.
 *
 * pre-fix: once the first click unlocked it, the context ran for the rest of
 * the session, holding an output stream open on the speaker (on a Mac playing
 * to a HomePod, a second AirPlay stream next to the music).
 * post-fix asserts: unlocking leaves it to idle out; holds keep it running;
 * it is suspended a few seconds after the last release, and the next hold
 * resumes it. Tones hold it for exactly as long as they sound.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  holdSharedAudioContext,
  installAudioUnlock,
  SHARED_AUDIO_IDLE_MS,
  __resetSharedAudioContext,
} from "../unlockAudio";

class FakeAudioContext {
  static last: FakeAudioContext | null = null;
  state: AudioContextState = "suspended";
  currentTime = 0;
  destination = {};
  /** Like a real context, suspend/resume take effect in the order called. */
  queue: Promise<void> = Promise.resolve();
  resume = vi.fn(() => (this.queue = this.queue.then(() => {
    this.state = "running";
  })));
  suspend = vi.fn(() => (this.queue = this.queue.then(() => {
    this.state = "suspended";
  })));
  constructor() {
    FakeAudioContext.last = this;
  }
  createOscillator() {
    return {
      type: "sine",
      frequency: { value: 0, exponentialRampToValueAtTime: () => {} },
      connect: () => {},
      start: () => {},
      stop: () => {},
    };
  }
  createGain() {
    return { gain: { value: 0, exponentialRampToValueAtTime: () => {} }, connect: () => {} };
  }
}

const ctx = () => FakeAudioContext.last!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("AudioContext", FakeAudioContext);
  FakeAudioContext.last = null;
  __resetSharedAudioContext();
});

afterEach(() => {
  __resetSharedAudioContext();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("shared AudioContext lifetime", () => {
  it("the first gesture unlocks it, then it idles out instead of running all session", async () => {
    installAudioUnlock();
    window.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx().state).toBe("running");
    await vi.advanceTimersByTimeAsync(SHARED_AUDIO_IDLE_MS);
    expect(ctx().state).toBe("suspended");
  });

  it("stays running while held, suspends after the last release, resumes on the next hold", async () => {
    const a = holdSharedAudioContext()!;
    const b = holdSharedAudioContext()!;
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx().state).toBe("running");

    a.release();
    a.release(); // a second release of the same hold does nothing
    await vi.advanceTimersByTimeAsync(SHARED_AUDIO_IDLE_MS * 2);
    expect(ctx().state).toBe("running");

    b.release();
    await vi.advanceTimersByTimeAsync(SHARED_AUDIO_IDLE_MS - 1);
    expect(ctx().suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ctx().state).toBe("suspended");

    const c = holdSharedAudioContext()!;
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx().state).toBe("running");
    c.release();
  });

  it("a hold during the idle wait cancels the suspend", async () => {
    holdSharedAudioContext()!.release();
    await vi.advanceTimersByTimeAsync(SHARED_AUDIO_IDLE_MS - 10);
    const held = holdSharedAudioContext()!;
    await vi.advanceTimersByTimeAsync(SHARED_AUDIO_IDLE_MS);
    expect(ctx().suspend).not.toHaveBeenCalled();
    held.release();
  });

  it("a hold taken while a suspend is still settling ends up running", async () => {
    // A real suspend() takes a moment; "state" reads "running" until it lands.
    let land: () => void = () => {};
    holdSharedAudioContext()!.release();
    await vi.advanceTimersByTimeAsync(0);
    ctx().suspend.mockImplementationOnce(
      () =>
        (ctx().queue = ctx().queue.then(
          () =>
            new Promise<void>((resolve) => {
              land = () => {
                ctx().state = "suspended";
                resolve();
              };
            }),
        )),
    );
    await vi.advanceTimersByTimeAsync(SHARED_AUDIO_IDLE_MS);
    expect(ctx().suspend).toHaveBeenCalledTimes(1);
    expect(ctx().state).toBe("running");

    ctx().resume.mockClear();
    const held = holdSharedAudioContext()!;
    land();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx().resume).toHaveBeenCalled();
    expect(ctx().state).toBe("running");
    held.release();
  });

  it("a ringing call keeps it up between bursts, and lets it go once the ringing stops", async () => {
    const { startRinging, stopRinging } = await import("@/features/calling/callRingtone");
    startRinging();
    await vi.advanceTimersByTimeAsync(10_000); // three bursts, 3 s apart
    expect(ctx().suspend).not.toHaveBeenCalled();
    stopRinging();
    await vi.advanceTimersByTimeAsync(1_000 + SHARED_AUDIO_IDLE_MS);
    expect(ctx().state).toBe("suspended");
  });
});
