/**
 * From an event a relay sent to a row in the database. The order is by price:
 * reading the fields, then whether its author counts at all, then what it says,
 * and only then the signature, which costs a thousand times as much. About one
 * event in thirty gets that far.
 *
 * Nothing here is unbounded: the ids it remembers, the events that wait and
 * what one person can have stored each have a limit. When a relay sends faster
 * than its events can be stored, new ones are dropped and `dropsOf` counts them;
 * the collector then reads that stretch of time again. No relay can fill the
 * whole queue, so what one of them does is not the others' loss.
 */
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { failureReason } from "../../lib/failureReason.js";
import { verifyEvent } from "../../lib/nostr/eventVerifier.js";
import {
  asksToVanish, deletedIds, DELETION, isReply, NOTE, readAct, VANISH, type Act,
} from "../../lib/nostrFeed/acts.js";
import { expiration, isRestricted, isStorable, readEvent, type FeedEvent } from "../../lib/nostrFeed/event.js";
import { isSensitive, junkReason, storyKey, textKey } from "../../lib/nostrFeed/junk.js";
import { COLLECT, FEED } from "../../lib/nostrFeed/params.js";
import { batchSize, emptyBatch, isBadData, saveBatch, type Batch, type PostRow } from "../../services/nostrFeed/store.js";

/** Where an event came from, as far as this cares. */
export interface Source {
  strike(): void;
}

export interface IntakeDeps {
  /** Does this account count? */
  isKnown: (pubkey: string) => boolean;
  save?: (batch: Batch) => Promise<void>;
  now?: () => number;
  /** First wait after the database failed; doubles up to a minute. */
  retryMs?: number;
}

/** How an event came in, when it was not live. */
export interface Found {
  /** It was read back after a break that began then (unix seconds). */
  late?: number;
  /** Ids somebody trusted did something with: such a note may be by anybody. */
  wanted?: ReadonlySet<string>;
}

interface Work {
  /** What is remembered as seen once the signature holds. */
  id: string;
  signed: FeedEvent;
  source: Source;
  /** The signature is the relay's to check before it passes an event on. Not
   *  so for the one inside a zap receipt. */
  vouched: boolean;
  chars: number;
  /** Put it into the batch, once the signature holds. */
  add: ((batch: Batch) => void)[];
}

/** What one relay has going on here. */
interface Account {
  queued: number;
  chars: number;
  drops: number;
  falseZaps: number;
  since: number;
}

const sizeOf = (e: FeedEvent) => e.content.length + e.tags.reduce((n, t) => n + t.reduce((m, v) => m + v.length + 8, 16), 0);

/** A set that forgets its oldest entries. */
export class RecentSet {
  private readonly ids = new Set<string>();
  constructor(private readonly max: number) {}
  has(id: string): boolean {
    return this.ids.has(id);
  }
  add(id: string): void {
    this.ids.delete(id);
    this.ids.add(id);
    if (this.ids.size > this.max) this.ids.delete(this.ids.values().next().value!);
  }
  get size(): number {
    return this.ids.size;
  }
}

/** How much each person had stored today. */
class DailyCount {
  private day = 0;
  private counts = new Map<string, number>();
  take(pubkey: string, max: number, now: number, amount = 1): boolean {
    if (this.isFull(pubkey, max, now)) return false;
    this.counts.set(pubkey, (this.counts.get(pubkey) ?? 0) + amount);
    return true;
  }
  isFull(pubkey: string, max: number, now: number): boolean {
    const day = Math.floor(now / 86_400);
    if (day !== this.day) {
      this.day = day;
      this.counts = new Map();
    }
    return (this.counts.get(pubkey) ?? 0) >= max;
  }
}

