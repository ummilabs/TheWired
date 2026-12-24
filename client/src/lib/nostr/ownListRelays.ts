import { store } from "@/store";
import { relayListAnswered, setRelayList } from "@/store/slices/identitySlice";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "./constants";
import { getSigner, takeRelayList } from "./loginFlow";
import { isAhead, keptOwnList, newestOwnList, takeOwnList } from "./ownListStore";
import { signWithAccount } from "./publish";
import { INDEXER_URL_SET, isIndexerSafe, relayManager } from "./relayManager";
import { normalizeRelayUrl } from "./relayUrl";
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
 *     evenWithOwnRelaysOff: true,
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
  /** For a list that protects the person, such as mutes: once they have turned
   *  off all of their own relays, the app relay is enough. Without this the
   *  change is refused then. */
  evenWithOwnRelaysOff?: boolean;
  /** Relays where this list lives besides the person's own and the app's. */
  alsoOn?: readonly string[];
  /** Relays that are asked too and never written to, such as the indexers for
   *  the kinds they serve.
   *
   *  Once one of these or of `alsoOn` has said that there is no list, a relay
   *  that cannot be reached at all no longer stops a first one. */
  extraRelays?: readonly string[];
}

export interface ListContent {
  tags: string[][];
  content: string;
}

/** What the relays said, next to the list itself. */
export interface Reading {
  /** The relays of the list that did not answer. `unreachable`: a connect made
   *  for this reading failed. Otherwise the relay is silent, or still
   *  connecting. */
  missing: { url: string; unreachable: boolean }[];
  /** One of `extraRelays` answered. */
  extraAnswered: boolean;
}

export interface ListChange extends OwnList {
  /** The list as it should read, or null to leave it. `base` is the newest
   *  copy; null means that there is none, for certain. */
  change(base: NostrEvent | null, reading: Reading): ListContent | null | Promise<ListContent | null>;
  /** Show the newest copy in the app, whether the change was saved or not. */
  adopt?(list: NostrEvent): void;
}

const norm = (url: string) => normalizeRelayUrl(url) ?? url;
const identity = () => store.getState().identity;
const connectionOf = (url: string) => relayManager.getAllConnections().get(url);
const socketOf = (url: string) => connectionOf(url)?.openSocket() ?? null;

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

/** The question for a person's newest list of one kind, put to some relays. It
 *  stays open, so that a copy saved elsewhere meanwhile is noticed. */
