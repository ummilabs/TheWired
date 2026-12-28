import { AccessToken, RoomServiceClient } from "livekit-server-sdk";
import type { TrackSource } from "@livekit/protocol";
import { config } from "../config.js";
import { TRACK_SOURCE_MAP } from "../lib/trackSource.js";

/** LiveKit HTTP API base URL (http, not ws) */
const livekitHttpUrl = config.livekitUrl.replace(/^ws/, "http");

const roomService = new RoomServiceClient(
  livekitHttpUrl,
  config.livekitApiKey,
  config.livekitApiSecret,
);

export interface TokenGrants {
  canPublish: boolean;
  canPublishData: boolean;
  canSubscribe: boolean;
  canPublishSources?: string[];
}

/** Source names as LiveKit's enum values; ones it doesn't have are dropped. */
function toTrackSources(names: string[] | undefined): TrackSource[] {
  return (names ?? []).map((s) => TRACK_SOURCE_MAP[s]).filter((s): s is TrackSource => s !== undefined);
}

export const livekitService = {
  /**
   * Generate an access token for a participant to join a room.
   */
  async generateToken(
    identity: string,
    roomName: string,
    participantName: string,
    grants: TokenGrants,
    ttlSeconds = 3600,
  ): Promise<string> {
    const token = new AccessToken(config.livekitApiKey, config.livekitApiSecret, {
      identity,
      name: participantName,
      ttl: ttlSeconds,
    });

    const sources = toTrackSources(grants.canPublishSources);

    token.addGrant({
      room: roomName,
      roomJoin: true,
      canPublish: grants.canPublish,
      canPublishData: grants.canPublishData,
      canSubscribe: grants.canSubscribe,
      ...(sources.length > 0 ? { canPublishSources: sources } : {}),
    });

    return await token.toJwt();
  },

  /** Create a room (or return existing) */
  async createRoom(roomName: string, maxParticipants?: number) {
    return roomService.createRoom({
      name: roomName,
      emptyTimeout: 300,
      maxParticipants: maxParticipants ?? 100,
    });
  },

  /** List the active rooms: all of them, or those of `names` that exist. */
  async listRooms(names?: string[]) {
    return roomService.listRooms(names);
  },

  /** List participants in a room */
  async listParticipants(roomName: string) {
    return roomService.listParticipants(roomName);
  },

  /** Remove a participant from a room */
  async removeParticipant(roomName: string, identity: string) {
    return roomService.removeParticipant(roomName, identity);
  },

  /** Replace what a participant may do in the room, right now. */
  async setPermission(roomName: string, identity: string, grants: TokenGrants) {
    return roomService.updateParticipant(roomName, identity, {
      permission: {
        canSubscribe: grants.canSubscribe,
        canPublish: grants.canPublish,
        canPublishData: grants.canPublishData,
        canPublishSources: toTrackSources(grants.canPublishSources),
      },
    });
  },

  /** Mute a participant's published track */
  async muteParticipant(
    roomName: string,
    identity: string,
    trackSid: string,
    muted: boolean,
  ) {
    return roomService.mutePublishedTrack(roomName, identity, trackSid, muted);
  },

  /** Delete a room */
  async deleteRoom(roomName: string) {
    return roomService.deleteRoom(roomName);
  },

  /** Get the LiveKit WebSocket URL for client connections */
  getClientUrl(): string {
    return config.livekitUrl;
  },
};
