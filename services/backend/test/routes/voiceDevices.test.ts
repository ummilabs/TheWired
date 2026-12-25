/**
 * One person in a voice channel with several devices (docs/VOICE_CONTRACT.md,
 * "Identities"). LiveKit gives a second join with the same identity the seat of
 * the first, so an app may ask for an identity of its device's own. The routes
 * are about people: removing, muting and counting take all their devices.
 * livekitService is mocked (no LiveKit in the test env).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

interface FakeParticipant {
  identity: string;
  name?: string;
  tracks?: Array<{ sid: string; source: number }>;
}

const lk = vi.hoisted(() => ({
  room: [] as FakeParticipant[],
  removeParticipant: vi.fn(async (_room: string, _identity: string) => ({})),
  muteParticipant: vi.fn(async (..._args: unknown[]) => ({})),
  listParticipants: vi.fn(async (_room: string): Promise<FakeParticipant[]> => []),
  listRooms: vi.fn(async () => [] as Array<{ name: string; numParticipants: number }>),
  generateToken: vi.fn(async (..._args: unknown[]) => "mock.jwt"),
  createRoom: vi.fn(async () => ({})),
}));
vi.mock("../../src/services/livekitService.js", () => ({
  livekitService: {
    removeParticipant: lk.removeParticipant,
    muteParticipant: lk.muteParticipant,
    listParticipants: lk.listParticipants,
    listRooms: lk.listRooms,
    generateToken: lk.generateToken,
    createRoom: lk.createRoom,
    getClientUrl: () => "wss://livekit.test",
  },
}));

import type { FastifyInstance } from "fastify";
import { TrackSource } from "@livekit/protocol";
import { eq } from "drizzle-orm";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { LUNA, MARCUS, DECKARD } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { spaceMembers } from "../../src/db/schema/members.js";
import { moderationAuditLog } from "../../src/db/schema/moderation.js";
import { roleService } from "../../src/services/roleService.js";

let server: FastifyInstance;
const SPACE = "voice-devices-space";
let channelId = "";
let room = "";

/** How LiveKit answers for someone who isn't in the room (seen on 1.10.1). */
const notFound = () => Object.assign(new Error("participant does not exist"), { code: "not_found", status: 404 });

const mic = (sid: string) => ({ sid, source: TrackSource.MICROPHONE });
const cam = (sid: string) => ({ sid, source: TrackSource.CAMERA });

beforeAll(async () => {
  server = await buildTestServer();
});
afterAll(async () => {
  await closeTestServer();
});

/** LUNA is the creator, DECKARD a moderator, MARCUS a member who is in the
 *  channel with an older desktop (bare identity) and a phone. */
beforeEach(async () => {
  vi.clearAllMocks();
  lk.removeParticipant.mockImplementation(async () => ({}));
  lk.muteParticipant.mockImplementation(async () => ({}));
  await server.inject({
    method: "POST",
    url: "/spaces",
    headers: { "x-auth-pubkey": LUNA.pubkey },
    payload: { id: SPACE, name: "Voice", hostRelay: "wss://relay.example.com" },
  });
  for (const u of [MARCUS, DECKARD]) {
    await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: u.pubkey }).onConflictDoNothing();
  }
  // Created first, so it ranks above the other one.
  const mod = await roleService.createRole(SPACE, { name: "Mod", permissions: ["MUTE_MEMBERS"] });
  await roleService.assignRole(SPACE, DECKARD.pubkey, mod.id);
  const talk = await roleService.createRole(SPACE, { name: "Talk", permissions: ["CONNECT", "SPEAK"] });
  await roleService.assignRole(SPACE, MARCUS.pubkey, talk.id);
  const ch = await server.inject({
    method: "POST",
    url: `/spaces/${SPACE}/channels`,
    headers: { "x-auth-pubkey": LUNA.pubkey },
    payload: { type: "voice", label: "Lounge" },
  });
  channelId = ch.json().data.id;
  room = `${SPACE}:${channelId}`;
  lk.listParticipants.mockImplementation(async () => [
    { identity: LUNA.pubkey, name: LUNA.pubkey, tracks: [mic("TR_luna")] },
    { identity: MARCUS.pubkey, name: MARCUS.pubkey, tracks: [cam("TR_desk_cam"), mic("TR_desk")] },
    { identity: `${MARCUS.pubkey}:phone`, name: MARCUS.pubkey, tracks: [mic("TR_phone")] },
  ]);
});