class ListRequest {
  private readonly subId: string;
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
    this.subId = relayManager.subscribe({
      filters: [{ kinds: [kind], authors: [pubkey], limit: 1 }],
      relayUrls: [...urls, ...others],
      // On a full relay this must not wait for a slot, nor give its own back
      // while the signer is busy.
      priority: "view",
      onEvent: (event, url) => {
        this.taking = Promise.allSettled([this.taking, onCopy(event, norm(url))]);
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
   *  a chance as at the start. */
  renew(): void {
    for (const url of this.answers.keys()) if (this.wasLost(url)) this.countFromNow(url);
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
   *  dialed meanwhile: one that waits out its backoff may well be back. */
  async until(isDone: () => boolean, ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (!isDone() && Date.now() < end) {
      for (const url of this.urls) {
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

const isKnown = () => identity().relayListCreatedAt !== 0;

/** One search at a time, whoever waits for it. */
let search: { pubkey: string; done: Promise<void> } | null = null;

/**
 * Nobody knows where the person's lists live until their relay list (kind
 * 10002) has arrived in this session, or the relays that could have it have
 * said that there is none. The one kept on this computer does not tell: they
 * may have changed it elsewhere.
 *
 * Resolves once it is known. While it is not, the relays that kept silent at
 * login are asked once more; if that does not help, this throws with their
 * names. An indexer that cannot be reached at all does not count, or one that
 * is gone for good would keep new people from saving anything.
 */
export async function ownRelaysKnown(pubkey: string): Promise<void> {
  assertSignedIn(pubkey);
  if (isKnown()) return;
  if (search?.pubkey !== pubkey) {
    const mine = { pubkey, done: findRelayList(pubkey) };
    const over = () => {
      if (search === mine) search = null;
    };
    mine.done.then(over, over);
    search = mine;
  }
  await whileSignedIn(pubkey, search.done);
}

/** The relays that have not said whether they have the person's relay list. */
export function silentLookupRelays(): string[] {
  const answered = new Set(identity().relayListAnsweredBy.map(norm));
  return turnedOn([...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS]).filter((url) => !answered.has(url));
}

async function findRelayList(pubkey: string): Promise<void> {
  const nobodyYet = identity().relayListAnsweredBy.length === 0;
  const request = new ListRequest(
    silentLookupRelays(),
    { pubkey, kind: EVENT_KINDS.RELAY_LIST },
    (event) => takeRelayList(pubkey, event),
    (url) => store.dispatch(relayListAnswered(url)),
  );
  /** Every relay that could have the list has said no, apart from indexers
   *  that are `gone`. */
  const isNone = (gone: (url: string) => boolean) => {
    const silent = silentLookupRelays();
    return (
      silent.every((url) => INDEXER_URL_SET.has(url) && gone(url)) &&
      (silent.length === 0 || turnedOn(INDEXER_RELAYS).some((url) => !silent.includes(url)))
    );
  };
  try {
    await request.until(
      () => !isSignedIn(pubkey) || isKnown() || isNone((url) => request.isUnreachable(url)),
      nobodyYet ? START_TIMEOUT_MS : READ_TIMEOUT_MS,
    );
    assertSignedIn(pubkey);
    if (isKnown()) return;
    // A dial can take longer than this wait to fail. One that failed since the
    // login tells as much.
    if (isNone((url) => !socketOf(url) && (connectionOf(url)?.getFailedDials() ?? 0) > 0)) {
      store.dispatch(setRelayList({ entries: identity().relayList, createdAt: 1 }));
      return;
    }
  } finally {
    request.close();
  }
  if (identity().relayListAnsweredBy.length === 0) throw new ListNotSaved("No relay answered. Try again in a moment.", true);
  throw new ListNotSaved(noAnswerFrom(silentLookupRelays(), " about your relay list"), true);
}

interface ListRelays {
  /** The write relays the person has listed. */
  own: string[];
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
  const isOwnRelayMissing = list.needsOwnRelay && listed.length > 0 && own.length === 0;
  if (home.length === 0 || (isOwnRelayMissing && !list.evenWithOwnRelaysOff)) {
    throw new ListNotSaved(`All of your ${home.length > 0 ? "own " : ""}relays are turned off in Settings → Relays.`);
  }
  const extra = turnedOn(serving(list.extraRelays ?? [])).filter((url) => !home.includes(url));
  const others = turnedOn(serving(relayManager.getWriteRelays().map((c) => c.url)));
  return { own, home, extra, others: others.filter((url) => !home.includes(url) && !extra.includes(url)) };
}

// ── Reading and writing ───────────────────────────────────────────────

/** One look at a list, open until it is closed. */
class ListReading {
  private relays!: ListRelays;
  private request: ListRequest | null = null;
  /** Relays that kept silent in an earlier wait: not waited for again. */
  private readonly silent = new Set<string>();
  /** Relays that have a copy. */
  private readonly holders = new Set<string>();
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
      await ownRelaysKnown(pubkey);
      await whileSignedIn(pubkey, keptOwnList(pubkey, kind));
      if (!this.request || this.hasMoved()) this.ask();
      else this.request.renew();
      const request = this.request!;
      const waited = [...this.relays.home, ...this.relays.extra];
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
    this.silent.clear();
    this.relays = relaysOf(this.list);
    const { home, extra, others } = this.relays;
    this.request = new ListRequest(
      [...home, ...extra],
      this.list,
      async (event, url) => {
        if (event.kind === kind && (await takeOwnList(event, pubkey))) this.holders.add(url);
      },
      undefined,
      others,
    );
  }

  report(): Reading {
    const request = this.request!;
    return {
      missing: this.relays.home
        .filter((url) => !request.hasAnswered(url))
        .map((url) => ({ url, unreachable: request.isUnreachable(url) })),
      extraAnswered: this.relays.extra.some((url) => request.hasAnswered(url)),
    };
  }

  /** Why the answers so far do not tell what is on the list. */
  private problem(): string | null {
    const { pubkey, kind, needsOwnRelay, alsoOn = [] } = this.list;
    const { own, home } = this.relays;
    const { missing, extraAnswered } = this.report();
    if (missing.length === home.length) return "No relay answered. Try again in a moment.";
    if (needsOwnRelay && own.length > 0 && !own.some((url) => this.request!.hasAnswered(url))) {
      return "None of your own relays answered. Try again in a moment, or check Settings → Relays.";
    }
    const elsewhere = extraAnswered || alsoOn.some((url) => this.request!.hasAnswered(norm(url)));
    const isNone =
      // `ownRelaysKnown` has made sure of that one.
      kind === EVENT_KINDS.RELAY_LIST ||
      missing.length === 0 ||
      (elsewhere && missing.every((relay) => relay.unreachable));
    return newestOwnList(pubkey, kind) || isNone ? null : noAnswerFrom(missing.map((relay) => relay.url));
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
        // Newer than the copy it replaces, or relays keep that one.
        created_at: Math.max(Math.floor(Date.now() / 1000), (base?.created_at ?? 0) + 1),
      }).catch(() => {
        throw new ListNotSaved("Your signer did not sign the change.");
      }),
    );
    // An extension signs with whichever account it has selected.
    if (signed.kind !== kind || signed.pubkey !== pubkey || !verifyEventSync(signed)) {
      throw new ListNotSaved("Your signer answered for another account.");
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
      const targets = [...home, ...others.filter((url) => this.holders.has(url))].filter(live);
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
      // Also when there is no list: an empty one says nothing new.
      if (!next || isSame(next, base)) return base;
      if (base && isAhead(base)) {
        throw new ListNotSaved("The newest copy is dated in the future. Check this computer's clock.");
      }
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
