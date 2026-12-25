import { nip44Decrypt, nip44Encrypt } from "@/lib/nostr/nip44";
import { changeOwnList, ListNotSaved, readOwnList, whileSignedIn, type OwnList } from "@/lib/nostr/ownListRelays";
import type { NostrEvent } from "@/types/nostr";
import {
  MAX_PRIVATE_BYTES,
  MAX_SAVED,
  SAVED_LIST_KIND,
  parsePrivateTags,
  savedItems,
  withItem,
  withoutItem,
  type SavedKey,
  type SavedTags,
} from "./savedList";

/**
 * Reading and writing the saved list (kind 10003). One item goes on it or comes
 * off, and the rest stays as it is and where it is. Most of the list is
 * encrypted: a half that does not open is unknown, never empty, and then
 * nothing is published. How the newest copy is found, and what else can keep a
 * change from being made: `lib/nostr/ownListRelays`.
 */

const listOf = (pubkey: string): OwnList => ({ pubkey, kind: SAVED_LIST_KIND, needsOwnRelay: true });

/** The newest copy there is, or null when there is none. Rejects when the
 *  relays did not say enough to know. */
export const readSavedList = (pubkey: string): Promise<NostrEvent | null> => readOwnList(listOf(pubkey));

/** The encrypted half that was opened last, so that one ciphertext goes to the
 *  signer once. Kept by account: anybody can put it on a list of their own. */
let last: { key: string; tags: Promise<string[][]> } | null = null;

/** Both halves of a copy. Rejects when the encrypted one stays closed. */
export async function openSavedList(pubkey: string, list: NostrEvent | null): Promise<SavedTags> {
  const { tags: publicTags, content } = list ?? { tags: [], content: "" };
  if (content.trim() === "") return { publicTags, privateTags: [] };
  const key = pubkey + content;
  if (last?.key !== key) last = { key, tags: unseal(pubkey, content) };
  const opened = last;
  try {
    return { publicTags, privateTags: await whileSignedIn(pubkey, opened.tags) };
  } catch (err) {
    if (last === opened) last = null; // ask again next time
    throw err;
  }
}

async function unseal(pubkey: string, content: string): Promise<string[][]> {
  // NIP-04, which NIP-51 used before NIP-44.
  if (content.includes("?iv=")) {
    throw new ListNotSaved("Another app encrypted your saved items in an older way that this app cannot open.");
  }
  const text = await nip44Decrypt(pubkey, content).catch(() => {
    throw new ListNotSaved("Your signer did not open your saved items.");
  });
  const tags = parsePrivateTags(text);
  if (!tags) throw new ListNotSaved("The private part of your saved items is in a form this app cannot read.");
  return tags;
}

/** `tags` as the encrypted half. Nothing left means no half at all. */
async function seal(pubkey: string, tags: string[][]): Promise<string> {
  if (tags.length === 0) return "";
  const sealed = nip44Encrypt(pubkey, JSON.stringify(tags)).catch(() => {
    throw new ListNotSaved("Your signer did not sign the change.");
  });
  const content = await whileSignedIn(pubkey, sealed);
  last = { key: pubkey + content, tags: Promise.resolve(tags) }; // known without asking the signer
  return content;
}

function assertRoom(list: SavedTags): void {
  const isLong = savedItems(list).length > MAX_SAVED;
  const isBig = new TextEncoder().encode(JSON.stringify(list.privateTags)).length > MAX_PRIVATE_BYTES;
  if (!isLong && !isBig) return;
  const full = isLong
    ? `You have reached the limit of ${MAX_SAVED} saved items.`
    : "There is no room for more saved items.";
  throw new ListNotSaved(`${full} Remove some on your profile, under Saved, then try again.`);
}

/** Put `key` on the list, or take it off. Resolves with the list as it is then,
 *  and rejects when nothing was saved. */
export async function writeSaved(pubkey: string, key: SavedKey, on: boolean): Promise<SavedTags> {
  let now!: SavedTags;
  await changeOwnList({
    ...listOf(pubkey),
    change: async (base) => {
      const before = await openSavedList(pubkey, base);
      const after = on ? withItem(before, key) : withoutItem(before, key);
      now = after ?? before;
      if (!after) return base; // it reads that way already
      if (on) assertRoom(after);
      return { tags: after.publicTags, content: await seal(pubkey, after.privateTags) };
    },
  });
  return now;
}
