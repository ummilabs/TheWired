import { store } from "@/store";
import { getActivePubkey, getUserState, saveUserState } from "@/lib/db/userStateStore";
import { APP_RELAY, BOOTSTRAP_RELAYS } from "@/lib/nostr/constants";
import { nip44Decrypt, nip44Encrypt } from "@/lib/nostr/nip44";
import { signWithAccount } from "@/lib/nostr/publish";
import { INDEXER_URL_SET, relayManager } from "@/lib/nostr/relayManager";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import { isNewerEvent } from "@/lib/nostr/replaceable";
import { verifyEventSync } from "@/lib/nostr/verifyEvent";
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
 * Reading and changing the saved list on the person's relays.
 *
 * The list is one replaceable event that other clients write too: publishing
 * it erases whatever was left out. So a change is always made on the newest
 * copy there is, read right before it:
 *
 *   ask the relays the list lives on → open the newest copy → add or remove
 *   one item, everything else stays as it is and where it is → publish, dated
 *   after the copy it replaces, to the relays that answered.
 *
 * What was not read is unknown, never empty. Nothing is published when no
 * relay answered, when the encrypted half cannot be opened, when no list was
 * found but a relay it could be on kept silent, or when the person's relay list
 * changed meanwhile. Each of these fails with a reason written for the person.
 */

/** Why the list could not be read or changed. The message is for the person. */
export class SavedListError extends Error {
  override name = "SavedListError";
}

function fail(message: string): never {
  throw new SavedListError(message);
}

/** What is held about one account's list for as long as it stays signed in. */
export interface ListSession {
  readonly pubkey: string;
  /** False once the account was left, also when it has signed in again since. */
  readonly isCurrent: () => boolean;
  /** The newest copy seen, from a relay or kept on this computer. */
  newest: NostrEvent | null;
  /** The copy opened last, so that one ciphertext goes to the signer once. */
  opened: { list: NostrEvent; tags: Promise<SavedTags> } | null;
}

const READ_TIMEOUT_MS = 6_000;
/** How often a read looks whether a relay it waits for has failed. */
const LIVENESS_POLL_MS = 250;
/** Login looks for the relay list for up to 10 s. */
const RELAY_LIST_TIMEOUT_MS = 12_000;
/** Times a change starts over because the list changed while it was signed. */
const MAX_RESTARTS = 2;
/** How far ahead of this computer's clock a copy may be dated and still be
 *  replaced: relays refuse events from the future. */
const MAX_AHEAD_S = 15 * 60;

/** Where the newest copy is kept between sessions: the event as published, so
 *  its private half stays encrypted. */
const KEPT = `own_list:${SAVED_LIST_KIND}`;

const norm = (url: string) => normalizeRelayUrl(url) ?? url;

/** The relays the person has not turned off, each once. */
export function withoutDisabled(urls: string[], disabled: string[]): string[] {
  const off = new Set(disabled.map(norm));
  return [...new Set(urls.map(norm))].filter((url) => !off.has(url));
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const isAhead = (list: NostrEvent) => list.created_at > nowSeconds() + MAX_AHEAD_S;

/** Wait for `work`. The account must still be signed in afterwards: nothing
 *  that follows may happen in another one. */
async function whileCurrent<T>(session: ListSession, work: Promise<T>): Promise<T> {
  const [outcome] = await Promise.allSettled([work]);
  // Before the outcome: the next account's key cannot open this list, and that
  // must not read as a broken one.
  if (!session.isCurrent()) fail("Another account is signed in now.");
  if (outcome.status === "rejected") throw outcome.reason;
  return outcome.value;
}

/** Relays and signers are not trusted with this: a copy counts only with the
 *  person's signature, because its tags are signed again with the next change. */
const isOwnList = (session: ListSession, event: NostrEvent): boolean =>
  event.kind === SAVED_LIST_KIND && event.pubkey === session.pubkey && verifyEventSync(event);

/** Take in a copy of the list, if it is newer than the one known. */
function take(session: ListSession, event: NostrEvent, isKept = false): void {
  if (session.newest && !isNewerEvent(event, session.newest)) return;
  if (!isOwnList(session, event)) return;
  session.newest = event;
  // The row's key carries the active account, so another one's copy stays out.
  // A copy from the future is not kept: relays may drop it, and it would then
  // block every change from here.
  if (!isKept && !isAhead(event) && getActivePubkey() === session.pubkey) {
    void saveUserState(KEPT, event).catch(() => {});
  }
}

/** Relays can lag behind or be down: this computer's own copy counts too. */
export async function takeKeptCopy(session: ListSession): Promise<void> {
  const kept = await whileCurrent(session, getUserState<NostrEvent>(KEPT).catch(() => undefined));
  if (kept) take(session, kept, true);
}

/**
 * Where the list lives.
 * - `own`: the write relays the person has listed.
 * - `home`: those and the app relay, or the default relays for a person who
 *   has listed none. A read waits for each of them.
 * - `others`: any other relay the app writes to. Its copy counts, but it is
 *   not waited for and gets no copy.
 * A relay the person turned off is not asked. Neither are the indexers, which
 * do not serve this kind.
 */
function listRelays(): { own: string[]; home: string[]; others: string[] } {
  const { relays, identity } = store.getState();
  const serving = (urls: readonly string[]) => urls.map(norm).filter((url) => !INDEXER_URL_SET.has(url));
  const own = serving(identity.relayList.filter((r) => r.mode !== "read").map((r) => r.url));
  const home = [norm(APP_RELAY), ...(own.length > 0 ? own : serving(BOOTSTRAP_RELAYS))];
  const others = serving(relayManager.getWriteRelays().map((c) => c.url)).filter((url) => !home.includes(url));
  const { disabledRelays } = relays;
  return { own, home: withoutDisabled(home, disabledRelays), others: withoutDisabled(others, disabledRelays) };
}

/** Until login has looked for the person's relay list, nobody knows where the
 *  saved list lives: the relays kept on this computer may be the old ones. */
function relayListKnown(): Promise<void> {
  const known = () => store.getState().identity.relayListCreatedAt !== 0;
  if (known()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const stop = store.subscribe(() => {
      if (known()) settle(resolve);
    });
    const timer = setTimeout(
      () => settle(() => reject(new SavedListError("Your relay list is still loading. Try again in a moment."))),
      RELAY_LIST_TIMEOUT_MS,
    );
    function settle(done: () => void) {
      clearTimeout(timer);
      stop();
      done();
    }
  });
}

