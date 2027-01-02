/**
 * Custom emoji (NIP-30): an image with a name. Every post and reaction brings
 * its own `["emoji", name, url]`, and that address is what is drawn, never
 * whatever a pack here happens to hold under the name.
 *
 * The built-in pack's files are in the app and on our Blossom server, named by
 * their hash. An address with one of those hashes is drawn from the app. The
 * name alone is no proof: anyone can send `:soot_lurk:` with another picture.
 */
import type { CustomEmoji } from "@/types/emoji";
import { SOOT_PACK, type PackEmoji } from "./sootPack";

/** The files' public address, in every build: it goes into public posts. */
const PACK_ORIGIN = "https://api.thewired.app";
/** The pack as a NIP-51 emoji set, under its publisher's key. */
export const SOOT_PACK_ADDRESS = "30030:265652922d9492f2926e1428c0b9b8c2707e318108786eaf4ddb9def80d8d859:soot";

const byCode = new Map(SOOT_PACK.map((e) => [e.code, e]));
const CODE_RE = /^:([A-Za-z0-9_-]+):$/;
const HASH_IN_URL_RE = /\/([0-9a-f]{64})(?:\.[a-z0-9]+)?$/;

/** ":wave:" → "wave"; nothing for any other content. */
export const shortcodeOf = (content: string): string | undefined => CODE_RE.exec(content)?.[1];

/** The built-in pack, as picked and sent. */
export const BUILTIN_EMOJI: readonly CustomEmoji[] = SOOT_PACK.map((e) => ({
  shortcode: e.code,
  url: `${PACK_ORIGIN}/${e.sha}.png`,
  setAddress: SOOT_PACK_ADDRESS,
  label: e.label,
}));

/** The built-in emoji behind a name and its address. Without an address (a DM
 *  reaction keeps the name only) the name decides. */
export function builtinEmoji(shortcode: string, url?: string): PackEmoji | undefined {
  const emoji = byCode.get(shortcode);
  if (!emoji || url === undefined) return emoji;
  const hash = HASH_IN_URL_RE.exec(url)?.[1];
  return hash && (hash === emoji.sha || emoji.earlier.includes(hash)) ? emoji : undefined;
}

/** What an `<img>` loads; nothing when there is only a name we don't know. */
export const emojiSrc = (shortcode: string, url?: string): string | undefined =>
  builtinEmoji(shortcode, url)?.src ?? url;

/** One kind of reaction: two packs' ":fire:" stay apart, and a built-in emoji
 *  is the same one whichever drawing of it was sent. */
export function reactionKey(content: string, url?: string): string {
  const code = shortcodeOf(content);
  return code && url && !builtinEmoji(code, url) ? `${content} ${url}` : content;
}

/** The NIP-30 tag that goes with `:shortcode:`. */
export function emojiTag({ shortcode, url }: Pick<CustomEmoji, "shortcode" | "url">): string[] {
  return builtinEmoji(shortcode, url) ? ["emoji", shortcode, url, SOOT_PACK_ADDRESS] : ["emoji", shortcode, url];
}

/** The tags for the custom emoji in a text about to be sent, one per name:
 *  those picked, and names typed out that are `offered` here or built in. */
export function textEmojiTags(
  text: string,
  picked?: ReadonlyMap<string, string>,
  offered: readonly { emojis: readonly CustomEmoji[] }[] = [],
): string[][] {
  const tags = new Map<string, string[]>();
  for (const [, shortcode] of text.matchAll(/:([a-zA-Z0-9_]+):/g)) {
    if (tags.has(shortcode)) continue;
    const named = (e: CustomEmoji) => e.shortcode === shortcode;
    const url =
      picked?.get(shortcode) ??
      (offered.find((g) => g.emojis.some(named))?.emojis ?? BUILTIN_EMOJI).find(named)?.url;
    if (url) tags.set(shortcode, emojiTag({ shortcode, url }));
  }
  return [...tags.values()];
}

/** The tag for a reaction's content, when it needs one. */
export function reactionEmojiTag(content: string, url?: string): string[] | undefined {
  const shortcode = shortcodeOf(content);
  const address = url ?? (shortcode && BUILTIN_EMOJI.find((e) => e.shortcode === shortcode)?.url);
  return shortcode && address ? emojiTag({ shortcode, url: address }) : undefined;
}