export class Intake {
  /** What happened to events so far, by outcome. */
  readonly counts: Record<string, number> = {};
  private readonly seen = new RecentSet(COLLECT.seenIds);
  /** How often an id came with a false signature. */
  private readonly struck = new Map<string, number>();
  private readonly accounts = new WeakMap<Source, Account>();
  /** Trusted or not, we hold a note of theirs. */
  private readonly authors = new RecentSet(COLLECT.seenIds);
  private readonly deletions = new DailyCount();
  private readonly halt = new AbortController();
  private queuedChars = 0;
  private readonly notes = new DailyCount();
  private readonly chars = new DailyCount();
  private readonly acts = new DailyCount();
  private queue: Work[] = [];
  private batch: Batch = emptyBatch();
  private working: Promise<void> | null = null;
  /** Events put in the queue, taken out of it, and dealt with so far. */
  private offered = 0;
  private taken = 0;
  private done = 0;
  private waiters: { upTo: number; resolve: () => void }[] = [];
  private stopped = false;
  private lastSavedAt = 0;
  private storeDown = false;
  /** The database has no more room for us (STORE). Nothing new is taken then,
   *  and deletions still are. */
  full = false;

  constructor(private readonly deps: IntakeDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Math.floor(Date.now() / 1000);
  }

  private count(outcome: string): void {
    this.counts[outcome] = (this.counts[outcome] ?? 0) + 1;
  }

  holdsNotesOf(pubkeys: Iterable<string>): void {
    for (const pubkey of pubkeys) this.authors.add(pubkey);
  }

  /** How many of this relay's events were dropped for lack of room, ever. */
  dropsOf(source: Source): number {
    return this.accounts.get(source)?.drops ?? 0;
  }

  private accountOf(source: Source): Account {
    let account = this.accounts.get(source);
    if (!account) this.accounts.set(source, (account = { queued: 0, chars: 0, drops: 0, falseZaps: 0, since: 0 }));
    return account;
  }

  get waiting(): number {
    return this.queue.length + batchSize(this.batch);
  }

  /** The database refuses work right now. */
  get blocked(): boolean {
    return this.storeDown;
  }

  /** Unix ms of the last batch that was stored; 0 = none yet. */
  get savedAt(): number {
    return this.lastSavedAt;
  }

  /**
   * Take one event. Returns false when it is turned down for what it is, so
   * that a lookup need not ask for it again.
   */
  offer(raw: unknown, source: Source, found: Found = {}): boolean {
    if (this.stopped) return true;
    const e = readEvent(raw);
    if (!e) {
      this.count("broken");
      source.strike();
      return true;
    }
    if (!isStorable(e)) return this.no("cannot be stored");
    const now = this.now();
    if (e.created_at > now + FEED.futureSec) return this.no("in the future");
    if (e.created_at < now - FEED.keepSec) return this.no("too old");
    if (this.seen.has(e.id)) {
      this.count("seen");
      return true;
    }
    if (e.kind === DELETION || e.kind === VANISH) return this.takeBack(e, source);

    const act = readAct(e);
    if (act?.inner) {
      this.takeZap(e, act, act.inner, source, now);
      return false;
    }
    // A note that quotes another is both. It is one piece of work all the same:
    // with half of it dropped, its id would be known and the rest never read.
    const add: Work["add"] = [];
    if (act) this.addAct(add, act, e, now);
    const isPost = e.kind === NOTE && !isReply(e);
    const fine = isPost && this.addPost(add, e, now, found);
    if (add.length > 0) this.push(e, source, add, true);
    return fine;
  }

  private no(why: string): boolean {
    this.count(why);
    return false;
  }

  private push(signed: FeedEvent, source: Source, add: Work["add"], vouched: boolean): void {
    const chars = sizeOf(signed);
    const account = this.accountOf(source);
    const { queue, queueChars, queueShare } = COLLECT;
    if (
      this.queue.length >= queue || this.queuedChars + chars > queueChars ||
      account.queued >= queue * queueShare || account.chars + chars > queueChars * queueShare
    ) {
      account.drops += 1;
      this.count("dropped");
      return;
    }
    account.queued += 1;
    account.chars += chars;
    this.queuedChars += chars;
    this.offered += 1;
    this.queue.push({ id: signed.id, signed, source, vouched, chars, add });
    this.work();
  }

