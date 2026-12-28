import type { VoiceParticipant } from "@/types/calling";
import { tileId, type MediaTileModel } from "./types";

export interface LocalTileState {
  muted: boolean;
  videoEnabled: boolean;
  screenSharing: boolean;
  /** Our own tracks are end-to-end encrypted (voice.e2ee.active). */
  encrypted?: boolean;
  /** Our own link quality as LiveKit reports it (voice.connectionQuality). */
  connectionQuality?: MediaTileModel["connectionQuality"];
}

/**
 * Stable participant order: keep previously-seen identities in their existing
 * order, drop leavers, append newcomers. Returns `prev` itself when nothing
 * changed so memoized consumers don't re-render.
 */
export function updateParticipantOrder(
  prev: string[],
  participants: Record<string, VoiceParticipant>,
): string[] {
  const present = new Set(Object.keys(participants));
  const kept = prev.filter((id) => present.has(id));
  for (const id of Object.keys(participants)) {
    if (!kept.includes(id)) kept.push(id);
  }
  if (kept.length === prev.length && kept.every((id, i) => id === prev[i])) return prev;
  return kept;
}

/**
 * Build the stage tile list: local camera, remotes (in `order`), then
 * screen-share tiles (local first). Speaking is merged in but NEVER sorts.
 * Shared by voice channels and 1:1 calls — both are LiveKit rooms.
 */
export function buildTiles(args: {
  myPubkey: string | null;
  local: LocalTileState;
  participants: Record<string, VoiceParticipant>;
  order: string[];
  activeSpeakers: string[];
}): MediaTileModel[] {
  const { myPubkey, local, participants, order, activeSpeakers } = args;
  const speaking = new Set(activeSpeakers);
  const tiles: MediaTileModel[] = [];

  if (myPubkey) {
    tiles.push({
      id: tileId(myPubkey, "camera"),
      identity: myPubkey,
      pubkey: myPubkey,
      source: "camera",
      isLocal: true,
      displayName: "You",
      isSpeaking: speaking.has(myPubkey),
      isMuted: local.muted,
      hasVideo: local.videoEnabled,
      handRaised: false,
      connectionQuality: local.connectionQuality ?? "unknown",
      videoPaused: false,
      encrypted: local.encrypted,
    });
  }

  for (const identity of order) {
    const p = participants[identity];
    if (!p) continue;
    tiles.push({
      id: tileId(identity, "camera"),
      identity,
      pubkey: p.pubkey,
      source: "camera",
      isLocal: false,
      displayName: p.displayName,
      isSpeaking: speaking.has(identity),
      isMuted: p.isMuted,
      hasVideo: p.hasVideo,
      handRaised: p.handRaised,
      connectionQuality: p.connectionQuality,
      videoPaused: p.hasVideo && p.videoPaused === true,
      encrypted: p.encrypted,
    });
  }

  if (myPubkey && local.screenSharing) {
    tiles.push({
      id: tileId(myPubkey, "screenshare"),
      identity: myPubkey,
      pubkey: myPubkey,
      source: "screenshare",
      isLocal: true,
      displayName: "You",
      isSpeaking: false,
      isMuted: local.muted,
      hasVideo: true,
      handRaised: false,
      connectionQuality: local.connectionQuality ?? "unknown",
      videoPaused: false,
      encrypted: local.encrypted,
    });
  }

  for (const identity of order) {
    const p = participants[identity];
    if (!p?.isScreenSharing) continue;
    tiles.push({
      id: tileId(identity, "screenshare"),
      identity,
      pubkey: p.pubkey,
      source: "screenshare",
      isLocal: false,
      displayName: p.displayName,
      isSpeaking: false,
      isMuted: p.isMuted,
      hasVideo: true,
      handRaised: false,
      connectionQuality: p.connectionQuality,
      videoPaused: false,
      encrypted: p.encrypted,
    });
  }

  return tiles;
}
