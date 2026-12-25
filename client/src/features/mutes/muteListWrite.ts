import type { MuteEntry } from "@/store/slices/identitySlice";
import { saveUserState } from "@/lib/db/userStateStore";
import { muteOfTag, sameMute } from "@/lib/nostr/muteList";
import {
  changeOwnList,
  keptEntries,
  ListNotSaved,
  whileSignedIn,
  type ListContent,
  type Reading,
} from "@/lib/nostr/ownListRelays";
import { EVENT_KINDS } from "@/types/nostr";
import { adoptMuteList } from "./adoptMuteList";
import { openPrivateHalf, sealPrivateHalf } from "./privateHalf";

/**
 * Writing the mute list (kind 10000). Other clients read a name that is
 * missing from the newest list as an unblock, so one entry changes and the
 * rest stays exactly as it was: the encrypted half, tags this app does not
 * know, relay hints, the order. How the newest copy is found:
 * `lib/nostr/ownListRelays`.
 */

const TAG_OF: Record<MuteEntry["type"], string> = { pubkey: "p", tag: "t", word: "word", event: "e" };

const tagOf = (entry: MuteEntry): string[] => [TAG_OF[entry.type], entry.value];

function isFor(entry: MuteEntry): (tag: string[]) => boolean {
  return (tag) => {
    const mute = muteOfTag(tag);
    return !!mute && sameMute(mute, entry);
  };
}

async function firstList(pubkey: string, reading: Reading): Promise<ListContent> {
  const kept = await keptEntries<MuteEntry>(pubkey, "mute_list", reading);
  const hidden = kept.filter((m) => m.private).map(tagOf);
  return {
    tags: kept.filter((m) => !m.private).map(tagOf),
    content: await whileSignedIn(pubkey, sealPrivateHalf(pubkey, hidden)),
  };
}

/** `list` with `entry` added or taken out. */
async function changed(
  pubkey: string,
  { tags, content }: ListContent,
  entry: MuteEntry,
  on: boolean,
): Promise<ListContent> {
  const hit = isFor(entry);
  const hidden = await whileSignedIn(pubkey, openPrivateHalf(pubkey, content));
  if (on) {
    // Muted in private already: adding it here would make it public.
    const isListed = tags.some(hit) || hidden?.some(hit);
    return { tags: isListed ? tags : [...tags, tagOf(entry)], content };
  }
  const rest = tags.filter((tag) => !hit(tag));
  if (hidden?.some(hit)) {
    const left = hidden.filter((tag) => !hit(tag));
    return { tags: rest, content: await whileSignedIn(pubkey, sealPrivateHalf(pubkey, left)) };
  }
  if (hidden || rest.length < tags.length) return { tags: rest, content };
  throw new ListNotSaved("This is in the private part of your list, which your signer could not open.");
}

/** Save one mute or unmute. Rejects when nothing was published. */
export async function writeMute(pubkey: string, entry: MuteEntry, on: boolean): Promise<void> {
  const list = await changeOwnList({
    pubkey,
    kind: EVENT_KINDS.MUTE_LIST,
    needsOwnRelay: true,
    protectsPerson: true,
    change: async (base, reading) => changed(pubkey, base ?? (await firstList(pubkey, reading)), entry, on),
    adopt: (newest) => adoptMuteList(newest, true),
  });
  // There is no list, and nothing is left of what an earlier version had kept.
  if (!list) await saveUserState("mute_list", []);
}
