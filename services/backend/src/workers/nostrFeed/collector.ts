/**
 * Keeps reading the relays. What is new comes in over live requests; what was
 * missed (a restart, a broken connection, a full queue) is read page by page
 * from each relay's cursor. Notes that trusted people liked and that we have
 * not seen are looked up by id, so the noisiest relays are asked only for what
 * people did, never for everything that is written there.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { failureReason } from "../../lib/failureReason.js";
import { verifyEvent } from "../../lib/nostr/eventVerifier.js";
import { ACT_KINDS, DELETION, NOTE, REPORT, VANISH } from "../../lib/nostrFeed/acts.js";
import { isHexId, readEvent, type FeedEvent } from "../../lib/nostrFeed/event.js";
import { COLLECT, FEED } from "../../lib/nostrFeed/params.js";
import { newestCursor, readCursor, recordLookups, saveCursor, wantedPosts } from "../../services/nostrFeed/store.js";
import { Intake } from "./intake.js";
import { RelayFeed, type Filter, type RelayFeedOptions, type RelayState } from "./relayFeed.js";

export interface RelayRole {
  url: string;
  /** Read every note there, or only what people did with notes? */
  notes: boolean;
  own?: boolean;
}

export interface CollectorOptions {
  relays: readonly RelayRole[];
  isKnown: (pubkey: string) => boolean;
  /** Tests. */
  relay?: Partial<Pick<RelayFeedOptions, "dialGuard" | "timing">>;
  now?: () => number;
  intake?: Intake;
  pageMs?: number;
}

/** Our own relay shows a report to its author only, and refuses a whole request
 *  that asks for them. */
const kindsOf = (role: RelayRole) => [
  ...(role.notes ? [NOTE] : []), ...ACT_KINDS.filter((kind) => !role.own || kind !== REPORT), DELETION, VANISH,
];
const IDS_PER_REQUEST = 50;
/** Notes whose replies are asked for together. */
const NOTES_PER_REQUEST = 20;
/** How often a cursor is moved and a gap is looked for. */
const TEND_MS = 30_000;

interface Reader {
  role: RelayRole;
  feed: RelayFeed;
  /** Everything up to the cursor is stored, and the live request covers the
   *  rest. False while a gap is being read, or still has to be. */
  caughtUp: boolean;
  reading: Promise<void> | null;
  /** Counts connections: a gap that was read over an older one does not say
   *  anything about what was missed since. */
  session: number;
  /** How many of its events had been dropped when the last reading back began.
   *  More since then, and something is missing again. */
  drops: number;
  retryAt: number;
}

export class Collector {
  readonly intake: Intake;
  private readonly readers: Reader[];
  private tendTimer: NodeJS.Timeout | null = null;
  private lookupTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private tending: Promise<void> | null = null;
  private lookingUp: Promise<void> | null = null;

  constructor(private readonly opts: CollectorOptions) {
    this.intake = opts.intake ?? new Intake({ isKnown: opts.isKnown, now: opts.now });
    this.readers = opts.relays.map((role) => {
      const reader: Reader = {
        role, caughtUp: false, reading: null, session: 0, drops: 0, retryAt: 0,
        feed: new RelayFeed({
          url: role.url,
          own: role.own,
          live: () => [{ kinds: kindsOf(role), since: this.now() - 60 }],
          onEvent: (event, feed) => void this.intake.offer(event, feed),
          onConnected: () => {
            reader.session += 1;
            reader.caughtUp = false;
            reader.retryAt = 0;
            this.catchUp(reader);
          },
          ...opts.relay,
        }),
      };
      return reader;
    });
  }

  private now(): number {
    return this.opts.now?.() ?? Math.floor(Date.now() / 1000);
  }

  start(): void {
    this.stopped = false;
    for (const reader of this.readers) reader.feed.start();
    this.tendTimer = setInterval(() => void this.tend(), TEND_MS);
    this.lookupTimer = setInterval(() => void this.lookUp(), COLLECT.lookups.everyMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.tendTimer) clearInterval(this.tendTimer);
    if (this.lookupTimer) clearInterval(this.lookupTimer);
    for (const reader of this.readers) reader.feed.stop();
    await Promise.all(this.readers.map((r) => r.reading));
    await this.intake.stop();
    await this.tending;
    await this.lookingUp;
  }