  private takeBack(e: FeedEvent, source: Source): boolean {
    if (!this.deps.isKnown(e.pubkey) && !this.authors.has(e.pubkey)) return this.no("stranger");
    if (e.kind === VANISH && !asksToVanish(e)) return this.no("nothing to do");
    const ids = e.kind === DELETION ? deletedIds(e) : [];
    if (e.kind === DELETION && ids.length === 0) return this.no("nothing to do");
    this.push(e, source, [(batch) => {
      if (e.kind === VANISH) batch.vanished.push({ pubkey: e.pubkey, until: e.created_at });
      for (const event_id of ids) {
        // Whoever deletes more than we remember still gets it deleted.
        const forget = this.full || !this.deletions.take(e.pubkey, COLLECT.deletionsPerPerson, this.now());
        batch.deleted.push(forget ? { event_id, pubkey: e.pubkey, forget } : { event_id, pubkey: e.pubkey });
      }
    }], true);
    return true;
  }

  private addAct(add: Work["add"], act: Act, signed: FeedEvent, now: number): void {
    if (!this.deps.isKnown(act.pubkey)) return this.count("stranger");
    if (this.full) return this.count("no room");
    if (this.acts.isFull(act.pubkey, COLLECT.actsPerPerson, now)) return this.count("too many by one");
    add.push((batch) => {
      if (!this.acts.take(act.pubkey, COLLECT.actsPerPerson, now)) return this.count("too many by one");
      for (const post_id of act.posts) {
        batch.acts.push({ post_id, pubkey: act.pubkey, act: act.act, event_id: signed.id, created_at: signed.created_at });
      }
    });
  }

  private takeZap(receipt: FeedEvent, act: Act, request: FeedEvent, source: Source, now: number): void {
    // A receipt can be made again around one request, by anybody.
    if (this.seen.has(request.id) || Math.abs(receipt.created_at - request.created_at) > 86_400) return this.count("seen");
    if (this.liesAboutZaps(source)) return this.count("unread receipt");
    const add: Work["add"] = [];
    this.addAct(add, act, request, now);
    if (add.length > 0) this.push(request, source, add, false);
  }

  /** So many false requests inside its receipts that reading more of them costs
   *  more than they are worth. No strike: they can be somebody else's work. */
  private liesAboutZaps(source: Source): boolean {
    const account = this.accountOf(source);
    if (Date.now() - account.since > COLLECT.falseZapsMs) {
      account.since = Date.now();
      account.falseZaps = 0;
    }
    return account.falseZaps >= COLLECT.falseZaps;
  }

  private addPost(add: Work["add"], e: FeedEvent, now: number, { late, wanted }: Found): boolean {
    if (isRestricted(e.tags)) return this.no("for some only");
    const known = this.deps.isKnown(e.pubkey);
    if (!known && !wanted?.has(e.id)) return this.no("stranger");
    const expires = expiration(e.tags);
    if (expires !== null && expires <= now) return this.no("expired");
    const junk = junkReason(e);
    if (junk) return this.no(junk);
    if (this.full) {
      // Nothing is wrong with the note.
      this.count("no room");
      return true;
    }
    // From here on, so that a deletion right behind it is not a stranger's. Of
    // those who count, too: tomorrow they may not.
    this.authors.add(e.pubkey);
    add.push((batch) => {
      // Counted here and not on arrival: every relay sends its own copy.
      if (this.chars.isFull(e.pubkey, COLLECT.charsPerAuthor, now) || !this.notes.take(e.pubkey, COLLECT.notesPerAuthor, now)) {
        return this.count("too many by one");
      }
      this.chars.take(e.pubkey, COLLECT.charsPerAuthor, now, sizeOf(e));
      batch.posts.push({ ...postRow(e, expires), ...(late === undefined ? {} : { late }) });
    });
    return true;
  }

  private work(): void {
    if (this.working) return;
    this.working = Promise.resolve()
      .then(() => this.run())
      .catch((err) => console.error("[nostr-feed] intake failed:", failureReason(err)))
      .finally(() => {
        this.working = null;
        this.settle();
        if (this.queue.length > 0 && !this.stopped) this.work();
      });
  }

  /** What was taken out of the queue is stored, or was no good. */
  private settle(): void {
    this.done = this.taken;
    this.waiters = this.waiters.filter(({ upTo, resolve }) => {
      if (upTo > this.done && !this.stopped) return true;
      resolve();
      return false;
    });
  }

