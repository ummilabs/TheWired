import { store } from "@/store";
import type { FollowOp } from "@/store/slices/identitySlice";
import { getUserState } from "@/lib/db/userStateStore";
import { EVENT_KINDS } from "@/types/nostr";
import { INDEXER_RELAYS } from "./constants";
import { changeFollow, takeFollowList } from "./follow";
import { ListNotSaved, changeOwnList, sameTags, type ListContent } from "./ownListWrite";
import { newestOwnList, takeOwnList } from "./ownLists";
import { relayManager } from "./relayManager";

/**
 * Writing the follow list (kind 3). Other apps keep more in it than this one
 * shows: relay hints and pet names, tags of other kinds, a content. So only
 * the tags of whoever is followed or unfollowed change, and the rest stays as
 * it was. How the newest copy is found: `ownListWrite`.
 *
 * A write takes in every change made before it goes to the signer. A later one
 * waits for the next write, which starts from the list as this one leaves it:
 * a change that was refused is not in there.
 */

const KIND = EVENT_KINDS.FOLLOW_LIST;
const INDEXER_WAIT_MS = 5_000;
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

/** The refusals that came before the signer was asked: a relay was silent, and
 *  may answer later. */
const beforeSigning = new WeakSet<object>();

async function save(write: Write): Promise<void> {
  const { pubkey, wanted } = write;
  let read = false;
  const indexerAnswered = !newestOwnList(pubkey, KIND) && (await askIndexers(pubkey));
  await changeOwnList({
    pubkey,
    kind: KIND,
    needsOwnRelay: true,
    change: async (base, silent) => {
      const { tags, content } = base ?? (await firstList(silent, indexerAnswered));
      read = true;
      close(write);
      const next = withFollows(tags, wanted);
      return sameTags(next, tags) ? null : { tags: next, content };
    },
    adopt: (list) => takeFollowList(list, pubkey),
  }).catch((failure) => {
    if (!read) beforeSigning.add(failure);
    throw failure;
  });
}

/**
 * The follow that comes with a new friend: the friend list shows only people
 * who are followed. The answer to a request can arrive at any time, also while
 * the app starts, and nobody is looking. So when the relays are silent this
 * tries again a few times, and it gives up without a word. The signer is asked
 * once: a no is a no.
 */
export async function followFriend(account: string | null, target: string): Promise<boolean> {
  for (const pause of [0, ...RETRY_PAUSES_MS]) {
    if (pause) await new Promise((next) => setTimeout(next, pause));
    const { identity, friendRequests } = store.getState();
    const friends = friendRequests.requests.some((r) => r.pubkey === target && r.status === "accepted");
    if (identity.pubkey !== account || !friends) break;
    const failure = await changeFollow(target, true);
    if (!failure) return true;
    if (!beforeSigning.has(failure)) break;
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

/** No copy is known yet. The indexers have most people's lists, and neither the
 *  login nor `ownListWrite` asks them. Takes in what they have; answers whether
 *  one of them replied. */
async function askIndexers(pubkey: string): Promise<boolean> {
  const { disabledRelays } = store.getState().relays;
  const replies = INDEXER_RELAYS.filter((url) => !disabledRelays.includes(url)).map(
    (url) =>
      new Promise<boolean>((resolve) => {
        const subId = relayManager.subscribe({
          filters: [{ kinds: [KIND], authors: [pubkey], limit: 1 }],
          relayUrls: [url],
          priority: "page",
          onEvent: (event) => void takeOwnList(event, pubkey),
          onEOSE: () => resolve(true),
        });
        setTimeout(() => {
          relayManager.closeSubscription(subId);
          resolve(false);
        }, INDEXER_WAIT_MS);
      }),
  );
  return (await Promise.all(replies)).includes(true);
}

/** No relay that answered has a list. A silent one may, and a new list would
 *  take its place for good. So this is a first list only when every relay has
 *  answered. For somebody without relays of their own an indexer can answer in
 *  place of a default relay that is down. Whoever an earlier version of the
 *  app kept as followed goes on it. */
async function firstList(silent: string[], indexerAnswered: boolean): Promise<ListContent> {
  const kept = (await getUserState<string[]>("follow_list")) ?? [];
  const isNew = kept.length === 0 && store.getState().identity.relayList.length === 0;
  if (silent.length > 0 && !(isNew && indexerAnswered)) {
    // Short: the notice shows two lines.
    const them = silent.length > 1 ? "them" : "it";
    throw new ListNotSaved(`No answer from ${silent.join(", ")}. Try again later, or turn ${them} off in Settings.`);
  }
  return { tags: kept.map((key) => ["p", key]), content: "" };
}