const post = (url: string, actor: string, payload: Record<string, unknown>) =>
  server.inject({ method: "POST", url, headers: { "x-auth-pubkey": actor }, payload });
const token = (extra: Record<string, unknown> = {}) =>
  post("/voice/token", MARCUS.pubkey, { spaceId: SPACE, channelId, supportsE2EE: true, ...extra });
const kick = (targetPubkey: string, actor = DECKARD.pubkey) =>
  post("/voice/kick", actor, { spaceId: SPACE, channelId, targetPubkey });
const mute = (targetPubkey: string, trackSource: string, actor = DECKARD.pubkey) =>
  post("/voice/mute", actor, { spaceId: SPACE, channelId, targetPubkey, trackSource });
/** [identity, name] of the token that was minted. */
const minted = () => [lk.generateToken.mock.calls[0]?.[0], lk.generateToken.mock.calls[0]?.[2]];

describe("the identity in a channel token", () => {
  it("is the pubkey for an app that doesn't ask, as every installed app", async () => {
    expect((await token()).statusCode).toBe(200);
    expect(minted()).toEqual([MARCUS.pubkey, MARCUS.pubkey]);
  });

  it("names the device for an app that asks; the name stays the person", async () => {
    expect((await token({ device: "phone" })).statusCode).toBe(200);
    expect(minted()).toEqual([`${MARCUS.pubkey}:phone`, MARCUS.pubkey]);
  });

  it("is refused for anything but the known devices: each one is a seat in the room", async () => {
    for (const device of ["phone2", "", "phone:2", LUNA.pubkey, 7, null]) {
      expect((await token({ device })).statusCode, JSON.stringify(device)).toBe(400);
    }
    expect(lk.generateToken).not.toHaveBeenCalled();
  });

  it("asking for one opens no channel that stays closed without", async () => {
    const res = await post("/voice/token", "9".repeat(64), { spaceId: SPACE, channelId, supportsE2EE: true, device: "phone" });
    expect(res.statusCode).toBe(403);
    expect(lk.generateToken).not.toHaveBeenCalled();
  });

  it("is always the pubkey in a call: its two seats and its keys go by pubkey", async () => {
    const res = await post("/voice/dm-token", MARCUS.pubkey, {
      partnerPubkey: LUNA.pubkey,
      roomId: "c".repeat(64),
      supportsE2EE: true,
      device: "phone",
    });
    expect(res.statusCode).toBe(200);
    expect(minted()).toEqual([MARCUS.pubkey, MARCUS.pubkey]);
  });
});

describe("POST /voice/kick", () => {
  it("removes the person with every device, and nobody else", async () => {
    expect((await kick(MARCUS.pubkey)).statusCode).toBe(200);
    expect(lk.removeParticipant.mock.calls).toEqual([
      [room, MARCUS.pubkey],
      [room, `${MARCUS.pubkey}:phone`],
    ]);
  });

  it("takes the identity an older app read in the room for its person", async () => {
    expect((await kick(`${MARCUS.pubkey}:phone`)).statusCode).toBe(200);
    expect(lk.removeParticipant).toHaveBeenCalledTimes(2);
  });

  it("judges rank by the person: a device doesn't hide the creator, or yourself", async () => {
    expect((await kick(`${LUNA.pubkey}:phone`)).statusCode).toBe(403);
    expect((await kick(`${DECKARD.pubkey}:phone`)).statusCode).toBe(403);
    expect(lk.removeParticipant).not.toHaveBeenCalled();
  });

  it("a device that left by itself in the meantime is no failure", async () => {
    lk.removeParticipant.mockImplementationOnce(async () => {
      throw notFound();
    });
    expect((await kick(MARCUS.pubkey)).statusCode).toBe(200);
  });

  it("someone who had left with every device by then wasn't taken out, and no log says so", async () => {
    lk.removeParticipant.mockRejectedValue(notFound());
    expect((await kick(MARCUS.pubkey)).statusCode).toBe(404);
    const logged = () => db.select().from(moderationAuditLog).where(eq(moderationAuditLog.action, "voice_kick"));
    expect(await logged()).toEqual([]);

    lk.removeParticipant.mockImplementation(async () => ({}));
    expect((await kick(MARCUS.pubkey)).statusCode).toBe(200);
    expect(await logged()).toMatchObject([{ actorPubkey: DECKARD.pubkey, targetPubkey: MARCUS.pubkey }]);
  });

  it("a device LiveKit could not remove is reported, after the others were removed", async () => {
    lk.removeParticipant.mockImplementationOnce(async () => {
      throw new Error("deadline exceeded");
    });
    const res = await kick(MARCUS.pubkey);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("deadline exceeded");
    expect(lk.removeParticipant).toHaveBeenCalledWith(room, `${MARCUS.pubkey}:phone`);
  });

  it("says so when the person isn't in the room", async () => {
    lk.listParticipants.mockResolvedValue([]);
    expect((await kick(MARCUS.pubkey)).statusCode).toBe(404);
  });
});

