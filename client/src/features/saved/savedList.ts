import { namesEncryptedSpace } from "@/features/spaces/e2ee/spaceIdFormat";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";

/**
 * The list of saved notes and articles as data, without any IO: NIP-51's
 * bookmark list, kind 10003. What is stored where, and why, is written down
 * for every client that uses the list in docs/SAVED_ITEMS.md.
 *
 * An item is one tag: `["e", <event id>]`, or `["a", "<kind>:<pubkey>:<d>"]`
 * for an addressable event, so that a saved article stays saved when its
 * author edits it. A tag stands in the encrypted half (`content`) or, when
 * another client put it there, in the public half (`tags`). This app adds to
 * the encrypted half only.
 */

export const SAVED_LIST_KIND = EVENT_KINDS.BOOKMARKS;

/** Most items the list may grow to. Clients that use this list cut a longer
 *  one down to its newest 400, so going past it here would lose the oldest. */
export const MAX_SAVED = 400;

/** Most bytes of JSON in the encrypted half: NIP-44 ends at 65,535. */
export const MAX_PRIVATE_BYTES = 60_000;

/** What names an item: `e:<event id>` or `a:<kind>:<pubkey>:<d>`. */
export type SavedKey = string;

export type SavedRef =
  | { type: "event"; id: string }
  | { type: "address"; kind: number; pubkey: string; identifier: string };

/** The two halves of a list. */
export interface SavedTags {
  publicTags: string[][];
  privateTags: string[][];
}

export interface SavedItem {
  key: SavedKey;
  /** Also named in the public half, so everybody can see it. */
  isPublic: boolean;
}

const HEX64 = /^[0-9a-f]{64}$/;
/** `<kind>:<pubkey>:<d>`. The d tag is free text and may hold colons itself. */
const ADDRESS = /^(\d{5}):([0-9a-f]{64}):([\s\S]*)$/;

const isAddressable = (kind: number): boolean => kind >= 30000 && kind < 40000;

const MUSIC_KINDS: readonly number[] = [
  EVENT_KINDS.MUSIC_TRACK,
  EVENT_KINDS.MUSIC_ALBUM,
  EVENT_KINDS.MUSIC_PLAYLIST,
];

export const isMusicKind = (kind: number): boolean => MUSIC_KINDS.includes(kind);

/** The tag that lists `event`. */
function tagFor(event: Pick<NostrEvent, "id" | "kind" | "pubkey" | "tags">): string[] {
  const d = isAddressable(event.kind) ? event.tags.find((t) => t[0] === "d")?.[1] : undefined;
  return d === undefined ? ["e", event.id] : ["a", `${event.kind}:${event.pubkey}:${d}`];
}

/** A list tag as its key. Null for everything this app does not know as an
 *  item (hashtags, links, malformed ids): such a tag is another client's, and
 *  is kept as it is. */
export function keyOfTag(tag: readonly string[]): SavedKey | null {
  if (typeof tag[1] !== "string") return null;
  if (tag[0] === "e") {
    const id = tag[1].toLowerCase();
    return HEX64.test(id) ? `e:${id}` : null;
  }
  if (tag[0] === "a") {
    const match = ADDRESS.exec(tag[1]);
    return match && isAddressable(Number(match[1])) ? `a:${tag[1]}` : null;
  }
  return null;
}

/**
 * The key `event` is saved under, or null when it cannot be saved here:
 * - Anything in an end-to-end encrypted space. Its messages are readable in
 *   that space only, and the list goes to other relays.
 * - Music. It has a library of its own (docs/MUSIC_LIBRARY_SYNC.md), and one
 *   track must not be saved in two places that know nothing of each other.
 */
export function savableKey(event: Pick<NostrEvent, "id" | "kind" | "pubkey" | "tags">): SavedKey | null {
  if (namesEncryptedSpace(event.tags) || isMusicKind(event.kind)) return null;
  return keyOfTag(tagFor(event));
}

/** What a key points at. Keys come from `keyOfTag`, so they are well formed. */
export function refOfKey(key: SavedKey): SavedRef {
  if (key.startsWith("e:")) return { type: "event", id: key.slice(2) };
  const [, kind, pubkey, identifier] = ADDRESS.exec(key.slice(2))!;
  return { type: "address", kind: Number(kind), pubkey, identifier };
}

const tagOfKey = (key: SavedKey): string[] => [key.slice(0, 1), key.slice(2)];

/** The decrypted `content` as tags. Null when it is something else: then the
 *  list is unknown and must not be written. */
export function parsePrivateTags(plaintext: string): string[][] | null {
  if (plaintext.trim() === "") return [];
  try {
    const raw: unknown = JSON.parse(plaintext);
    const isTag = (tag: unknown): tag is string[] => Array.isArray(tag) && tag.every((v) => typeof v === "string");
    return Array.isArray(raw) && raw.every(isTag) ? raw : null;
  } catch {
    return null;
  }
}

/** The items of a list, newest first. The list carries no dates: clients
 *  append, so each half is read backwards, and the half this app adds to comes
 *  first. */
export function savedItems({ publicTags, privateTags }: SavedTags): SavedItem[] {
  const seen = new Set<SavedKey>();
  const backwards = (tags: string[][]): SavedKey[] => {
    const keys: SavedKey[] = [];
    for (const tag of tags) {
      const key = keyOfTag(tag);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    return keys.reverse();
  };
  const inPublic = new Set(publicTags.map(keyOfTag));
  return [...backwards(privateTags), ...backwards(publicTags)].map((key) => ({ key, isPublic: inPublic.has(key) }));
}

/** The list with `key` added at the end of the encrypted half, or null when it
 *  names it already. Nothing else moves or changes. */
export function withItem(list: SavedTags, key: SavedKey): SavedTags | null {
  const names = (tag: string[]) => keyOfTag(tag) === key;
  if (list.privateTags.some(names) || list.publicTags.some(names)) return null;
  return { publicTags: list.publicTags, privateTags: [...list.privateTags, tagOfKey(key)] };
}

/** The list without `key`, in either half, or null when it does not name it. */
export function withoutItem(list: SavedTags, key: SavedKey): SavedTags | null {
  const other = (tag: string[]) => keyOfTag(tag) !== key;
  const publicTags = list.publicTags.filter(other);
  const privateTags = list.privateTags.filter(other);
  const removed = list.publicTags.length + list.privateTags.length - publicTags.length - privateTags.length;
  return removed > 0 ? { publicTags, privateTags } : null;
}
