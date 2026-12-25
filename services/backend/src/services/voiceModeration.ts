/**
 * Moderation in voice rooms, where nothing else reaches: LiveKit checks a
 * token when someone joins and never again. A token lasts an hour and still
 * opens the room after its holder was removed from it, so acting once isn't
 * enough. Two halves:
 *
 *  - the moment something changes (a ban, kick, mute, unmute or suspension),
 *    apply it to the rooms the person is in;
 *  - `sweep`, on a short interval (workers/voiceModerationSweep.ts), compares
 *    everyone in a room with where they stand now. It catches a return on an
 *    old token, gives people back their voice when a mute runs out, and covers
 *    a call to LiveKit that failed.
 *
 * Shadowed accounts are left alone: removing them would tell them.
 */
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { spaceChannels } from "../db/schema/channels.js";
import { timedMutes } from "../db/schema/moderation.js";
import { livekitService, type TokenGrants } from "./livekitService.js";
import { permissionService } from "./permissionService.js";
import { activeMutesOf, covering, notBanned, nowSeconds } from "./spaceStanding.js";
import { suspensionService } from "./suspensionService.js";

/** The room of a voice or video channel. */
export const channelRoom = (spaceId: string, channelId: string) => `${spaceId}:${channelId}`;

/** Rooms of 1:1 calls (routes/voice.ts `/dm-token`). */
const DM_ROOM_PREFIX = "dm:";

interface ChannelRoom {
  name: string;
  spaceId: string;
  channelId: string;
}

interface Participant {
  identity: string;
  permission?: { canPublishData?: boolean };
}

/**
 * What someone may send in a voice channel. The base role model is an
 * allow-list, so a source is granted only when the permission is actually held
 * and not channel-denied; a mute denies all of them. SCREEN_SHARE maps to two
 * LiveKit sources. Everyone who may connect can listen, and send the room data
 * ("listen together": what to play, a reaction, a suggestion) unless they are
 * muted. So `canPublishData` is also how the sweep tells who it has silenced
 * from who has no right to speak in the first place.
 */
export async function voiceGrants(spaceId: string, pubkey: string, channelId: string): Promise<TokenGrants> {
  const [mutes, speak, video, screen] = await Promise.all([
    activeMutesOf(spaceId, pubkey),
    permissionService.check(spaceId, pubkey, "SPEAK", channelId),
    permissionService.check(spaceId, pubkey, "VIDEO", channelId),
    permissionService.check(spaceId, pubkey, "SCREEN_SHARE", channelId),
  ]);
  const canPublishSources: string[] = [];
  if (speak.allowed) canPublishSources.push("microphone");
  if (video.allowed) canPublishSources.push("camera");
  if (screen.allowed) canPublishSources.push("screen_share", "screen_share_audio");
  return {
    canPublish: canPublishSources.length > 0,
    canPublishData: covering(mutes, channelId) === null,
    canSubscribe: true,
    canPublishSources,
  };
}

/** The live rooms that are channels, of one space or of all. */
async function channelRooms(live: string[], spaceId?: string): Promise<ChannelRoom[]> {
  // `<space>:<channel>`. A channel id never holds a colon; a space id may.
  const ids = live.filter((n) => !n.startsWith(DM_ROOM_PREFIX)).map((n) => n.slice(n.lastIndexOf(":") + 1));
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: spaceChannels.id, spaceId: spaceChannels.spaceId })
    .from(spaceChannels)
    .where(and(inArray(spaceChannels.id, ids), spaceId ? eq(spaceChannels.spaceId, spaceId) : undefined));
  const names = new Set(live);
  return rows
    .map((c) => ({ name: channelRoom(c.spaceId, c.id), spaceId: c.spaceId, channelId: c.id }))
    .filter((r) => names.has(r.name));
}

/** Which of these people are in the space (either membership world, no ban)? */
async function membersAmong(spaceId: string, pubkeys: string[]): Promise<Set<string>> {
  const list = sql.join(pubkeys.map((pk) => sql`${pk}`), sql`, `);
  const rows = (await db.execute(
    sql`SELECT m.pubkey FROM (
          SELECT pubkey FROM app.space_members WHERE space_id = ${spaceId} AND pubkey IN (${list})
          UNION
          SELECT pubkey FROM relay.group_members WHERE group_id = ${spaceId} AND pubkey IN (${list})
        ) m WHERE ${notBanned(spaceId, sql`m.pubkey`)}`,
  )) as unknown as Array<{ pubkey: string }>;
  return new Set(rows.map((r) => r.pubkey));
}

/** Everyone muted in a channel right now, by a mute on it or on the space. */
async function mutedIn(room: ChannelRoom): Promise<Set<string>> {
  const rows = await db
    .select({ pubkey: timedMutes.pubkey, channelId: timedMutes.channelId })
    .from(timedMutes)
    .where(and(eq(timedMutes.spaceId, room.spaceId), gt(timedMutes.expiresAt, nowSeconds())));
  return new Set(rows.filter((m) => m.channelId === null || m.channelId === room.channelId).map((m) => m.pubkey));
}