describe("POST /voice/mute", () => {
  it("mutes the microphone on every device", async () => {
    expect((await mute(MARCUS.pubkey, "microphone")).statusCode).toBe(200);
    expect(lk.muteParticipant.mock.calls).toEqual([
      [room, MARCUS.pubkey, "TR_desk", true],
      [room, `${MARCUS.pubkey}:phone`, "TR_phone", true],
    ]);
  });

  it("turns off the camera on the one device that has it on", async () => {
    expect((await mute(`${MARCUS.pubkey}:phone`, "camera")).statusCode).toBe(200);
    expect(lk.muteParticipant.mock.calls).toEqual([[room, MARCUS.pubkey, "TR_desk_cam", true]]);
  });

  it("one device failing doesn't leave the other one talking", async () => {
    lk.muteParticipant.mockImplementationOnce(async () => {
      throw new Error("unavailable");
    });
    expect((await mute(MARCUS.pubkey, "microphone")).statusCode).toBe(400);
    expect(lk.muteParticipant).toHaveBeenCalledWith(room, `${MARCUS.pubkey}:phone`, "TR_phone", true);
  });

  it("says what is missing when there is nothing to mute", async () => {
    expect((await mute(LUNA.pubkey, "camera", LUNA.pubkey)).statusCode).toBe(403); // not yourself
    lk.listParticipants.mockResolvedValue([{ identity: `${MARCUS.pubkey}:phone`, tracks: [mic("TR_phone")] }]);
    expect((await mute(MARCUS.pubkey, "camera")).json().error).toBe("No camera track found");
    lk.listParticipants.mockResolvedValue([]);
    expect((await mute(MARCUS.pubkey, "camera")).json().error).toBe("Participant not found in room");
  });
});

describe("GET /voice/rooms/:spaceId", () => {
  const rooms = async () =>
    (await server.inject({ method: "GET", url: `/voice/rooms/${SPACE}`, headers: { "x-auth-pubkey": DECKARD.pubkey } })).json().data;

  it("lists and counts people, not devices", async () => {
    lk.listRooms.mockResolvedValue([{ name: room, numParticipants: 3 }]);
    expect(await rooms()).toEqual([
      {
        channelId,
        participantCount: 2,
        participants: [
          { pubkey: LUNA.pubkey, name: LUNA.pubkey },
          { pubkey: MARCUS.pubkey, name: MARCUS.pubkey },
        ],
      },
    ]);
  });

  it("counts who is there while LiveKit's own number still says nobody", async () => {
    lk.listRooms.mockResolvedValue([{ name: room, numParticipants: 0 }]);
    expect((await rooms())[0].participantCount).toBe(2);
  });

  it("falls back to LiveKit's number when the people can't be read", async () => {
    lk.listRooms.mockResolvedValue([{ name: room, numParticipants: 3 }]);
    lk.listParticipants.mockRejectedValue(new Error("unavailable"));
    expect(await rooms()).toEqual([{ channelId, participantCount: 3, participants: [] }]);
  });
});
