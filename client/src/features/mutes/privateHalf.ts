import { store } from "@/store";
import { nip44Decrypt, nip44Encrypt } from "@/lib/nostr/nip44";

/**
 * The encrypted half of a mute list: a JSON array of tags in `content`, which
 * only the person's own key opens (NIP-51). Other clients write it.
 */

/** The last half opened, so one ciphertext is not sent to the signer twice.
 *  Kept per account: anybody can put the ciphertext on a list of their own. */
let last: { key: string; tags: Promise<string[][] | null> } | null = null;

const isTag = (tag: unknown): tag is string[] =>
  Array.isArray(tag) && tag.every((v) => typeof v === "string");

/** The signer that is asked is that of whoever is signed in, and what one
 *  account muted in private is not for another one's. */
function assertSignedIn(pubkey: string): void {
  if (store.getState().identity.pubkey !== pubkey) throw new Error("Another account is signed in now.");
}

async function decrypt(pubkey: string, content: string): Promise<string[][] | null> {
  // The older NIP-04 form. The app's signers do not offer it.
  if (content.includes("?iv=")) return null;
  try {
    assertSignedIn(pubkey);
    const tags: unknown = JSON.parse(await nip44Decrypt(pubkey, content));
    return Array.isArray(tags) && tags.every(isTag) ? tags : null;
  } catch {
    return null;
  }
}

/** The tags in the `content` of `pubkey`'s own list; null when this app cannot
 *  open it (an older cipher, or a signer that did not answer). */
export async function openPrivateHalf(pubkey: string, content: string): Promise<string[][] | null> {
  if (!content) return [];
  const key = pubkey + content;
  if (last?.key !== key) last = { key, tags: decrypt(pubkey, content) };
  const opened = last;
  const tags = await opened.tags;
  if (!tags && last === opened) last = null; // ask again next time
  return tags;
}

/** `tags` as the encrypted half. Nothing left means no half at all. */
export async function sealPrivateHalf(pubkey: string, tags: string[][]): Promise<string> {
  if (tags.length === 0) return "";
  assertSignedIn(pubkey);
  const content = await nip44Encrypt(pubkey, JSON.stringify(tags));
  last = { key: pubkey + content, tags: Promise.resolve(tags) }; // known without asking the signer
  return content;
}
