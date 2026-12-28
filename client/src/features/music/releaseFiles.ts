/**
 * Which stored files a release of mine has, and which of them my other releases
 * still use. Our server looks for itself, but it cannot see a draft on this
 * computer, what is inside an encrypted private release, or a release that is
 * only on a space's own relay.
 */
import { store } from "@/store";
import { getDB } from "@/lib/db/database";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import type { MusicTrack, MusicAlbum } from "@/types/music";
import { parsePrivateAlbumEvent } from "./albumParser";
import { addressOf } from "./sharedKey/members";
import { isMinePubkey } from "./sharedKey/ownership";
import { parsePrivateTrackEvent } from "./trackParser";

export type Release = MusicTrack | MusicAlbum;

/** The most files that the server takes in one list. */
const MAX_FILES = 20;

export const isAlbum = (release: Release): release is MusicAlbum => "trackRefs" in release;

/** Hashes of the stored files a release plays and shows. The URL of a stored
 *  file has its hash too; some audio is named by that alone. */
function filesOf(release: Release, withAudio = true): string[] {
  const audio = isAlbum(release) || !withAudio ? [] : release.variants.flatMap((v) => [v.hash, v.url]);
  return [...audio, release.imageUrl].flatMap((name) => /[0-9a-f]{64}/.exec(name ?? "") ?? []);
}

/** Every version of my releases on this computer, newest first. The store does
 *  not have them all: at login it takes a limited number of everybody's. */
export async function storedVersions(): Promise<NostrEvent[]> {
  const { identity, music } = store.getState();
  const db = await getDB();
  const authors = [identity.pubkey ?? "", ...Object.keys(music.heldProjectKeys ?? {})];
  const events = await Promise.all(authors.map((author) => db.getAllFromIndex("events", "by_pubkey", author)));
  return events
    .flat()
    .filter((e) => e.kind === EVENT_KINDS.MUSIC_TRACK || e.kind === EVENT_KINDS.MUSIC_ALBUM)
    .sort((a, b) => b.created_at - a.created_at);
}

/** The release in a stored event; null when it can't be decrypted here. */
function read(event: NostrEvent): Promise<Release | null> {
  const parse = event.kind === EVENT_KINDS.MUSIC_ALBUM ? parsePrivateAlbumEvent : parsePrivateTrackEvent;
  return parse(event, store.getState().identity.pubkey ?? "");
}

/**
 * Files that the releases which stay use; null when one of mine can't be read,
 * because then any file could be one of its. Of somebody else's release only
 * the picture counts, as on the server: a collaborator's track can show the
 * project cover, but nobody keeps my audio by publishing it as theirs.
 */
export async function filesStillUsed(going: Release[], stored: NostrEvent[]): Promise<Set<string> | null> {
  const state = store.getState();
  const { tracks, albums } = state.music;
  const shown: Record<string, Release> = { ...tracks, ...albums };
  const done = new Set(going.map((r) => r.addressableId));
  const staying: (Release | null | Promise<Release | null>)[] = Object.values(shown).filter(
    (r) => !done.has(r.addressableId),
  );
  for (const event of stored) {
    const address = addressOf(event);
    // Only the newest version of each counts.
    if (!done.has(address) && shown[address]?.eventId !== event.id) staying.push(read(event));
    done.add(address);
  }
  const used = new Set<string>();
  for (const release of await Promise.all(staying)) {
    if (!release) return null;
    for (const sha of filesOf(release, isMinePubkey(state, release.pubkey))) used.add(sha);
  }
  return used;
}

/** What the server is told about the files of a release that goes: which to
 *  delete, those of its earlier versions included, and which to keep. */
export async function fileLists(
  release: Release,
  stored: NostrEvent[],
  used: Set<string> | null,
): Promise<{ keep: string[] | "all"; files: string[] }> {
  if (!used) return { keep: "all", files: [] };
  const earlier = stored.filter((e) => addressOf(e) === release.addressableId && e.id !== release.eventId);
  const versions = [release, ...(await Promise.all(earlier.map(read)))];
  const files = [...new Set(versions.flatMap((version) => (version ? filesOf(version) : [])))];
  const keep = files.filter((sha) => used.has(sha));
  return {
    keep: keep.length > MAX_FILES ? "all" : keep,
    files: files.filter((sha) => !used.has(sha)).slice(0, MAX_FILES),
  };
}
