/**
 * People in a voice room. LiveKit knows participants, one per device; removing,
 * muting and counting are about people (docs/VOICE_CONTRACT.md, "Identities").
 */
import { voiceIdentityPubkey } from "../lib/voiceIdentity.js";
import { trackMatchesSource } from "../lib/trackSource.js";
import { livekitService, type TokenGrants } from "./livekitService.js";

interface Participant {
  identity: string;
  name?: string;
  tracks?: Array<{ sid: string; source?: unknown }>;
}

/** Everyone in a list of participants, once, in the order they are listed. */
export function peopleAmong(participants: Participant[]): Array<{ pubkey: string; name: string | undefined }> {
  const people = new Map<string, string | undefined>();
  for (const p of participants) {
    const pubkey = voiceIdentityPubkey(p.identity);
    if (!people.has(pubkey)) people.set(pubkey, p.name);
  }
  return [...people].map(([pubkey, name]) => ({ pubkey, name }));
}

async function devicesOf(roomName: string, pubkey: string): Promise<Participant[]> {
  const participants = await livekitService.listParticipants(roomName);
  return participants.filter((p) => voiceIdentityPubkey(p.identity) === pubkey);
}

/** Do the same to all of them, whichever fail, then report a failure. */
async function applyToAll<T>(items: T[], act: (item: T) => Promise<unknown>): Promise<void> {
  const results = await Promise.allSettled(items.map(act));
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

/** LiveKit's answer for a participant who isn't in the room (any more), or a
 *  room that is gone. */
export function isNotFound(err: unknown): boolean {
  const e = err as { code?: string; status?: number };
  return e?.code === "not_found" || e?.status === 404;
}

/** Take a person out of a room, with every device. False: they weren't there,
 *  or had left by themselves before it got to them. */
export async function removePerson(roomName: string, pubkey: string): Promise<boolean> {
  let removed = false;
  await applyToAll(await devicesOf(roomName, pubkey), async (d) => {
    try {
      await livekitService.removeParticipant(roomName, d.identity);
      removed = true;
    } catch (err) {
      if (!isNotFound(err)) throw err; // left by themselves meanwhile
    }
  });
  return removed;
}

/** Give a person exactly these rights in a room, on every device. */
export async function setPersonGrants(roomName: string, pubkey: string, grants: TokenGrants): Promise<void> {
  const devices = await devicesOf(roomName, pubkey);
  await applyToAll(devices, (d) =>
    livekitService.setPermission(roomName, d.identity, grants).catch((err) => {
      if (!isNotFound(err)) throw err;
    }),
  );
}

/** Mute a person's microphone or camera on every device. Says what was missing
 *  when there was nothing to mute. */
export async function mutePerson(
  roomName: string,
  pubkey: string,
  source: "microphone" | "camera",
): Promise<"muted" | "not_in_room" | "no_track"> {
  const devices = await devicesOf(roomName, pubkey);
  if (devices.length === 0) return "not_in_room";
  const tracks = devices.flatMap((d) =>
    (d.tracks ?? [])
      // `source` is LiveKit's numeric enum, not the client's name (#48).
      .filter((t) => trackMatchesSource(t.source, source))
      .map((t) => ({ identity: d.identity, sid: t.sid })),
  );
  if (tracks.length === 0) return "no_track";
  await applyToAll(tracks, (t) => livekitService.muteParticipant(roomName, t.identity, t.sid, true));
  return "muted";
}