/** One look at the relays. It stays open until `stop`, so that a copy saved on
 *  another device meanwhile is noticed. */
interface Reading {
  /** Home relays that have answered so far. */
  answered: Set<string>;
  /** The home relays are others by now: the list may be on one that was not
   *  asked. */
  isOutdated: () => boolean;
  stop: () => void;
}

/** Ask the relays for the list. Throws when what they said is not enough to
 *  know it. */
async function askRelays(session: ListSession): Promise<Reading> {
  await whileCurrent(session, relayListKnown());
  const { own, home, others } = listRelays();
  const isOutdated = () => listRelays().home.join() !== home.join();
  const answered = new Set<string>();
  let look = () => {};

  const subId = relayManager.subscribe({
    filters: [{ kinds: [SAVED_LIST_KIND], authors: [session.pubkey], limit: 1 }],
    relayUrls: [...home, ...others],
    priority: "page", // the person is waiting; on a full relay it must not queue
    onEvent: (event) => take(session, event),
    onEOSE: (_subId, url) => {
      if (home.includes(norm(url))) answered.add(norm(url));
      look();
    },
  });
  const stop = () => relayManager.closeSubscription(subId);

  /** Why the answers so far do not tell what is saved. */
  const problem = (): string | null => {
    if (answered.size === 0) return "No relay answered. Try again in a moment.";
    // The app relay alone does not know what another client saved.
    if (own.length > 0 && !own.some((url) => answered.has(url))) {
      return "None of your own relays answered. Try again in a moment, or check Settings → Relays.";
    }
    const silent = home.filter((url) => !answered.has(url)).map((url) => url.replace(/^wss?:\/\//, ""));
    if (session.newest || silent.length === 0) return null;
    return (
      `Your saved items may be on ${silent.join(", ")}, which did not answer. Try again later. ` +
      "If that relay is gone for good, turn it off in Settings → Relays."
    );
  };
  /** The connection failed, or the relay closed the request without an answer. */
  const gaveUp = (url: string) => {
    const conn = relayManager.getAllConnections().get(url);
    const status = conn?.getStatus();
    return status === "connected" ? !conn!.hasSubscription(subId) : status !== "connecting";
  };
  // Over early only when it is a success, or when other relays must be asked: a
  // relay that is down right now may be back before the time is up.
  const settled = new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      clearInterval(poll);
      look = () => {};
      resolve();
    };
    look = () => {
      if (isOutdated() || (home.every((url) => answered.has(url) || gaveUp(url)) && !problem())) finish();
    };
    const timer = setTimeout(finish, READ_TIMEOUT_MS);
    const poll = setInterval(() => look(), LIVENESS_POLL_MS);
    look(); // relays may have answered at once
  });

  try {
    await whileCurrent(session, settled);
    const reason = isOutdated() ? null : problem();
    if (reason) fail(reason);
  } catch (err) {
    stop();
    throw err;
  }
  if (!isOutdated()) return { answered, isOutdated, stop };
  stop();
  return askRelays(session);
}

