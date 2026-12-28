import type { TileSource, TileFit, VoiceLayoutState } from "@/types/calling";

/** One tile on the stage: a participant's camera or screen share. */
export interface MediaTileModel {
  /** `${identity}:${source}` */
  id: string;
  /** LiveKit identity of the participant (one device of the person). */
  identity: string;
  /** The person: whose name, picture and volume this is. */
  pubkey: string;
  source: TileSource;
  isLocal: boolean;
  /** Fallback label; the tile resolves the profile name itself. */
  displayName: string;
  isSpeaking: boolean;
  isMuted: boolean;
  /** Camera tiles: camera on. Screen-share tiles: always true. */
  hasVideo: boolean;
  handRaised: boolean;
  connectionQuality: "excellent" | "good" | "poor" | "unknown";
  /** Camera tiles: the SFU paused this stream to us (weak downlink); the
   *  picture is frozen until it resumes. */
  videoPaused: boolean;
  /** Frame-level E2EE: true = encrypted, false = plaintext in an encrypted
   *  room (outdated client), undefined = not known yet / room not encrypted. */
  encrypted?: boolean;
}

export const tileId = (identity: string, source: TileSource): string => `${identity}:${source}`;

export type { TileSource, TileFit, VoiceLayoutState };
