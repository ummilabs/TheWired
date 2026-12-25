import { store } from "@/store";
import type { FollowOp } from "@/store/slices/identitySlice";
import { EVENT_KINDS } from "@/types/nostr";
import { INDEXER_RELAYS } from "./constants";
import { adoptFollowList, changeFollow, showFollows } from "./follow";
import { changeOwnList, keptEntries, ListNotSaved, type ListContent, type Reading } from "./ownListRelays";

/**
 * Writing the follow list (kind 3). Other apps keep more in it than this one
 * shows: relay hints and pet names, tags of other kinds, a content. So only
 * the tags of whoever is followed or unfollowed change, and the rest stays as
 * it was. How the newest copy is found: `ownListRelays`.
 *
 * A write takes in every change made before it goes to the signer. A later one
 * waits for the next write, which starts from the list as this one leaves it:
 * a change that was refused is not in there.
 */

/** Between the tries of a follow that nobody clicked. */
const RETRY_PAUSES_MS = [30_000, 2 * 60_000, 10 * 60_000];

interface Write {
  pubkey: string;
  /** Who should be on the list, and who not. */
  wanted: Map<string, boolean>;
  saved: Promise<void>;
}

/** The write that still takes changes in. */
let openWrite: Write | null = null;

function close(write: Write): void {
  if (openWrite === write) openWrite = null;
}

/** Save a follow or an unfollow. Rejects when nothing was published. */
export function writeFollow(pubkey: string, op: FollowOp): Promise<void> {
  if (openWrite?.pubkey !== pubkey) {
    const write: Write = { pubkey, wanted: new Map(), saved: Promise.resolve() };
    write.saved = save(write).finally(() => close(write));
    openWrite = write;
  }
  openWrite.wanted.set(op.pubkey, op.on);
  return openWrite.saved;
}

async function save(write: Write): Promise<void> {
  const { pubkey, wanted } = write;
  const list = await changeOwnList({
    pubkey,
    kind: EVENT_KINDS.FOLLOW_LIST,
    needsOwnRelay: true,
    // They have most people's lists.
    extraRelays: INDEXER_RELAYS,
    change: async (base, reading) => {
      const { tags, content } = base ?? (await firstList(pubkey, reading));
      close(write);
      return { tags: withFollows(tags, wanted), content };
    },
    adopt: adoptFollowList,
  });
  // There is no list, and nobody is left of those an earlier version had kept.
  // Dated 1, as by the login once a relay has answered without a list.
  if (!list) showFollows([], 1);
}

async function firstList(pubkey: string, reading: Reading): Promise<ListContent> {
  const kept = await keptEntries<string>(pubkey, "follow_list", reading);
  return { tags: kept.map((key) => ["p", key]), content: "" };
}

/**
 * The follow that comes with a new friend: the friend list shows only people
 * who are followed. The answer to a request can arrive at any time, also while
 * the app starts, and nobody is looking. So when the relays are silent this
 * tries again a few times, and it gives up without a word. The signer is asked
 * once: a no is a no.
 *
 * Not `isAutomatic`: the person has asked for this friendship, so what is
 * enough for a click is enough here.
 */
export async function followFriend(account: string | null, target: string): Promise<boolean> {
  for (const pause of [0, ...RETRY_PAUSES_MS]) {
    if (pause) await new Promise((next) => setTimeout(next, pause));
    const { identity, friendRequests } = store.getState();
    const friends = friendRequests.requests.some((r) => r.pubkey === target && r.status === "accepted");
    if (identity.pubkey !== account || !friends) break;
    const failure = await changeFollow(target, true);
    if (!failure) return true;
    if (!(failure instanceof ListNotSaved && failure.later)) break;
  }
  return false;
}

function withFollows(tags: string[][], wanted: ReadonlyMap<string, boolean>): string[][] {
  const isFollow = (tag: string[]) => tag[0] === "p";
  const listed = new Set(tags.filter(isFollow).map((tag) => tag[1]));
  const added = [...wanted].filter(([key, on]) => on && !listed.has(key));
  return [
    ...tags.filter((tag) => !isFollow(tag) || wanted.get(tag[1]) !== false),
    ...added.map(([key]) => ["p", key]),
  ];
}