/** Read the newest copy from the relays into the session. Throws when they did
 *  not say enough to know the list. */
export async function readList(session: ListSession): Promise<void> {
  (await askRelays(session)).stop();
}

async function openPrivateHalf(pubkey: string, content: string): Promise<string[][]> {
  if (content.trim() === "") return [];
  // NIP-04, which NIP-51 used before NIP-44.
  if (content.includes("?iv=")) {
    fail("Another app encrypted your saved items in an older way that this app cannot open.");
  }
  const text = await nip44Decrypt(pubkey, content).catch(() => fail("Your signer did not open your saved items."));
  return parsePrivateTags(text) ?? fail("The private part of your saved items is in a form this app cannot read.");
}

/** The newest copy (null when there is none) and its two halves. Throws when
 *  the private one stays closed. */
export async function openList(session: ListSession): Promise<{ list: NostrEvent | null; tags: SavedTags }> {
  for (;;) {
    const list = session.newest;
    if (!list) return { list, tags: { publicTags: [], privateTags: [] } };
    if (session.opened?.list !== list) {
      const tags = openPrivateHalf(session.pubkey, list.content).then((privateTags) => ({
        publicTags: list.tags,
        privateTags,
      }));
      session.opened = { list, tags };
    }
    const opened = session.opened;
    try {
      const tags = await whileCurrent(session, opened.tags);
      if (session.newest === list) return { list, tags };
      // A newer copy arrived while the signer was busy with this one.
    } catch (err) {
      if (session.opened === opened) session.opened = null; // ask again next time
      throw err;
    }
  }
}

/** Encrypt, date and sign the list that takes the place of `base`. */
async function signList(
  session: ListSession,
  { publicTags, privateTags }: SavedTags,
  base: NostrEvent | null,
): Promise<NostrEvent> {
  const refused = () => fail("Your signer did not sign the change.");
  const { pubkey } = session;
  const content =
    privateTags.length > 0
      ? await whileCurrent(session, nip44Encrypt(pubkey, JSON.stringify(privateTags)).catch(refused))
      : "";
  const signed = await whileCurrent(
    session,
    signWithAccount({
      pubkey,
      // Newer than the copy it replaces, or relays keep that one.
      created_at: Math.max(nowSeconds(), (base?.created_at ?? 0) + 1),
      kind: SAVED_LIST_KIND,
      tags: publicTags,
      content,
    }).catch(refused),
  );
  // An extension signs with whichever account it has selected.
  if (!isOwnList(session, signed)) fail("Your signer answered for another account.");
  return signed;
}

const hasRoom = (list: SavedTags): boolean =>
  savedItems(list).length <= MAX_SAVED &&
  new TextEncoder().encode(JSON.stringify(list.privateTags)).length <= MAX_PRIVATE_BYTES;

/**
 * Put `key` on the list, or take it off. Resolves with the list as it is then,
 * once a relay took the change or when the list read that way already. When it
 * throws, no relay is known to have taken the change.
 *
 * Changes must run one after the other (savedStore sees to it): each is made
 * on what the one before it left.
 */
export async function changeList(session: ListSession, key: SavedKey, on: boolean): Promise<SavedTags> {
  await takeKeptCopy(session);
  const reading = await askRelays(session);
  try {
    for (let run = 0; run <= MAX_RESTARTS; run++) {
      const { list: base, tags: before } = await openList(session);
      const after = on ? withItem(before, key) : withoutItem(before, key);
      if (!after) return before;
      if (base && isAhead(base)) {
        fail("Your saved items on the relays are dated in the future. Check this computer's clock.");
      }
      if (on && !hasRoom(after)) fail("There is no room for more saved items. Remove some first.");

      const signed = await signList(session, after, base);
      // A signature can take minutes when the signer asks the person. If the
      // list was saved elsewhere meanwhile, start over on that copy.
      if (session.newest !== base) continue;
      if (reading.isOutdated()) fail("Your relay list has just changed. Try again.");

      // Only to the relays that answered: another one may hold a copy that
      // this change never saw.
      const { accepted } = relayManager.publishTracked(signed, [...reading.answered]);
      if (!(await accepted)) fail("No relay took the change. Try again in a moment.");
      take(session, signed);
      // The relay's echo may have been taken in first: same event, other object.
      if (session.newest?.id === signed.id) session.opened = { list: session.newest, tags: Promise.resolve(after) };
      return after;
    }
    return fail("Your saved items keep changing on another device. Try again.");
  } finally {
    reading.stop();
  }
}