  states(): (RelayState & { caughtUp: boolean })[] {
    return this.readers.map((r) => ({ ...r.feed.state(), caughtUp: r.caughtUp }));
  }

  /** The relays that say how the collecting goes. Ours is always there and has
   *  little of this, so it would hide that all others are gone. */
  private get telling(): Reader[] {
    const others = this.readers.filter((r) => !r.role.own);
    return others.length > 0 ? others : this.readers;
  }

  /** Has a relay with every note been read up to now? Before that, a pass
   *  would order half a day. */
  get ready(): boolean {
    const all = this.telling;
    const withNotes = all.filter((r) => r.role.notes);
    return (withNotes.length > 0 ? withNotes : all).some((r) => r.caughtUp);
  }

  /** Unix ms of the last event; 0 = none yet. */
  get heardAt(): number {
    return Math.max(0, ...this.telling.map((r) => r.feed.state().lastEventAt));
  }

  /** Nothing that was dropped is missing: not since the reading back began. */
  private whole(reader: Reader): boolean {
    return this.intake.dropsOf(reader.feed) === reader.drops;
  }

  private catchUp(reader: Reader): void {
    if (reader.reading || this.stopped) return;
    const session = reader.session;
    reader.drops = this.intake.dropsOf(reader.feed);
    reader.reading = this.readGap(reader)
      .then((complete) => {
        const whole = complete && this.whole(reader);
        reader.caughtUp = whole && reader.session === session;
        if (!whole) reader.retryAt = Date.now() + 60_000;
      })
      .catch((err) => {
        reader.retryAt = Date.now() + 60_000;
        console.warn(`[nostr-feed] reading back at ${reader.role.url} failed:`, failureReason(err));
      })
      .finally(() => {
        reader.reading = null;
      });
  }

  /** Newest first, page by page, until the cursor. True when nothing is
   *  missing in between. */
  private async readGap(reader: Reader): Promise<boolean> {
    const now = this.now();
    const cursor = await readCursor(reader.role.url);
    const since = Math.max(now - COLLECT.backfillSec, (cursor ?? 0) - COLLECT.overlapSec);
    // When the break began for what we know of notes: after the newest cursor of
    // any relay with all of them, and what was stored since that was written.
    const known = await newestCursor(this.readers.filter((r) => r.role.notes).map((r) => r.role.url));
    const late = Math.min(now, Math.max(since, (known ?? 0) + (2 * TEND_MS) / 1000));
    let until = now;
    for (let page = 0; page < COLLECT.maxPages; page++) {
      if (this.stopped || !reader.feed.connected) return false;
      const started = Date.now();
      let oldest = Infinity;
      const filter: Filter = { kinds: kindsOf(reader.role), since, until, limit: COLLECT.pageSize };
      const { complete, count } = await reader.feed.query([filter], (raw) => {
        const at = (raw as Partial<FeedEvent> | null)?.created_at;
        // A date it was not asked for must not move the page.
        if (typeof at === "number" && at >= since && at <= until && at < oldest) oldest = at;
        this.intake.offer(raw, reader.feed, { late });
      }, 30_000);
      if (!complete) return false;
      // The queue holds many pages; waiting here is what keeps it from filling.
      await this.intake.idle();
      if (count === 0 || oldest === Infinity) return true;
      // The same second again, for what the page cut off, unless the page was
      // nothing but that second. A short page does not mean the end: how many
      // events a page has is up to the relay.
      until = oldest < until ? oldest : until - 1;
      if (until < since) return true;
      if (count > 50) await sleep(Math.max(0, started + (this.opts.pageMs ?? COLLECT.pageMs) - Date.now()));
    }
    console.warn(`[nostr-feed] ${reader.role.url}: more was missed than is read back at once`);
    return true;
  }

