/**
 * Media preference persistence.
 *
 * pre-fix: no device selection existed — every join captured from the OS
 * "Default" endpoint (on Windows often not the headset).
 * post-fix asserts: choices persist across a simulated relaunch, listeners
 * fire only on real changes, per-participant volume/mute round-trips and
 * collapses back to the default row when reset.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  getMediaPrefs,
  setMediaPrefs,
  subscribeMediaPrefs,
  audioProcessingChanged,
  audioProcessingConstraints,
  getParticipantAudio,
  setParticipantAudio,
  subscribeParticipantAudio,
  DEFAULT_PARTICIPANT_AUDIO,
  setCallEchoCancellation,
  endCallMediaOverrides,
  getSavedMediaPrefs,
  __resetMediaPrefsForTests,
  __reloadMediaPrefsForTests,
} from "../mediaPrefs";

beforeEach(() => {
  __resetMediaPrefsForTests();
});

describe("capture constraints", () => {
  it("voice isolation is on only while echo cancellation AND noise suppression are", () => {
    const base = getMediaPrefs();
    expect(audioProcessingConstraints(base)).toEqual({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      voiceIsolation: true,
    });
    expect(audioProcessingConstraints({ ...base, echoCancellation: false }).voiceIsolation).toBe(false);
    expect(audioProcessingConstraints({ ...base, noiseSuppression: false }).voiceIsolation).toBe(false);
    // Gain control is independent of it.
    expect(audioProcessingConstraints({ ...base, autoGainControl: false }).voiceIsolation).toBe(true);
  });
});

describe("device prefs", () => {
  it("defaults to system devices with processing on", () => {
    const p = getMediaPrefs();
    expect(p.audioInput).toBeNull();
    expect(p.audioOutput).toBeNull();
    expect(p.videoInput).toBeNull();
    expect(p.echoCancellation).toBe(true);
    expect(p.noiseSuppression).toBe(true);
    expect(p.autoGainControl).toBe(true);
  });

  it("persists across a relaunch", () => {
    setMediaPrefs({ audioInput: "mic-2", autoGainControl: false });
    __reloadMediaPrefsForTests();
    expect(getMediaPrefs().audioInput).toBe("mic-2");
    expect(getMediaPrefs().autoGainControl).toBe(false);
    expect(getMediaPrefs().noiseSuppression).toBe(true);
  });

  it("notifies with next+prev only when something changed", () => {
    const fn = vi.fn();
    const off = subscribeMediaPrefs(fn);
    setMediaPrefs({ audioInput: "mic-1" });
    setMediaPrefs({ audioInput: "mic-1" }); // identical → no event
    expect(fn).toHaveBeenCalledTimes(1);
    const [next, prev] = fn.mock.calls[0];
    expect(next.audioInput).toBe("mic-1");
    expect(prev.audioInput).toBeNull();
    off();
    setMediaPrefs({ audioInput: "mic-3" });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("audioProcessingChanged ignores device-only changes", () => {
    const a = getMediaPrefs();
    const b = setMediaPrefs({ audioInput: "x" });
    expect(audioProcessingChanged(a, b)).toBe(false);
    const c = setMediaPrefs({ noiseSuppression: false });
    expect(audioProcessingChanged(b, c)).toBe(true);
  });
});

/**
 * pre-fix: "Let voices overlap" wrote echoCancellation:false to the saved
 * prefs, so one flip on headphones left echo cancellation off for every later
 * call, on speakers and AirPlay too, and the others heard themselves.
 */
describe("call-only echo cancellation", () => {
  it("is in force for the call but never saved", () => {
    setCallEchoCancellation(false);
    expect(getMediaPrefs().echoCancellation).toBe(false);
    __reloadMediaPrefsForTests();
    expect(getMediaPrefs().echoCancellation).toBe(true);
  });

  it("ends with the call, telling listeners so a live mic re-captures", () => {
    const fn = vi.fn();
    const off = subscribeMediaPrefs(fn);
    setCallEchoCancellation(false);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(audioProcessingChanged(fn.mock.calls[0][1], fn.mock.calls[0][0])).toBe(true);
    endCallMediaOverrides();
    expect(getMediaPrefs().echoCancellation).toBe(true);
    expect(fn).toHaveBeenCalledTimes(2);
    endCallMediaOverrides(); // nothing to end
    expect(fn).toHaveBeenCalledTimes(2);
    off();
  });

  it("keeps the other settings, and a device change during the call keeps the override", () => {
    setCallEchoCancellation(false);
    setMediaPrefs({ audioInput: "mic-2" });
    expect(getMediaPrefs()).toMatchObject({ audioInput: "mic-2", echoCancellation: false });
    endCallMediaOverrides();
    expect(getMediaPrefs()).toMatchObject({ audioInput: "mic-2", echoCancellation: true });
  });

  it("tells listeners when only the saved value changed, so Settings shows it", () => {
    setCallEchoCancellation(false);
    const fn = vi.fn();
    const off = subscribeMediaPrefs(fn);
    setMediaPrefs({ echoCancellation: false }); // in force: still off; saved: now off
    expect(fn).toHaveBeenCalledTimes(1);
    expect(getSavedMediaPrefs().echoCancellation).toBe(false);
    off();
  });

  it("a choice in Settings replaces it", () => {
    setCallEchoCancellation(false);
    setMediaPrefs({ echoCancellation: true });
    expect(getMediaPrefs().echoCancellation).toBe(true);
    setMediaPrefs({ echoCancellation: false });
    endCallMediaOverrides();
    expect(getMediaPrefs().echoCancellation).toBe(false);
  });

  it("turning it back on mid-call is the same as no override", () => {
    const fn = vi.fn();
    const off = subscribeMediaPrefs(fn);
    const before = getMediaPrefs();
    setCallEchoCancellation(false);
    setCallEchoCancellation(true);
    expect(getMediaPrefs()).toEqual(before);
    endCallMediaOverrides();
    expect(fn).toHaveBeenCalledTimes(2);
    off();
  });
});

describe("participant audio", () => {
  const PK = "a".repeat(64);

  it("defaults to full volume, unmuted (shared default object)", () => {
    expect(getParticipantAudio(PK)).toBe(DEFAULT_PARTICIPANT_AUDIO);
  });

  it("stores volume + mute, clamps, and persists", () => {
    setParticipantAudio(PK, { volume: 1.7 });
    expect(getParticipantAudio(PK).volume).toBe(1);
    setParticipantAudio(PK, { volume: 0.35, muted: true });
    __reloadMediaPrefsForTests();
    expect(getParticipantAudio(PK)).toEqual({ volume: 0.35, muted: true });
  });

  it("returns to the default row when reset to 100% unmuted", () => {
    setParticipantAudio(PK, { volume: 0.5 });
    setParticipantAudio(PK, { volume: 1 });
    expect(getParticipantAudio(PK)).toBe(DEFAULT_PARTICIPANT_AUDIO);
  });

  it("notifies per pubkey", () => {
    const fn = vi.fn();
    subscribeParticipantAudio(fn);
    setParticipantAudio(PK, { muted: true });
    expect(fn).toHaveBeenCalledWith(PK, { volume: 1, muted: true });
  });
});
