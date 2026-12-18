/**
 * Persisted media preferences — device choices, audio processing flags, and
 * per-participant volume/mute — for voice channels and 1:1 calls.
 *
 * Why this exists: there was no device selection at all. The WebView always
 * captured from the OS "Default" endpoint, which on Windows is frequently
 * NOT the headset (Windows keeps separate "Default" and "Communications"
 * devices), producing echo, the wrong mic, and audio on the wrong speaker.
 *
 * Plain module store + `localStorage` (device ids are per-machine, so they
 * deliberately do not sync through Nostr/IDB user state). React reads it via
 * `useSyncExternalStore` in features/voice/devices/useMediaPrefs.ts.
 */

const PREFS_KEY = "thewired.media.prefs";
const PARTICIPANTS_KEY = "thewired.media.participants";

export interface MediaPrefs {
  /** Preferred deviceIds; null = system default. */
  audioInput: string | null;
  videoInput: string | null;
  audioOutput: string | null;
  /** WebRTC capture processing. All on by default (Chromium/WebKit defaults).
   *
   *  Echo cancellation is also what lowers a voice while someone else is
   *  talking: to keep the far end from hearing itself, the canceller pulls
   *  the mic down whenever remote audio is playing, and overlapping speech
   *  goes with it (worst on laptop speakers and Bluetooth). The in-call "Let
   *  voices overlap" switch turns it off for that call only
   *  (`setCallEchoCancellation`); it needs headphones. */
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  /** Screen share tuned for video/motion (1080p30, 5 Mbps) instead of text (1080p15). */
  screenShareMotion: boolean;
}

export const DEFAULT_MEDIA_PREFS: MediaPrefs = {
  audioInput: null,
  videoInput: null,
  audioOutput: null,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  screenShareMotion: false,
};

export interface ParticipantAudioPrefs {
  /** Playback volume 0..1 (1 = unchanged). */
  volume: number;
  /** Locally muted — only this client stops hearing them. */
  muted: boolean;
}

export const DEFAULT_PARTICIPANT_AUDIO: ParticipantAudioPrefs = Object.freeze({
  volume: 1,
  muted: false,
});

type PrefsListener = (next: MediaPrefs, prev: MediaPrefs) => void;
type ParticipantListener = (pubkey: string, prefs: ParticipantAudioPrefs) => void;

function readJSON<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJSON(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage unavailable (private mode / quota) — prefs live in memory only.
  }
}

/** The saved preferences (Settings). */
let prefs: MediaPrefs = { ...DEFAULT_MEDIA_PREFS, ...(readJSON<Partial<MediaPrefs>>(PREFS_KEY) ?? {}) };
/** Echo cancellation for the call in progress only ("Let voices overlap");
 *  null = follow the saved setting. Never written to storage. */
let callEchoCancellation: boolean | null = null;
/** What callers see: the saved prefs with the call-only override on top.
 *  Kept as one object so `useSyncExternalStore` gets a stable snapshot. */
let effective: MediaPrefs = prefs;
let participants: Record<string, ParticipantAudioPrefs> =
  readJSON<Record<string, ParticipantAudioPrefs>>(PARTICIPANTS_KEY) ?? {};

const prefsListeners = new Set<PrefsListener>();
const participantListeners = new Set<ParticipantListener>();

function samePrefs(a: MediaPrefs, b: MediaPrefs): boolean {
  return (Object.keys(a) as (keyof MediaPrefs)[]).every((k) => a[k] === b[k]);
}

/**
 * Store new saved prefs and override; persist, and notify when either what
 * is in force or what is saved changed (Settings shows the saved values).
 */
function commit(nextSaved: MediaPrefs, nextOverride: boolean | null): MediaPrefs {
  const savedChanged = nextSaved !== prefs;
  if (savedChanged) writeJSON(PREFS_KEY, nextSaved);
  prefs = nextSaved;
  callEchoCancellation = nextOverride;
  const prev = effective;
  const next =
    nextOverride === null || nextOverride === nextSaved.echoCancellation
      ? nextSaved
      : { ...nextSaved, echoCancellation: nextOverride };
  const inForceChanged = !samePrefs(next, prev);
  if (inForceChanged) effective = next;
  if (inForceChanged || savedChanged) {
    for (const fn of prefsListeners) fn(effective, prev);
  }
  return effective;
}

/** The preferences in force: the saved ones, plus a call-only override. */
export function getMediaPrefs(): MediaPrefs {
  return effective;
}

/** The saved preferences alone, without a call-only override (Settings). */
export function getSavedMediaPrefs(): MediaPrefs {
  return prefs;
}

