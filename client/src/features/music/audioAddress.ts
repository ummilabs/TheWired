import { resolveMusicAccess } from "@/lib/cache/tokenCache";
import type { MusicTrack } from "@/types/music";
import { selectAudioSource } from "./trackParser";

export interface AudioAddress {
  url: string;
  /** The HLS master, when the access answer named one. */
  hlsMaster: string | null;
}

/**
 * Where to read a track's audio now; null when this account may not hear it.
 * The address of a protected track carries a token that runs out, so ask each
 * time, and never store or show the answer.
 */
export async function audioAddressFor(track: MusicTrack): Promise<AudioAddress | null> {
  const url = selectAudioSource(track.variants);
  if (!url) return null;
  // Members-only tracks are checked like private ones. One known only from a
  // peer's hint (Listen Together) may be either: for a public track the answer
  // is "not gated".
  const gated = track.visibility === "private" || track.visibility === "space";
  if (!gated && !track.accessUnknown) return { url, hlsMaster: null };

  const access = await resolveMusicAccess(track.addressableId, track.eventId);
  if (access?.gated) return { url: access.blobUrl, hlsMaster: access.hlsMaster };
  // "Not gated" means the plain address works (an encrypted release may not
  // tell the server which file it uses). No answer means signed out, refused or
  // offline; a track that may well be public is still worth a try.
  return access || !gated ? { url, hlsMaster: null } : null;
}

/** The whole audio file, for saving. Throws with a message for the person. */
export async function fetchAudioFile(track: MusicTrack): Promise<Blob> {
  const address = await audioAddressFor(track);
  if (!address) throw new Error("The server didn't give this account access to the audio.");
  const res = await fetch(address.url).catch(() => null);
  if (!res) throw new Error("Couldn't reach the server that has the audio.");
  if (!res.ok) throw new Error(`The server didn't send the audio (${res.status}).`);
  const blob = await res.blob();
  if (blob.size === 0) throw new Error("The server sent an empty file.");
  return blob;
}
