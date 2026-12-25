import { store } from "@/store";
import { getEventsByKind } from "@/lib/db/eventStore";
import { APP_RELAY } from "@/lib/nostr/constants";
import { fetchPage } from "@/lib/nostr/relayFetch";
import type { MusicVisibility } from "@/types/music";
import { randomSlug, titleSlug } from "./releaseSlug";
import { addressOf } from "./sharedKey/members";

const RELAY_WAIT_MS = 3_000;
/** More than the cache holds of one kind. */
const ALL = 100_000;

interface NewRelease {
  kind: number;
  /** Who signs it: my account or a shared project's key. Left out for a key
   *  that is made for this release, which has nothing yet. */
  pubkey?: string;
  title: string;
  visibility: MusicVisibility;
}

/** The slugs a form gave its unsent releases, by kind, draft and title. */
export type DraftSlugs = Map<string, string>;

/**
 * Does `pubkey` have a release at this address, as far as can be told? What this
 * device holds may not be all of them (the login loads the newest, and the cache
 * forgets), so the app relay is asked as well. Without its answer there may be
 * one. Only for a public title: the question names it.
 */
async function isTaken(kind: number, pubkey: string, slug: string): Promise<boolean> {
  const address = `${kind}:${pubkey}:${slug}`;
  const { tracks, albums } = store.getState().music;
  if (address in tracks || address in albums) return true;
  const isIt = (event: Parameters<typeof addressOf>[0]) => addressOf(event) === address;
  if ((await getEventsByKind(kind, ALL).catch(() => [])).some(isIt)) return true;
  const filter = { kinds: [kind], authors: [pubkey], "#d": [slug], limit: 1 };
  const { events, complete } = await fetchPage(filter, [APP_RELAY], RELAY_WAIT_MS, () => {});
  return !complete || events.some(isIt);
}

/**
 * The `d` of a new release. Every link, note and request about a release
 * repeats it, so only a public one is named after its title; any other gets a
 * random one that says nothing. Two releases at one address replace each
 * other, so a title that is taken gets a random ending. An edit keeps the `d`
 * the release has: another one would be a second release.
 *
 * `drafts` belongs to the form and is emptied when the form starts over.
 * Sending a form again after an error then replaces what did arrive.
 */
export async function newReleaseSlug(release: NewRelease, drafts: DraftSlugs, draft = ""): Promise<string> {
  const { kind, pubkey, title, visibility } = release;
  const fromTitle = visibility === "public" ? titleSlug(title) : "";
  const key = `${kind}/${draft}/${fromTitle}`;
  const given = drafts.get(key);
  if (given) return given;

  const usedHere = [...drafts].some(([other, slug]) => slug === fromTitle && other.startsWith(`${kind}/`));
  let slug = fromTitle || randomSlug();
  // Noted before the lookup: a form sends several tracks at once, and two of
  // them can have the same title.
  drafts.set(key, slug);
  if (fromTitle && (usedHere || (pubkey && (await isTaken(kind, pubkey, fromTitle))))) {
    slug = `${fromTitle}-${randomSlug(6)}`;
    drafts.set(key, slug);
  }
  return slug;
}
