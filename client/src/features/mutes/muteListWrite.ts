import type { MuteEntry } from "@/store/slices/identitySlice";
import { getUserState } from "@/lib/db/userStateStore";
import { muteOfTag, sameMute } from "@/lib/nostr/muteList";
import { ListNotSaved, changeOwnList, type ListContent } from "@/lib/nostr/ownListWrite";
import { EVENT_KINDS } from "@/types/nostr";
import { adoptMuteList } from "./adoptMuteList";
import { openPrivateHalf, sealPrivateHalf } from "./privateHalf";

/**
 * Writing the mute list (kind 10000). Other clients read a name that is
 * missing from the newest list as an unblock, so one entry changes and the
 * rest stays exactly as it was: the encrypted half, tags this app does not
 * know, relay hints, the order. How the newest copy is found:
 * `lib/nostr/ownListWrite`.
 */

const TAG_OF: Record<MuteEntry["type"], string> = { pubkey: "p", tag: "t", word: "word", event: "e" };

const tagOf = (entry: MuteEntry): string[] => [TAG_OF[entry.type], entry.value];

function isFor(entry: MuteEntry): (tag: string[]) => boolean {
  return (tag) => {
    const mute = muteOfTag(tag);
    return !!mute && sameMute(mute, entry);
  };
}

/** No list was found. A silent relay may hold it, and one started over would
 *  unmute everybody on that list: it is unknown, not empty. */
async function firstList(pubkey: string, silent: string[]): Promise<ListContent> {
  if (silent.length > 0) {
    // Short: the notice shows two lines.
    const them = silent.length > 1 ? "them" : "it";
    throw new ListNotSaved(`No answer from ${silent.join(", ")}. Try again later, or turn ${them} off in Settings.`);
  }
  // An earlier version of the app kept the entries it had read, but not the
  // list they came from: this change must not lose them.
  const kept = (await getUserState<MuteEntry[]>("mute_list")) ?? [];
  return {
    tags: kept.filter((m) => !m.private).map(tagOf),
    content: await sealPrivateHalf(pubkey, kept.filter((m) => m.private).map(tagOf)),
  };
}

/** `list` with `entry` added or taken out; null when it already reads that way. */
async function changed(
  pubkey: string,
  { tags, content }: ListContent,
  entry: MuteEntry,
  on: boolean,
): Promise<ListContent | null> {
  const hit = isFor(entry);
  const hidden = await openPrivateHalf(pubkey, content);
  if (on) {
    // Muted in private already: adding it here would make it public.
    if (tags.some(hit) || hidden?.some(hit)) return null;
    return { tags: [...tags, tagOf(entry)], content };
  }
  const rest = tags.filter((tag) => !hit(tag));
  if (hidden?.some(hit)) {
    return { tags: rest, content: await sealPrivateHalf(pubkey, hidden.filter((tag) => !hit(tag))) };
  }
  if (rest.length < tags.length) return { tags: rest, content };
  if (hidden) return null;
  throw new ListNotSaved("This is in the private part of your list, which your signer could not open.");
}

/** Save one mute or unmute. Rejects when nothing was published. */
export function writeMute(pubkey: string, entry: MuteEntry, on: boolean): Promise<void> {
  return changeOwnList({
    pubkey,
    kind: EVENT_KINDS.MUTE_LIST,
    needsOwnRelay: true,
    change: async (base, silent) => changed(pubkey, base ?? (await firstList(pubkey, silent)), entry, on),
    adopt: (list) => adoptMuteList(list, true),
  });
}
