import { store } from "@/store";
import { relayListAnswered } from "@/store/slices/identitySlice";
import { EVENT_KINDS, type NostrEvent, type NostrFilter } from "@/types/nostr";
import { getUserState, saveUserState } from "../db/userStateStore";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "./constants";
import { getSigner, takeRelayList } from "./loginFlow";
import { keptOwnList, newestOwnList, takeOwnList } from "./ownListStore";
import { signWithAccount } from "./publish";
import { INDEXER_URL_SET, isIndexerSafe, relayManager } from "./relayManager";
import { normalizeRelayUrl } from "./relayUrl";
import { isNewerEvent } from "./replaceable";
import { verifyEventSync } from "./verifyEvent";

/**
 * Changing one of the person's own whole lists: mutes, pins, follows, saved
 * items, message relays, the profile.
 *
 * Such a list is one replaceable event. Other apps write it too, and a new
 * version erases whatever it leaves out. So a change is made on the newest copy
 * there is, read right before it:
 *
 *   await changeOwnList({
 *     pubkey,
 *     kind: EVENT_KINDS.MUTE_LIST,
 *     needsOwnRelay: true,
 *     protectsPerson: true,
 *     change: (base) => ({
 *       tags: [...(base?.tags ?? []), ["p", them]],
 *       content: base?.content ?? "",
 *     }),
 *     adopt: showMutes,
 *   });
 *
 * `change` answers with the whole list as it should read, and leaves in place
 * what it does not know. It may run more than once. Copies that arrive outside
 * a change (at login, from a standing subscription) go through `takeOwnList`
 * (ownListStore), which answers with the one to show.
 *
 * What this file sees to:
 * - Where the lists live is known first (`ownRelaysKnown`).
 * - Every relay a list lives on is asked and waited for. What was not found is
 *   unknown, not empty, while one that may hold it is silent.
 * - A relay that did not answer is not written to: it may hold a copy that the
 *   change never saw.
 * - The question stays open until the change is saved. If a newer copy turns
 *   up, the change is made again on that one.
 * - A list is dated from before the relays were read, however long the signer
 *   takes. Another device that saved something in between can tell by the date
 *   that this list has not seen it.
 * - Nothing is sent late: not from a connection's queue, not by the outbox.
 * - After every wait the account must still be signed in.
 * - Changes to a list run one at a time, so a quick second one builds on the
 *   first.
 */

/** How long a change waits for relays. */
const READ_TIMEOUT_MS = 6_000;
/** The same while the app starts, when no relay has answered anything yet. */
const START_TIMEOUT_MS = 12_000;
/** `publishTracked` gives up before this. */
const OK_TIMEOUT_MS = 15_000;
/** How often a wait looks at the connections. */
const POLL_MS = 250;
/** A relay that waits between two dials is dialed at most this often, until that
 *  has failed once. */
const REDIAL_MS = 1_000;
/** Times a change is made anew, or the same one is sent, before it is given up. */
const MAX_TRIES = 3;

/** The list could not be read, or nothing was saved. The message is written
 *  for the person. */
export class ListNotSaved extends Error {
  override name = "ListNotSaved";

  /** `later`: relays were silent and nobody has been asked to sign, so the
   *  same change can be tried again later without a click. */
  constructor(
    message: string,
    readonly later = false,
  ) {
    super(message);
  }
}

export interface OwnList {
  pubkey: string;
  kind: number;
  /** For somebody with relays of their own, one of those has to answer and to
   *  take the change: the app relay alone does not know what another app saved,
   *  and another app does not look there. */
  needsOwnRelay?: boolean;
  /** For a list that protects the person, such as mutes: a change on what is
   *  known is better than none. Once they have turned off all of their own
   *  relays, the app relay is enough. And as soon as a copy of the list is known,
   *  it is changed although nobody can say which relays are theirs. */
  protectsPerson?: boolean;
  /** Nobody has clicked for this change. It is made only when nothing at all is
   *  uncertain, and can wait for that. */
  isAutomatic?: boolean;
  /** Relays where this list lives besides the person's own and the app's. */
  alsoOn?: readonly string[];
  /** Relays that are asked too and never written to, such as the indexers for
   *  the kinds they serve.
   *
   *  Once one of these or of `alsoOn` has said that there is no list, a relay
   *  that cannot be reached at all no longer stops a first one. For somebody
   *  without a relay list any default relay can say so: those are the app's
   *  choice, and one that is down must not stop them. The app relay alone never
   *  counts, because other apps do not save there. */
  extraRelays?: readonly string[];
}

