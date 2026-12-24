import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { livekitService } from "../services/livekitService.js";
import { trackMatchesSource } from "../lib/trackSource.js";
import { permissionService } from "../services/permissionService.js";
import { channelService } from "../services/channelService.js";
import { VIEW_CHANNEL, can, loadOneSpaceAccess, visibleLayout } from "../services/channelAccess.js";
import { notifySpaceChanged } from "../services/spaceSignalService.js";
import { db } from "../db/connection.js";
import { spaceMembers } from "../db/schema/members.js";
import { spaceChannels } from "../db/schema/channels.js";
import { eq, and } from "drizzle-orm";
import { config } from "../config.js";
import { getRedis } from "../lib/redis.js";
import { validate, hexId, nonEmptyString } from "../lib/validation.js";
import { requirePubkey } from "../lib/authz.js";

/** Lifetime of a DM call token. The binding of its room is renewed with every
 *  token, so it lasts as long as the newest one. */
const DM_TOKEN_TTL_S = 3600;

/** Channel tokens live one hour, like DM tokens: a leaked token is a seat in
 *  the room until it expires, and the client re-mints on reconnect. */
const CHANNEL_TOKEN_TTL_S = 3600;

/** How long binding a call room may take. Somebody waits for the call, and
 *  Redis commands wait ten seconds and more for a lost connection. */
const DM_BIND_TIMEOUT_MS = 2_500;

/**
 * Bind a 1:1 call room to the two pubkeys of the first mint. The roomId is
 * only a pubkey the caller chose, so this record is what says whose room it
 * is: a third key gets no token, and nobody does while it cannot be read or
 * written ("unavailable").
 */
async function bindDmRoom(
  roomId: string,
  pubkey: string,
  partnerPubkey: string,
): Promise<"bound" | "not-a-party" | "unavailable"> {
  const key = `voice:dm:${roomId}`;
  const pair = [pubkey, partnerPubkey].sort().join(",");
  const bind = async () => {
    const redis = getRedis();
    // Twice at most: a binding can lapse between the two commands, and then
    // the room is free again.
    for (let attempt = 0; attempt < 2; attempt++) {
      if ((await redis.set(key, pair, "EX", DM_TOKEN_TTL_S, "NX")) === "OK") return "bound";
      const parties = await redis.get(key);
      if (parties === null) continue;
      if (!parties.split(",").includes(pubkey)) return "not-a-party";
      await redis.expire(key, DM_TOKEN_TTL_S);
      return "bound";
    }
    return "unavailable";
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("no answer in time")), DM_BIND_TIMEOUT_MS);
  });
  try {
    // A binding that is written after we gave up names the same two people,
    // so it is not in the way of their next try.
    return await Promise.race([bind(), tooLate]);
  } catch (err) {
    console.warn("[voice] dm room binding unavailable:", err);
    return "unavailable";
  } finally {
    clearTimeout(timer);
  }
}

const tokenBody = z.object({
  spaceId: nonEmptyString,
  channelId: nonEmptyString,
  /** The client will frame-encrypt in the room (docs/E2EE_CALLS.md). */
  supportsE2EE: z.boolean().optional(),
});

const kickBody = z.object({
  spaceId: nonEmptyString,
  channelId: nonEmptyString,
  targetPubkey: hexId,
});

const muteBody = z.object({
  spaceId: nonEmptyString,
  channelId: nonEmptyString,
  targetPubkey: hexId,
  trackSource: z.enum(["microphone", "camera"]),
});

const roomsParams = z.object({
  spaceId: nonEmptyString,
});

const dmTokenBody = z.object({
  partnerPubkey: hexId,
  // Clients use a fresh pubkey. No colon: the room is named `dm:<roomId>`.
  roomId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  supportsE2EE: z.boolean().optional(),
});

/** Whether `channelId` is one of this space's channels. */
async function channelInSpace(spaceId: string, channelId: string): Promise<boolean> {
  const channels = await channelService.listChannels(spaceId);
  return channels.some((c: any) => c.id === channelId);
}

/** Rooms are E2EE-only: a client that can't encrypt must not get a token. */
function e2eeRequiredError() {
  return {
    error: "Voice and video are end-to-end encrypted. Update The Wired to join.",
    code: "E2EE_REQUIRED",
    statusCode: 409,
  };
}