/**
 * Merge a patch, persist, and notify — no-op if nothing changed. Choosing
 * echo cancellation here (Settings) replaces a call-only override.
 */
export function setMediaPrefs(patch: Partial<MediaPrefs>): MediaPrefs {
  const merged = { ...prefs, ...patch };
  const savedChanged = !samePrefs(merged, prefs);
  const override = "echoCancellation" in patch ? null : callEchoCancellation;
  if (!savedChanged && override === callEchoCancellation) return effective;
  return commit(savedChanged ? merged : prefs, override);
}

/**
 * "Let voices overlap": echo cancellation on or off for the call or channel
 * in progress only. Not saved, and cleared by `endCallMediaOverrides` when
 * it ends. When this was the saved setting, one flip on headphones left
 * echo cancellation off for every later call, speakers and AirPlay included,
 * and the others heard themselves.
 */
export function setCallEchoCancellation(on: boolean): MediaPrefs {
  const override = on === prefs.echoCancellation ? null : on;
  if (override === callEchoCancellation) return effective;
  return commit(prefs, override);
}

/** The call or channel ended: back to the saved settings. */
export function endCallMediaOverrides(): void {
  if (callEchoCancellation === null) return;
  commit(prefs, null);
}

export function subscribeMediaPrefs(fn: PrefsListener): () => void {
  prefsListeners.add(fn);
  return () => {
    prefsListeners.delete(fn);
  };
}

/**
 * The capture constraints a set of prefs stands for. One place, so the join
 * and a live mic restart can never disagree.
 *
 * `voiceIsolation` is the platform's stronger "keep only my voice" filter.
 * LiveKit turns it on by default and it used to ride along unseen whatever
 * the toggles said, so "noise suppression off" still left the harshest
 * filter running. It now needs both of the things it builds on.
 */
export function audioProcessingConstraints(prefs: MediaPrefs): {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  voiceIsolation: boolean;
} {
  return {
    echoCancellation: prefs.echoCancellation,
    noiseSuppression: prefs.noiseSuppression,
    autoGainControl: prefs.autoGainControl,
    voiceIsolation: prefs.echoCancellation && prefs.noiseSuppression,
  };
}

/** Which audio processing flags differ between two pref snapshots. */
export function audioProcessingChanged(a: MediaPrefs, b: MediaPrefs): boolean {
  return (
    a.echoCancellation !== b.echoCancellation ||
    a.noiseSuppression !== b.noiseSuppression ||
    a.autoGainControl !== b.autoGainControl
  );
}

export function getParticipantAudio(pubkey: string): ParticipantAudioPrefs {
  return participants[pubkey] ?? DEFAULT_PARTICIPANT_AUDIO;
}

export function setParticipantAudio(
  pubkey: string,
  patch: Partial<ParticipantAudioPrefs>,
): ParticipantAudioPrefs {
  const current = getParticipantAudio(pubkey);
  const next: ParticipantAudioPrefs = {
    volume: clamp01(patch.volume ?? current.volume),
    muted: patch.muted ?? current.muted,
  };
  if (next.volume === current.volume && next.muted === current.muted) return current;
  if (next.volume === 1 && !next.muted) {
    // Back to defaults — drop the row so storage doesn't accumulate.
    delete participants[pubkey];
  } else {
    participants = { ...participants, [pubkey]: next };
  }
  writeJSON(PARTICIPANTS_KEY, participants);
  const stored = getParticipantAudio(pubkey);
  for (const fn of participantListeners) fn(pubkey, stored);
  return stored;
}

export function subscribeParticipantAudio(fn: ParticipantListener): () => void {
  participantListeners.add(fn);
  return () => {
    participantListeners.delete(fn);
  };
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 1;
  return Math.min(1, Math.max(0, v));
}

/** Test hook — reset in-memory state and storage. */
export function __resetMediaPrefsForTests(): void {
  prefs = { ...DEFAULT_MEDIA_PREFS };
  callEchoCancellation = null;
  effective = prefs;
  participants = {};
  try {
    localStorage.removeItem(PREFS_KEY);
    localStorage.removeItem(PARTICIPANTS_KEY);
  } catch {
    /* ignore */
  }
}

/** Test hook — re-read from storage (simulates a fresh app launch). */
export function __reloadMediaPrefsForTests(): void {
  prefs = { ...DEFAULT_MEDIA_PREFS, ...(readJSON<Partial<MediaPrefs>>(PREFS_KEY) ?? {}) };
  callEchoCancellation = null;
  effective = prefs;
  participants = readJSON<Record<string, ParticipantAudioPrefs>>(PARTICIPANTS_KEY) ?? {};
}