export interface ListContent {
  tags: string[][];
  content: string;
}

/** What the relays said, next to the list itself. */
export interface Reading {
  /** The relays of the list that did not answer. `unreachable`: the app could
   *  not connect to it, now or before. Otherwise the relay is silent, or still
   *  connecting for the first time. When the person has turned off all of their
   *  own relays, those are named too: nobody has asked them. */
  missing: { url: string; unreachable: boolean }[];
  /** One of `extraRelays` answered. */
  extraAnswered: boolean;
}

export interface ListChange extends OwnList {
  /** The list as it should read, or null to leave it. `base` is the newest
   *  copy. Null means that there is none, for certain, unless `reading` names
   *  relays that nobody could ask. A first list starts with `keptEntries`. */
  change(base: NostrEvent | null, reading: Reading): ListContent | null | Promise<ListContent | null>;
  /** Show the newest copy in the app, whether the change was saved or not. */
  adopt?(list: NostrEvent): void;
}

const norm = (url: string) => normalizeRelayUrl(url) ?? url;
const identity = () => store.getState().identity;
const connectionOf = (url: string) => relayManager.getAllConnections().get(url);
const socketOf = (url: string) => connectionOf(url)?.openSocket() ?? null;
/** Not connected, and a dial since the login has failed. Asked only after a wait
 *  that had it dialed again: if the new dial has not failed yet, the relay is one
 *  where that takes longer than anything here waits. */
const isOutOfReach = (url: string) => !socketOf(url) && (connectionOf(url)?.getFailedDials() ?? 0) > 0;

/** The relays the person has not turned off, each once. */
function turnedOn(urls: readonly string[]): string[] {
  const off = new Set(store.getState().relays.disabledRelays.map(norm));
  return [...new Set(urls.map(norm))].filter((url) => !off.has(url));
}