export const voiceRoutes: FastifyPluginAsync = async (server) => {
  /**
   * POST /token — Generate a LiveKit access token
   * Body: { spaceId, channelId }
   * Auth: NIP-98 via X-Auth-Pubkey
   */
  server.post<{
    Body: { spaceId: string; channelId: string; supportsE2EE?: boolean };
  }>("/token", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;

    const body = validate(tokenBody, request.body, reply);
    if (!body) return;

    const { spaceId, channelId } = body;
    if (config.voiceRequireE2EE && body.supportsE2EE !== true) {
      return reply.status(409).send(e2eeRequiredError());
    }

    // Check membership
    const membership = await db
      .select()
      .from(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.pubkey, pubkey)))
      .limit(1);

    if (membership.length === 0) {
      return reply.status(403).send({ error: "Not a member of this space", code: "FORBIDDEN" });
    }

    // Verify channel exists and is voice/video type
    const channels = await channelService.listChannels(spaceId);
    const channel = channels.find((c: any) => c.id === channelId);
    // A channel you may not view answers exactly like one that doesn't exist,
    // before anything else about it (its type, your other permissions) can.
    const viewAccess = channel
      ? await loadOneSpaceAccess(spaceId, pubkey, { permission: VIEW_CHANNEL, channelId })
      : undefined;
    if (!channel || !viewAccess || !can(viewAccess, VIEW_CHANNEL, channelId)) {
      return reply.status(404).send({ error: "Channel not found", code: "NOT_FOUND" });
    }
    if (channel.type !== "voice" && channel.type !== "video") {
      return reply.status(400).send({ error: "Channel is not a voice/video channel", code: "BAD_REQUEST" });
    }

    // Closes #75. Gate entry on the channel-scoped CONNECT permission (this also
    // folds in the ban check — bans deny everything inside permissionService).
    // The real permission is CONNECT, not the non-existent "JOIN_VOICE".
    const connect = await permissionService.check(spaceId, pubkey, "CONNECT", channelId);
    if (!connect.allowed) {
      return reply.status(403).send({ error: connect.reason ?? "Cannot connect to this channel", code: "FORBIDDEN" });
    }

    // Compute publish grants from effective (channel-scoped) permissions. The base
    // role model is an allow-list, so a source is granted only when the permission
    // is actually held and not channel-denied. The default Member role grants all
    // of SPEAK/VIDEO/SCREEN_SHARE and admins bypass, so ordinary members are
    // unaffected; only role-restricted / channel-denied users are downgraded
    // (e.g. listen-only). SCREEN_SHARE maps to two LiveKit sources.
    const [speak, video, screen] = await Promise.all([
      permissionService.check(spaceId, pubkey, "SPEAK", channelId),
      permissionService.check(spaceId, pubkey, "VIDEO", channelId),
      permissionService.check(spaceId, pubkey, "SCREEN_SHARE", channelId),
    ]);
    const canPublishSources: string[] = [];
    if (speak.allowed) canPublishSources.push("microphone");
    if (video.allowed) canPublishSources.push("camera");
    if (screen.allowed) canPublishSources.push("screen_share", "screen_share_audio");
    const canPublish = canPublishSources.length > 0;

    const roomName = `${spaceId}:${channelId}`;

    // Ensure room exists
    await livekitService.createRoom(roomName).catch(() => {
      // Room may already exist, that's fine
    });

    const token = await livekitService.generateToken(
      pubkey,
      roomName,
      pubkey, // Display name resolved on client side
      {
        canPublish,
        canPublishData: true,
        canSubscribe: true,
        canPublishSources,
      },
      CHANNEL_TOKEN_TTL_S,
    );

    return {
      data: {
        token,
        url: livekitService.getClientUrl(),
        roomName,
      },
    };
  });

  /**
   * POST /kick — Remove a participant from a voice channel
   * Body: { spaceId, channelId, targetPubkey }
   */
  server.post<{
    Body: { spaceId: string; channelId: string; targetPubkey: string };
  }>("/kick", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;

    const body = validate(kickBody, request.body, reply);
    if (!body) return;

    const { spaceId, channelId, targetPubkey } = body;

    const perm = await permissionService.check(spaceId, pubkey, "MUTE_MEMBERS");
    if (!perm.allowed) {
      return reply.status(403).send({ error: "Missing MUTE_MEMBERS permission", code: "FORBIDDEN" });
    }
    // Same rank rule as the text-moderation routes: the actor must outrank the
    // target (never the creator, an admin, an equal, or themselves).
    const hierarchy = await permissionService.checkHierarchy(spaceId, pubkey, targetPubkey);
    if (!hierarchy.allowed) {
      return reply.status(403).send({ error: hierarchy.reason, code: "FORBIDDEN" });
    }

    if (!(await channelInSpace(spaceId, channelId))) {
      return reply.status(404).send({ error: "Channel not found", code: "NOT_FOUND" });
    }
    const roomName = `${spaceId}:${channelId}`;
    try {
      await livekitService.removeParticipant(roomName, targetPubkey);
      return { data: { success: true } };
    } catch (err: any) {
      return reply.status(400).send({ error: err.message, code: "BAD_REQUEST" });
    }
  });

  /**
   * POST /mute — Server-mute a participant's track
   * Body: { spaceId, channelId, targetPubkey, trackSource }
   */
  server.post<{
    Body: {
      spaceId: string;
      channelId: string;
      targetPubkey: string;
      trackSource: "microphone" | "camera";
    };
  }>("/mute", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;

    const body = validate(muteBody, request.body, reply);
    if (!body) return;

    const { spaceId, channelId, targetPubkey, trackSource } = body;

    const perm = await permissionService.check(spaceId, pubkey, "MUTE_MEMBERS");
    if (!perm.allowed) {
      return reply.status(403).send({ error: "Missing MUTE_MEMBERS permission", code: "FORBIDDEN" });
    }
    const hierarchy = await permissionService.checkHierarchy(spaceId, pubkey, targetPubkey);
    if (!hierarchy.allowed) {
      return reply.status(403).send({ error: hierarchy.reason, code: "FORBIDDEN" });
    }

    if (!(await channelInSpace(spaceId, channelId))) {
      return reply.status(404).send({ error: "Channel not found", code: "NOT_FOUND" });
    }
    const roomName = `${spaceId}:${channelId}`;
    try {
      // List participants to find the track SID
      const participants = await livekitService.listParticipants(roomName);
      const target = participants.find((p: any) => p.identity === targetPubkey);
      if (!target) {
        return reply.status(404).send({ error: "Participant not found in room", code: "NOT_FOUND" });
      }

      // `t.source` is LiveKit's numeric enum, not the client's name (#48).
      const track = target.tracks?.find((t: any) => trackMatchesSource(t.source, trackSource));
      if (!track) {
        return reply.status(404).send({ error: `No ${trackSource} track found`, code: "NOT_FOUND" });
      }

      await livekitService.muteParticipant(roomName, targetPubkey, track.sid, true);
      return { data: { success: true } };
    } catch (err: any) {
      return reply.status(400).send({ error: err.message, code: "BAD_REQUEST" });
    }
  });

  /**
   * GET /rooms/:spaceId — List active voice rooms in a space
   */
  server.get<{
    Params: { spaceId: string };
  }>("/rooms/:spaceId", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;

    const params = validate(roomsParams, request.params, reply);
    if (!params) return;

    const { spaceId } = params;

    // Check membership
    const membership = await db
      .select()
      .from(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.pubkey, pubkey)))
      .limit(1);

    if (membership.length === 0) {
      return reply.status(403).send({ error: "Not a member of this space", code: "FORBIDDEN" });
    }

    try {
      // Exactly this space's channel rooms: a prefix match would also take
      // another namespace's rooms (`dm:<roomId>` for a space named "dm").
      const [rooms, allChannels, access] = await Promise.all([
        livekitService.listRooms(),
        channelService.listChannels(spaceId),
        loadOneSpaceAccess(spaceId, pubkey),
      ]);
      // Who is in a channel is for the people who may view it.
      const channels = visibleLayout(access, allChannels, []).channels;
      const roomNames = new Map(channels.map((c: any) => [`${spaceId}:${c.id}`, c.id as string]));
      const spaceRooms = rooms.filter((r: any) => typeof r.name === "string" && roomNames.has(r.name));

      const result = await Promise.all(
        spaceRooms.map(async (room: any) => {
          const channelId = roomNames.get(room.name)!;
          const participants = await livekitService.listParticipants(room.name).catch(() => []);
          return {
            channelId,
            participantCount: room.numParticipants ?? participants.length,
            participants: (participants as any[]).map((p) => ({
              pubkey: p.identity,
              name: p.name,
            })),
          };
        }),
      );

      return { data: result };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message, code: "INTERNAL_ERROR" });
    }
  });

  /**
   * POST /dm-token — Generate a LiveKit token for DM call SFU fallback
   * Body: { partnerPubkey, roomId }
   */
  server.post<{
    Body: { partnerPubkey: string; roomId: string; supportsE2EE?: boolean };
  }>("/dm-token", async (request, reply) => {
    const pubkey = requirePubkey(request, reply);
    if (!pubkey) return;

    const body = validate(dmTokenBody, request.body, reply);
    if (!body) return;

    const { roomId, partnerPubkey } = body;

    if (partnerPubkey === pubkey) {
      return reply.status(400).send({ error: "Cannot call yourself", code: "BAD_REQUEST" });
    }
    if (config.voiceRequireE2EE && body.supportsE2EE !== true) {
      return reply.status(409).send(e2eeRequiredError());
    }
    const binding = await bindDmRoom(roomId, pubkey, partnerPubkey);
    if (binding === "not-a-party") {
      return reply.status(403).send({ error: "Not a party to this call", code: "FORBIDDEN" });
    }
    if (binding === "unavailable") {
      return reply.status(503).send({
        error: "Calls are not available right now. Try again in a moment.",
        code: "VOICE_UNAVAILABLE",
      });
    }

    const roomName = `dm:${roomId}`;

    await livekitService.createRoom(roomName, 2).catch(() => {});

    const token = await livekitService.generateToken(
      pubkey,
      roomName,
      pubkey,
      {
        canPublish: true,
        canPublishData: true,
        canSubscribe: true,
        // screen_share_audio: Windows (WebView2) captures system audio with
        // the share; without the grant LiveKit rejects the audio track.
        canPublishSources: ["microphone", "camera", "screen_share", "screen_share_audio"],
      },
      DM_TOKEN_TTL_S,
    );

    return {
      data: {
        token,
        url: livekitService.getClientUrl(),
        roomName,
      },
    };
  });

  /**
   * POST /cleanup-temporary — Clean up temporary channels whose rooms are empty.
   * Called periodically or when a participant leaves.
   */
  server.post("/cleanup-temporary", async (request, reply) => {
    const pubkey = (request as any).pubkey as string | undefined;
    if (!pubkey || !config.adminPubkeys.includes(pubkey)) {
      return reply.status(403).send({ error: "Admin access required", code: "FORBIDDEN", statusCode: 403 });
    }

    try {
      // Find all temporary voice/video channels
      const tempChannels = await db
        .select()
        .from(spaceChannels)
        .where(eq(spaceChannels.temporary, true));

      if (tempChannels.length === 0) {
        return { data: { deleted: 0 } };
      }

      let deleted = 0;
      const activeRooms = await livekitService.listRooms().catch(() => []);
      const activeRoomNames = new Set((activeRooms as any[]).map((r) => r.name));

      for (const ch of tempChannels) {
        const roomName = `${ch.spaceId}:${ch.id}`;
        const room = activeRoomNames.has(roomName)
          ? activeRooms.find((r: any) => r.name === roomName)
          : null;

        // Delete if room doesn't exist or has 0 participants
        const participantCount = (room as any)?.numParticipants ?? 0;
        if (participantCount === 0) {
          // Through the service: space lock, layout revision, default promotion,
          // and its overrides cascade. Members' clients refetch on the nudge.
          try {
            await channelService.deleteChannel(ch.spaceId, ch.id);
            deleted++;
            notifySpaceChanged(ch.spaceId, "channels");
          } catch {
            // Already gone (deleted concurrently) — nothing to count.
          }
        }
      }

      return { data: { deleted } };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message, code: "INTERNAL_ERROR" });
    }
  });
};