  /** Resolves when what was offered until now is stored, or on stop. What comes
   *  in later is not waited for: on a busy day that would never end. */
  idle(): Promise<void> {
    if (this.done >= this.offered || this.stopped) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ upTo: this.offered, resolve }));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.queue = [];
    this.queuedChars = 0;
    this.halt.abort();
    while (this.working) await this.working;
    this.settle();
  }

  private async run(): Promise<void> {
    let checked = 0;
    for (;;) {
      const started = Date.now();
      while (batchSize(this.batch) < COLLECT.batch && Date.now() - started < COLLECT.flushMs) {
        const work = this.queue.shift();
        if (work) {
          this.taken += 1;
          this.queuedChars -= work.chars;
          const account = this.accountOf(work.source);
          account.queued -= 1;
          account.chars -= work.chars;
          if (this.check(work)) for (const add of work.add) add(this.batch);
          if (++checked % COLLECT.checksPerTurn === 0) await setImmediate();
          continue;
        }
        if (this.stopped || batchSize(this.batch) === 0) break;
        // What arrives in the same moment goes into the same transaction.
        await sleep(50);
        if (this.queue.length === 0) break;
      }
      if (batchSize(this.batch) > 0) {
        const full = this.batch;
        this.batch = emptyBatch();
        await this.store(full);
      }
      this.settle();
      if (this.queue.length === 0) return;
    }
  }

  private check(work: Work): boolean {
    if (this.seen.has(work.id)) {
      this.count("seen");
      return false;
    }
    if (!work.vouched && this.liesAboutZaps(work.source)) {
      this.count("unread receipt");
      return false;
    }
    if (!verifyEvent(work.signed)) {
      this.count("false signature");
      if (!work.vouched) this.accountOf(work.source).falseZaps += 1;
      else if (this.isStrike(work.id)) work.source.strike();
      return false;
    }
    // Only now: an event with somebody's id and other content must not keep the
    // real one out.
    this.seen.add(work.id);
    this.count("taken");
    return true;
  }

  /** An honest relay can hold an event that only we cannot verify, and sends it
   *  again when it is asked for the same time again. That is one strike. One
   *  that is sent over and over is an attack. */
  private isStrike(id: string): boolean {
    const times = (this.struck.get(id) ?? 0) + 1;
    if (this.struck.size > 1_000) this.struck.clear();
    this.struck.set(id, times);
    return times === 1 || times > 5;
  }

  /** Until it is stored: what was read and is not stored would be lost. Data
   *  the database refuses is narrowed down to the row that is at fault. */
  private async store(batch: Batch): Promise<void> {
    const save = this.deps.save ?? saveBatch;
    let wait = this.deps.retryMs ?? 1_000;
    for (;;) {
      try {
        await save(batch);
        this.lastSavedAt = Date.now();
        this.storeDown = false;
        return;
      } catch (err) {
        if (isBadData(err)) {
          if (batchSize(batch) === 1) {
            this.count("refused by the database");
            console.warn("[nostr-feed] one row was refused:", failureReason(err));
            return;
          }
          for (const half of halves(batch)) await this.store(half);
          return;
        }
        if (!this.storeDown) console.error("[nostr-feed] cannot store, trying again:", failureReason(err));
        this.storeDown = true;
        // What is lost here is read again: the cursor has not moved.
        if (this.stopped) return;
        await sleep(wait, undefined, { signal: this.halt.signal }).catch(() => {});
        wait = Math.min(60_000, wait * 2);
      }
    }
  }
}

function halves(batch: Batch): Batch[] {
  const parts: [Batch, Batch] = [emptyBatch(), emptyBatch()];
  let i = 0;
  const half = batchSize(batch) / 2;
  const split = <K extends keyof Batch>(key: K) => {
    for (const row of batch[key]) (parts[i++ < half ? 0 : 1][key] as unknown[]).push(row);
  };
  // Deletions first, as they are applied.
  for (const key of ["deleted", "vanished", "posts", "acts"] as const) split(key);
  return parts;
}

function postRow(e: FeedEvent, expires: number | null): PostRow {
  return {
    id: e.id,
    pubkey: e.pubkey,
    created_at: e.created_at,
    content: e.content,
    tags: e.tags,
    sig: e.sig,
    text_key: textKey(e),
    link_key: storyKey(e),
    sensitive: isSensitive(e.tags),
    expires_at: expires,
  };
}