/** Short, because a notice shows two lines. */
function noAnswerFrom(urls: string[], about = ""): string {
  const names = urls.map((url) => url.replace(/^wss?:\/\//, ""));
  const shown = names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(", ");
  return `No answer from ${shown}${about}. Try again later, or turn ${names.length > 1 ? "them" : "it"} off in Settings.`;
}

const allTurnedOff = (whose: string) =>
  new ListNotSaved(`All of your ${whose}relays are turned off in Settings → Relays.`);

/** Leaving an account lets go of its signer first and then hangs up its relays.
 *  From then on none of them may be dialed: the next account would be connected
 *  to it. */
const isSignedIn = (pubkey: string) => identity().pubkey === pubkey && getSigner() !== null;

function assertSignedIn(pubkey: string): void {
  if (!isSignedIn(pubkey)) throw new ListNotSaved("Another account is signed in now.");
}

/** Wait for `work`, and go on only if the account is still signed in: the next
 *  one's signer is not asked about this one's list. For the waits inside a
 *  `change` too. */
export async function whileSignedIn<T>(pubkey: string, work: Promise<T>): Promise<T> {
  const [outcome] = await Promise.allSettled([work]);
  // Before the outcome: another account's signer cannot open this list, and
  // that must not read as a broken one.
  assertSignedIn(pubkey);
  if (outcome.status === "rejected") throw outcome.reason;
  return outcome.value;
}

/**
 * For a `change` that is told that there is no copy: the entries a first list
 * starts with. Versions up to 0.8.3 kept those of some lists in the user state
 * (`key`), and not the list itself. If they are there, a list was somewhere, and
 * only a relay can say what else is on it. So this throws while any relay of the
 * list is missing, also one that cannot be reached.
 *
 * It throws as well when all of the person's own relays are turned off: nobody
 * has asked those.
 */
export async function keptEntries<T>(pubkey: string, key: string, { missing }: Reading): Promise<T[]> {
  if (missing.some(({ url }) => turnedOn([url]).length === 0)) throw allTurnedOff("own ");
  const kept = (await whileSignedIn(pubkey, getUserState<T[]>(key))) ?? [];
  if (kept.length > 0 && missing.length > 0) throw new ListNotSaved(noAnswerFrom(missing.map(({ url }) => url)), true);
  return kept;
}

/** The question for a person's newest list of one kind, put to some relays. It
 *  stays open, so that a copy saved elsewhere meanwhile is noticed. */
class ListRequest {
  private readonly subId: string;
  private readonly filters: NostrFilter[];
  /** Who has answered, and on which socket. */
  private readonly answers = new Map<string, object>();
  /** Failed dials that say nothing about now. */
  private readonly failedBefore = new Map<string, number>();
  /** Copies that are still being taken in. */
  private taking: Promise<unknown> = Promise.resolve();
  private wake = () => {};

  constructor(
    /** The relays that are waited for. */
    private readonly urls: string[],
    { pubkey, kind }: OwnList,
    onCopy: (event: NostrEvent, url: string) => Promise<unknown>,
    onAnswer: (url: string) => void = () => {},
    /** Asked, but not waited for. */
    others: string[] = [],
  ) {
    for (const url of urls) {
      // The person or the app has chosen them, so they may be signed in to.
      // Where that is not so, a list that is kept back reads as an empty one.
      relayManager.pinRelay(url);
      this.countFromNow(url);
    }
    this.filters = [{ kinds: [kind], authors: [pubkey], limit: 1 }];
    this.subId = relayManager.subscribe({
      filters: this.filters,
      relayUrls: [...urls, ...others],
      // On a full relay this must not wait for a slot, nor give its own back
      // while the signer is busy.
      priority: "view",
      onEvent: (event, url) => {
        this.taking = Promise.allSettled([this.taking, onCopy(event, norm(url))]).then(() => this.wake());
      },
      onEOSE: (_subId, url) => {
        // None: the app hung up itself, and this is not the relay's answer.
        const socket = socketOf(norm(url));
        void this.taking.then(() => {
          if (socket) this.answers.set(norm(url), socket);
          if (socket) onAnswer(norm(url));
          this.wake();
        });
      },
    });
  }

  /** Only a dial made from now on tells whether the relay can be reached, not
   *  one that is under way. */
  private countFromNow(url: string): void {
    const conn = connectionOf(url);
    this.failedBefore.set(url, (conn?.getFailedDials() ?? 0) + (conn?.getStatus() === "connecting" ? 1 : 0));
  }

  /** Before the next wait: relays that were lost after their answer get as good
   *  a chance as at the start. One that has ended the question meanwhile, as
   *  some do when nothing happens, would not have told of a newer copy: it is
   *  asked again. Answers with those. */
  renew(): string[] {
    const ended: string[] = [];
    for (const url of [...this.answers.keys()]) {
      if (this.wasLost(url)) this.countFromNow(url);
      else if (!connectionOf(url)!.hasSubscription(this.subId)) ended.push(url);
    }
    for (const url of ended) {
      this.answers.delete(url);
      connectionOf(url)!.subscribe(this.subId, this.filters, { priority: "view" });
    }
    return ended;
  }

  /** It answered, and the connection has stood ever since. */
  hasAnswered(url: string): boolean {
    const socket = socketOf(url);
    return !!socket && this.answers.get(url) === socket;
  }

  /** It answered on a connection that is gone. */
  wasLost(url: string): boolean {
    return this.answers.has(url) && !this.hasAnswered(url);
  }

  /** A dial made for this question has failed. */
  isUnreachable(url: string): boolean {
    return !socketOf(url) && (connectionOf(url)?.getFailedDials() ?? 0) > (this.failedBefore.get(url) ?? 0);
  }

  /** No answer will come: unreachable, or it closed the question. */
  hasGivenUp(url: string): boolean {
    return socketOf(url) ? !connectionOf(url)!.hasSubscription(this.subId) : this.isUnreachable(url);
  }

  /** Wait until `isDone`, `ms` at most. Relays that are not connected are
   *  dialed meanwhile: one that waits out its backoff may well be back. Not
   *  one that the person turns off while this waits. */
  async until(isDone: () => boolean, ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (!isDone() && Date.now() < end) {
      for (const url of turnedOn(this.urls)) {
        const conn = connectionOf(url);
        if (!conn) {
          relayManager.connect(url, "read");
          this.failedBefore.set(url, 0);
        } else if (this.isUnreachable(url)) conn.kick();
        else conn.kick(REDIAL_MS);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, POLL_MS);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }

  close(): void {
    relayManager.closeSubscription(this.subId);
  }
}

// ── Where the lists live ──────────────────────────────────────────────

/** Where a person's relay list (kind 10002) is looked up. One of each has to
 *  answer: the first are asked for such lists by most apps, the others are
 *  where this app and many more save them. */
const LOOKUP_RELAYS = [INDEXER_RELAYS, BOOTSTRAP_RELAYS];

/** User-state key: the date of the relay list that was the newest one for
 *  certain when this computer last knew, 0 for none. */
const CERTAIN_KEY = "relay_list_certain";

interface Lookup {
  /** Relays that said nothing although a whole search went by. */
  silent: Set<string>;
  /** One search at a time, whoever waits for it. */
  search: Promise<void> | null;
}

/** By signer: the next login starts afresh. */
const lookups = new WeakMap<object, Lookup>();
function lookup(): Lookup {
  const signer = getSigner()!;
  const known = lookups.get(signer) ?? { silent: new Set(), search: null };
  lookups.set(signer, known);
  return known;
}

/** Who has answered the question for the relay list in this session. */
const answeredSearch = () => new Set(identity().relayListAnsweredBy.map(norm));

/** The key was made here, in this session: nobody has saved anything with it
 *  anywhere else. */
function isNewKey(): boolean {
  const { identity, onboarding } = store.getState();
  return onboarding.loginMethod === "generate" && identity.signerType === "tauri_keystore";
}

/** The relays that may have a newer relay list than the newest one known, and
 *  have not answered. None of them left: that one is the right one, or there is
 *  none. A relay that `isGone` does not count, unless all of its kind are. */
function uncertain(isGone: (url: string) => boolean, isAutomatic = false): string[] {
  if (isNewKey()) return [];
  const answered = answeredSearch();
  return LOOKUP_RELAYS.flatMap((group) => {
    const on = turnedOn(group);
    const missing = on.filter((url) => !answered.has(url));
    // Whoever clicks has turned the others off. A change they do not know of
    // must not go past one that was never asked.
    const off = isAutomatic ? group.map(norm).filter((url) => !on.includes(url) && !answered.has(url)) : [];
    return [...(missing.length < on.length ? missing.filter((url) => !isGone(url)) : missing), ...off];
  });
}

const newestRelayListDate = async (pubkey: string) =>
  (await keptOwnList(pubkey, EVENT_KINDS.RELAY_LIST))?.created_at ?? 0;

const lastCertainDate = () => getUserState<number>(CERTAIN_KEY).catch(() => undefined);

/** Can this list be changed although a silent relay may have a newer relay
 *  list? A click goes by the one that was certain in an earlier session, as long
 *  as nobody has sent a newer one since. */
async function isWellEnoughKnown({ pubkey, kind, protectsPerson, isAutomatic }: OwnList): Promise<boolean> {
  if (kind === EVENT_KINDS.RELAY_LIST || isAutomatic) return false;
  if (protectsPerson && (await keptOwnList(pubkey, kind))) return true;
  return (await lastCertainDate()) === (await newestRelayListDate(pubkey));
}

async function noteCertain(pubkey: string): Promise<void> {
  const date = await newestRelayListDate(pubkey);
  if ((await lastCertainDate()) !== date && isSignedIn(pubkey)) await saveUserState(CERTAIN_KEY, date).catch(() => {});
}

/**
 * A person's lists live on the relays that their relay list (kind 10002) names,
 * and they may have changed that list elsewhere. Which one is the newest is
 * certain once every relay where it is looked up has answered. The first one
 * that arrives settles nothing: a slower relay may have a newer one. A relay
 * that cannot be reached does not count, or one that is gone for good would keep
 * people from saving anything.
 *
 * Resolves when `list` can be changed: when that is certain, or known well
 * enough for this list. Relays that have not answered are asked once more. If
 * that does not help, this throws with their names.
 */
export async function ownRelaysKnown(list: OwnList): Promise<void> {
  const problem = await whyUncertain(list);
  if (problem) throw new ListNotSaved(problem, true);
}

async function whyUncertain(list: OwnList): Promise<string | null> {
  const { pubkey, isAutomatic } = list;
  assertSignedIn(pubkey);
  const known = lookup();
  const missing = () => uncertain((url) => known.silent.has(url) && isOutOfReach(url), isAutomatic);
  const isEnough = () => whileSignedIn(pubkey, isWellEnoughKnown(list));

  let relays = missing();
  if (relays.length > 0) {
    // They have had their time in this session.
    if (relays.every((url) => known.silent.has(url)) && (await isEnough())) return null;
    known.search ??= findRelayList(pubkey, known.silent).finally(() => (known.search = null));
    await whileSignedIn(pubkey, known.search);
    relays = missing();
  }
  if (relays.length === 0) {
    await whileSignedIn(pubkey, noteCertain(pubkey));
    return null;
  }
  if (await isEnough()) return null;
  return identity().relayListAnsweredBy.length > 0
    ? noAnswerFrom(relays, " about your relay list")
    : "No relay answered. Try again in a moment.";
}

/** Ask the relays that have not answered yet. Those that do not answer now
 *  either are added to `silent`. */
async function findRelayList(pubkey: string, silent: Set<string>): Promise<void> {
  const answered = answeredSearch();
  const asked = turnedOn(LOOKUP_RELAYS.flat()).filter((url) => !answered.has(url));
  const request = new ListRequest(
    asked,
    { pubkey, kind: EVENT_KINDS.RELAY_LIST },
    (event) => takeRelayList(pubkey, event),
    (url) => store.dispatch(relayListAnswered(url)),
  );
  try {
    await request.until(
      () => !isSignedIn(pubkey) || uncertain((url) => request.isUnreachable(url)).length === 0,
      answered.size === 0 ? START_TIMEOUT_MS : READ_TIMEOUT_MS,
    );
    assertSignedIn(pubkey);
    for (const url of asked) if (!answeredSearch().has(url)) silent.add(url);
  } finally {
    request.close();
  }
}

interface ListRelays {
  /** The write relays the person has listed. */
  own: string[];
  /** Those of them that are turned off. */
  off: string[];
  /** Where the list lives: those, the app relay and `alsoOn`. For somebody who
   *  has listed none, the default relays. */
  home: string[];
  /** `extraRelays`. */
  extra: string[];
  /** Any other relay the app writes to. It is not waited for, and gets a new
   *  version only in place of an older one. */
  others: string[];
}

function relaysOf(list: OwnList): ListRelays {
  // The app sends the indexers no request for a kind they do not serve.
  const isServed = isIndexerSafe([{ kinds: [list.kind] }]);
  const serving = (urls: readonly string[]) => urls.filter((url) => isServed || !INDEXER_URL_SET.has(norm(url)));
  const listed = serving(identity().relayList.filter((r) => r.mode !== "read").map((r) => r.url));
  const own = turnedOn(listed);
  const home = turnedOn([
    APP_RELAY,
    ...(listed.length > 0 ? listed : BOOTSTRAP_RELAYS),
    ...serving(list.alsoOn ?? []),
  ]);
  const off = listed.map(norm).filter((url) => !own.includes(url));
  const isOwnRelayMissing = list.needsOwnRelay && off.length > 0 && own.length === 0;
  if (home.length === 0 || (isOwnRelayMissing && !list.protectsPerson)) throw allTurnedOff(home.length > 0 ? "own " : "");
  const extra = turnedOn(serving(list.extraRelays ?? [])).filter((url) => !home.includes(url));
  const others = turnedOn(serving(relayManager.getWriteRelays().map((c) => c.url)));
  return { own, off, home, extra, others: others.filter((url) => !home.includes(url) && !extra.includes(url)) };
}

// ── Reading and writing ───────────────────────────────────────────────

/** One look at a list, open until it is closed. */
class ListReading {
  /** The date of what comes of it, unless the copy it replaces is newer. */
  private readonly began = Math.floor(Date.now() / 1000);
  private relays!: ListRelays;
  private request: ListRequest | null = null;
  /** Relays that kept silent in an earlier wait: not waited for again. */
  private readonly silent = new Set<string>();
  /** Relays that have a copy, and the id of the last one they sent. */
  private readonly copies = new Map<string, string>();
  /** The signer has been asked, and is not asked again without a click. */
  private wasSigned = false;
  /** Settles when no relay is being sent the change any more. */
  private sent: Promise<unknown> = Promise.resolve();

  constructor(private readonly list: OwnList) {}

  /** The newest copy there is, or null for certain. Throws when the relays did
   *  not say enough to know. Can be called again: what still stands is not
   *  asked again. */
  async newest(): Promise<NostrEvent | null> {
    const { pubkey, kind } = this.list;
    for (let i = 0; i < MAX_TRIES; i++) {
      const uncertain = await whyUncertain(this.list);
      if (uncertain) throw new ListNotSaved(uncertain, !this.wasSigned);
      await whileSignedIn(pubkey, keptOwnList(pubkey, kind));
      let askedAgain: string[] = [];
      if (!this.request || this.hasMoved()) this.ask();
      else askedAgain = this.request.renew();
      const request = this.request!;
      const waited = [...this.relays.home, ...this.relays.extra, ...askedAgain];
      const isSettled = () =>
        waited.every((url) => request.hasAnswered(url) || request.hasGivenUp(url) || (this.silent.has(url) && !request.wasLost(url)));
      await request.until(
        // Over early only if it is enough: a relay that is down now may be back
        // before the time is up.
        () => !isSignedIn(pubkey) || this.hasMoved() || (isSettled() && !this.problem()),
        READ_TIMEOUT_MS,
      );
      assertSignedIn(pubkey);
      if (this.hasMoved()) continue;
      const problem = this.problem();
      if (problem) throw new ListNotSaved(problem, !this.wasSigned);
      for (const url of waited) if (!request.hasAnswered(url)) this.silent.add(url);
      return newestOwnList(pubkey, kind);
    }
    throw new ListNotSaved("Your relay list has just changed. Try again.", !this.wasSigned);
  }

  /** The list is on other relays by now. */
  private hasMoved(): boolean {
    const { own, home, extra } = relaysOf(this.list);
    return [own, home, extra].join() !== [this.relays.own, this.relays.home, this.relays.extra].join();
  }

  private ask(): void {
    const { pubkey, kind } = this.list;
    this.request?.close();
    this.relays = relaysOf(this.list);
    const { home, extra, others } = this.relays;
    this.silent.clear();
    // These had their time when the relay list was looked for.
    for (const url of extra) if (lookup().silent.has(url) && !answeredSearch().has(url)) this.silent.add(url);
    this.request = new ListRequest(
      [...home, ...extra],
      this.list,
      async (event, url) => {
        if (event.kind === kind && (await takeOwnList(event, pubkey))) this.copies.set(url, event.id);
      },
      undefined,
      others,
    );
  }

  report(): Reading {
    const { own, off, home, extra } = this.relays;
    const hasAnswered = (url: string) => this.request!.hasAnswered(url);
    const notAsked = own.length === 0 || this.list.isAutomatic ? off : [];
    return {
      missing: [
        ...home.filter((url) => !hasAnswered(url)).map((url) => ({ url, unreachable: isOutOfReach(url) })),
        ...notAsked.map((url) => ({ url, unreachable: false })),
      ],
      extraAnswered: extra.some(hasAnswered),
    };
  }

  /** Why the answers so far do not tell what is on the list. */
  private problem(): string | null {
    const { pubkey, kind, needsOwnRelay, isAutomatic, alsoOn = [] } = this.list;
    const { own, off, home } = this.relays;
    const hasAnswered = (url: string) => this.request!.hasAnswered(norm(url));
    if (!home.some(hasAnswered)) return "No relay answered. Try again in a moment.";
    if (needsOwnRelay && own.length > 0 && !own.some(hasAnswered)) {
      return "None of your own relays answered. Try again in a moment, or check Settings → Relays.";
    }
    // `whyUncertain` has made sure of the relay list.
    if (newestOwnList(pubkey, kind) || kind === EVENT_KINDS.RELAY_LIST || isNewKey()) return null;
    const { missing, extraAnswered } = this.report();
    // Whoever clicks knows what they have turned off.
    const unknown = isAutomatic ? missing : missing.filter((relay) => home.includes(relay.url));
    const hasListedNone = own.length + off.length === 0;
    const elsewhere = [...alsoOn, ...(hasListedNone ? home : [])].filter((url) => norm(url) !== norm(APP_RELAY));
    const saysNone = extraAnswered || elsewhere.some(hasAnswered);
    if (unknown.length === 0 || (saysNone && unknown.every((relay) => relay.unreachable))) return null;
    return noAnswerFrom(unknown.map((relay) => relay.url));
  }

  /** One of the relays where the list lives has this very copy. */
  isSaved(copy: NostrEvent): boolean {
    return this.relays.home.some((url) => this.copies.get(url) === copy.id);
  }

  /** Sign what takes the place of `base`. */
  async sign({ tags, content }: ListContent, base: NostrEvent | null): Promise<NostrEvent> {
    const { pubkey, kind } = this.list;
    this.wasSigned = true;
    const signed = await whileSignedIn(
      pubkey,
      signWithAccount({
        pubkey,
        kind,
        tags,
        content,
        // Newer than the copy it replaces, or relays keep that one. Whoever took
        // a copy from the future takes this one too. Otherwise from before the
        // relays were read, not from now: dated later, it would look as if it had
        // seen what another device saves in between, and left that out on purpose.
        created_at: Math.max(this.began, (base?.created_at ?? 0) + 1),
      }).catch(() => {
        throw new ListNotSaved("Your signer did not sign the change.");
      }),
    );
    // An extension signs with whichever account it has selected.
    if (signed.pubkey !== pubkey) throw new ListNotSaved("Your signer answered for another account.");
    const isThisChange = signed.kind === kind && isSame({ tags, content }, signed) && (!base || isNewerEvent(signed, base));
    if (!isThisChange || !verifyEventSync(signed)) {
      throw new ListNotSaved("Your signer signed something else than this change.");
    }
    return signed;
  }

  /** Send `signed`, which was made from `base`, to the relays that answered.
   *  False: a newer copy has turned up, and the change must be made again. */
  async publish(signed: NostrEvent, base: NostrEvent | null): Promise<boolean> {
    const { pubkey, kind, needsOwnRelay } = this.list;
    const newestId = () => newestOwnList(pubkey, kind)?.id;
    /** Nobody has saved another version. */
    const isCurrent = () => newestId() === base?.id || newestId() === signed.id;
    /** Nor has this relay hung up since its answer. */
    const live = (url: string) => isCurrent() && this.request!.hasAnswered(norm(url));

    for (let i = 0; i < MAX_TRIES; i++) {
      // The signer may have taken minutes. Relays that hung up since are asked
      // again: another device may have saved something meanwhile.
      await this.newest();
      if (!isCurrent()) return false;

      const { own, home, others } = this.relays;
      const targets = [...home, ...others.filter((url) => this.copies.has(url))].filter(live);
      const first = needsOwnRelay && own.length > 0 ? targets.filter((url) => own.includes(url)) : targets;
      const sockets = first.map(socketOf);
      const isLost = (url: string, at: number) => socketOf(url) !== sockets[at];

      const { accepted, outcome } = relayManager.publishTracked(signed, first, { live });
      let isTaken: boolean | undefined;
      void accepted.then((url) => (isTaken = url !== null));
      await this.request!.until(
        () => !isSignedIn(pubkey) || isTaken !== undefined || newestId() !== base?.id || first.every(isLost),
        OK_TIMEOUT_MS,
      );
      // A relay that sends it back has it, whether or not its OK arrives.
      if (isTaken || newestId() === signed.id) {
        await takeOwnList(signed, pubkey);
        const rest = targets.filter((url) => !first.includes(url));
        this.sent = Promise.all([outcome, relayManager.publishTracked(signed, rest, { live }).outcome]);
        return true;
      }
      // A relay that wants a sign-in first would be sent it after that.
      for (const url of first) connectionOf(url)?.takeBack(signed);
      if (!isCurrent()) return false;
      // Whoever still stands has said no, or nothing.
      if (!first.some(isLost)) break;
    }
    const nobody = needsOwnRelay && this.relays.own.length > 0 ? "None of your own relays" : "No relay";
    throw new ListNotSaved(`${nobody} took the change. Try again in a moment.`);
  }

  close(): void {
    // A relay that was busy may still be sent the change. It goes there only
    // while no newer copy is known, so the question stays open until then.
    void this.sent.then(() => this.request?.close());
  }
}

/** The newest copy there is, or null when there is none. Throws a
 *  `ListNotSaved` when the relays did not say enough to know. */
export async function readOwnList(list: OwnList): Promise<NostrEvent | null> {
  const reading = new ListReading(list);
  try {
    return await reading.newest();
  } finally {
    reading.close();
  }
}

const isSame = ({ tags, content }: ListContent, base: NostrEvent | null) =>
  content === (base?.content ?? "") && JSON.stringify(tags) === JSON.stringify(base?.tags ?? []);

async function runChange(c: ListChange): Promise<NostrEvent | null> {
  const { pubkey, kind } = c;
  const reading = new ListReading(c);
  try {
    for (let i = 0; i < MAX_TRIES; i++) {
      const base = await reading.newest();
      const next = await whileSignedIn(pubkey, Promise.resolve(c.change(base, reading.report())));
      // A copy that only this computer has is not saved: it is signed anew. An
      // empty list where there is none says nothing new.
      if (!next || (isSame(next, base) && (!base || reading.isSaved(base)))) return base;
      // `change` may have waited for the signer.
      if (newestOwnList(pubkey, kind)?.id !== base?.id) continue;
      const signed = await reading.sign(next, base);
      if (await reading.publish(signed, base)) return signed;
    }
    throw new ListNotSaved("The list keeps changing on another device. Try again.");
  } finally {
    reading.close();
    const list = newestOwnList(pubkey, kind);
    if (list && isSignedIn(pubkey)) c.adopt?.(list);
  }
}

/** By account and kind: nothing waits for a signer that is no longer in use. */
const queues = new Map<string, Promise<unknown>>();

/** Change a list. Resolves with the list as it is then: saved on a relay, or
 *  unchanged because it read that way already. Rejects with a `ListNotSaved`
 *  when nothing was saved. */
export function changeOwnList(c: ListChange): Promise<NostrEvent | null> {
  const key = `${c.pubkey}:${c.kind}`;
  const run = (queues.get(key) ?? Promise.resolve()).then(() => runChange(c));
  const done = run.catch(() => {});
  queues.set(key, done);
  void done.then(() => {
    if (queues.get(key) === done) queues.delete(key);
  });
  return run;
}