  /** Move the cursors, and read again what had to be dropped. */
  private async tend(): Promise<void> {
    if (this.tending || this.stopped) return;
    this.tending = (async () => {
      for (const reader of this.readers) {
        if (!reader.feed.connected) continue;
        if (!this.whole(reader)) reader.caughtUp = false;
        if (!reader.caughtUp) {
          if (Date.now() >= reader.retryAt && !this.intake.blocked) this.catchUp(reader);
          continue;
        }
        // Read before the check: what is offered from here on is newer.
        // And not later than its last live event. A live request can end without
        // a word, and is only doubted after `quietMs`, which is longer than what
        // is read again. Ours is quiet most of the time and does not do that.
        const upTo = reader.role.own ? this.now() : Math.min(this.now(), Math.floor(reader.feed.liveAt / 1000));
        const session = reader.session;
        if (this.intake.blocked) continue;
        await this.intake.idle();
        // After a stop the last events may not have been stored.
        if (this.stopped || this.intake.blocked) return;
        if (this.whole(reader) && reader.session === session && reader.caughtUp) await saveCursor(reader.role.url, upTo);
      }
    })()
      .catch((err) => console.warn("[nostr-feed] tending failed:", failureReason(err)))
      .finally(() => {
        this.tending = null;
      });
    await this.tending;
  }

  /** Fetch the notes trusted people did something with and we do not have. */
  async lookUp(): Promise<void> {
    if (this.lookingUp || this.stopped) return;
    this.lookingUp = (async () => {
      const ids = (await wantedPosts(FEED.newcomer.minPeople, COLLECT.lookups.perPass)).filter(isHexId);
      if (ids.length === 0) return;
      const turnedDown = new Set<string>();
      const answered = new Set<string>();
      // Ours has few of these notes, so that it has not got one says nothing.
      const telling = new Set(this.telling);
      await Promise.all(this.readers.map(async (reader) => {
        const { feed } = reader;
        for (let i = 0; i < ids.length; i += IDS_PER_REQUEST) {
          const chunk = ids.slice(i, i + IDS_PER_REQUEST);
          const wanted = new Set(chunk);
          const deletions: unknown[] = [];
          let checks = 0;
          const { complete } = await feed.query(
            // With their deletions, which we had no reason to keep.
            [{ ids: chunk }, { kinds: [DELETION], "#e": chunk, limit: 100 }],
            (raw) => {
              const { id, kind } = (raw ?? {}) as Partial<FeedEvent>;
              if (kind === DELETION) {
                if (deletions.length < COLLECT.pageSize) deletions.push(raw);
                return;
              }
              const fine = this.intake.offer(raw, feed, { wanted });
              // Only if it is that note: anybody can send junk with its id.
              if (fine || typeof id !== "string" || !wanted.has(id) || turnedDown.has(id) || checks++ > chunk.length) return;
              const e = readEvent(raw);
              if (e && verifyEvent(e)) turnedDown.add(id);
            },
          );
          // After the notes, or they would be by nobody we know of.
          for (const raw of deletions) this.intake.offer(raw, feed);
          if (complete && telling.has(reader)) for (const id of chunk) answered.add(id);
        }
      }));
      await this.intake.idle();
      // Nobody answered: that says nothing about the notes.
      await recordLookups([...answered], turnedDown);
    })()
      .catch((err) => console.warn("[nostr-feed] looking up notes failed:", failureReason(err)))
      .finally(() => {
        this.lookingUp = null;
      });
    await this.lookingUp;
  }

  /**
   * Ask every relay what people did with these notes: answers on relays where
   * we do not read every note, and deletions by authors we had not heard of.
   */
  async topUp(ids: readonly string[]): Promise<void> {
    await Promise.all(this.readers.map(async ({ feed, role }) => {
      const kinds = kindsOf({ ...role, notes: true });
      for (let i = 0; i < ids.length && !this.stopped; i += NOTES_PER_REQUEST) {
        const chunk = ids.slice(i, i + NOTES_PER_REQUEST);
        await feed.query(
          [{ kinds, "#e": chunk, since: this.now() - FEED.keepSec, limit: COLLECT.pageSize }],
          (raw) => void this.intake.offer(raw, feed),
        );
        await this.intake.idle();
      }
    }));
  }
}