const liveRoomNames = async (): Promise<string[]> => (await livekitService.listRooms()).map((r) => r.name);

/** LiveKit's answer for someone who isn't in the room (or a room that is gone). */
function isNotFound(err: unknown): boolean {
  const e = err as { code?: string; status?: number };
  return e?.code === "not_found" || e?.status === 404;
}

async function remove(room: string, pubkey: string): Promise<boolean> {
  try {
    await livekitService.removeParticipant(room, pubkey);
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

/** End a room, for everyone in it. One that is over already is what was asked for. */
async function end(room: string): Promise<void> {
  try {
    await livekitService.deleteRoom(room);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

async function setGrants(room: ChannelRoom, pubkey: string, grants: TokenGrants): Promise<void> {
  try {
    await livekitService.setPermission(room.name, pubkey, grants);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

/** Do one part of a pass. A failure is that part's own: the next pass is
 *  seconds away, and the people after it can't wait for it to succeed. */
async function attempt(what: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (err) {
    console.warn(`[voice] ${what} failed:`, (err as Error).message);
  }
}

/** In-flight background work, so tests (and shutdown) can wait for it. */
const inFlight = new Set<Promise<unknown>>();

/** Run in the background: the moderator's request is already decided, and the
 *  sweep covers a failure. */
function background(what: string, work: () => Promise<unknown>): void {
  const run = work()
    .catch((err) => console.warn(`[voice] ${what} failed:`, (err as Error).message))
    .finally(() => inFlight.delete(run));
  inFlight.add(run);
}

export interface SweepResult {
  rooms: number;
  removed: number;
  updated: number;
}

export const voiceModeration = {
  /** Take someone out of every voice room of a space. */
  removeFromSpace(spaceId: string, pubkey: string): void {
    background("removing from a space's rooms", async () => {
      const rooms = await channelRooms(await liveRoomNames(), spaceId);
      await Promise.all(rooms.map((r) => remove(r.name, pubkey)));
    });
  },

  /** Take someone out of every room on the server, calls included. */
  removeEverywhere(pubkey: string): void {
    background("removing from every room", async () => {
      await Promise.all((await liveRoomNames()).map((name) => remove(name, pubkey)));
    });
  },

  /** Give someone exactly the voice their permissions allow now, in every room
   *  of a space they are in. LiveKit takes down what they were sending. */
  applySpeaking(spaceId: string, pubkey: string): void {
    background("updating who may speak", async () => {
      const rooms = await channelRooms(await liveRoomNames(), spaceId);
      await Promise.all(rooms.map(async (r) => setGrants(r, pubkey, await voiceGrants(spaceId, pubkey, r.channelId))));
    });
  },

  /** A channel was deleted: its room ends. Without the row nothing here finds
   *  the room any more, so whoever was in it would stay, and nobody could take
   *  them out. */
  channelDeleted(spaceId: string, channelId: string): void {
    background("ending a deleted channel's room", () => end(channelRoom(spaceId, channelId)));
  },

  /** The same for every room of deleted spaces. By name: their channels are gone
   *  with them. The sweep doesn't do this for each room it can't place, because
   *  LiveKit may hold rooms that aren't this server's. */
  spacesDeleted(spaceIds: string[]): void {
    const gone = new Set(spaceIds);
    background("ending the rooms of a deleted space", async () => {
      const rooms = (await liveRoomNames()).filter((name) => {
        const cut = name.lastIndexOf(":"); // as in channelRooms
        return cut > 0 && !name.startsWith(DM_ROOM_PREFIX) && gone.has(name.slice(0, cut));
      });
      await Promise.all(rooms.map((name) => attempt("ending a room", () => end(name))));
    });
  },

  /** Compare everyone in a room with where they stand now, and correct it. */
  async sweep(): Promise<SweepResult> {
    const result: SweepResult = { rooms: 0, removed: 0, updated: 0 };
    const live = await liveRoomNames();
    if (live.length === 0) return result;
    const channels = new Map((await channelRooms(live)).map((r) => [r.name, r]));

    for (const name of live) {
      const channel = channels.get(name);
      if (!channel && !name.startsWith(DM_ROOM_PREFIX)) continue;
      await attempt("checking a room", async () => {
        const people = (await livekitService.listParticipants(name).catch(() => [])) as unknown as Participant[];
        if (people.length === 0) return;
        result.rooms++;

        const members = channel ? await membersAmong(channel.spaceId, people.map((p) => p.identity)) : null;
        const muted = channel ? await mutedIn(channel) : null;
        for (const p of people) {
          await attempt("checking someone in a room", async () => {
            const out = (members && !members.has(p.identity)) || (await suspensionService.modeOf(p.identity)) === "suspended";
            if (out) {
              if (await remove(name, p.identity)) result.removed++;
              return;
            }
            const silenced = p.permission?.canPublishData === false;
            if (!channel || silenced === muted!.has(p.identity)) return;
            await setGrants(channel, p.identity, await voiceGrants(channel.spaceId, p.identity, channel.channelId));
            result.updated++;
          });
        }
      });
    }
    return result;
  },

  /** Wait for background work already started. */
  async settled(): Promise<void> {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  },
};
