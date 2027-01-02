/**
 * The ranked nostr feed, all of it but the route: who counts (daily), what they
 * do (always), the lists (every quarter of an hour), and cleaning up.
 *
 * It runs in a process of its own (src/feedWorker.ts), so whatever strangers'
 * relays send can slow or end this process and not the API. Each job catches
 * its own errors and is tried again at its next turn. What no retry helps
 * against is that nothing gets finished any more: after `SCHEDULE.giveUpSec`
 * of that, `onFatal` ends the process and the supervisor starts a clean one.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { db } from "../../db/connection.js";
import { failureReason } from "../../lib/failureReason.js";
import { SCHEDULE } from "../../lib/nostrFeed/params.js";
import { buildLists, recordFailedBuild, type BuildResult } from "../../services/nostrFeed/build.js";
import type { Labeler } from "../../services/nostrFeed/labels.js";
import { loadPeople, peopleAge, refreshPeople, type Ask } from "../../services/nostrFeed/people.js";
import { isFull, prune, unknownAuthors } from "../../services/nostrFeed/store.js";
import { Collector, type CollectorOptions, type RelayRole } from "./collector.js";
import { RelayFeed } from "./relayFeed.js";

export interface FeedWorkerOptions {
  relays: readonly RelayRole[];
  graphRelays: readonly string[];
  seeds: readonly string[];
  labeler?: Labeler | null;
  /** Called after each report, for the container's health check. */
  onAlive?: () => void;
  onFatal: (why: string) => void;
  /** Tests. */
  relay?: CollectorOptions["relay"];
  schedule?: Partial<Record<keyof typeof SCHEDULE | "firstBuildSec", number>>;
}

/** Notes whose answers and deletions are asked for after each pass. */
const TOP_UP = 200;

export class FeedWorker {
  private readonly schedule: Record<keyof typeof SCHEDULE | "firstBuildSec", number>;
  private people = new Map<string, number>();
  private collector: Collector | null = null;
  private stopped = false;
  private readonly halt = new AbortController();
  private jobs: Promise<void>[] = [];
  private startedAt = Date.now();
  /** Reading the follow lists comes first, and takes minutes the first time. */
  private collectingAt = 0;
  /** New people are in the database, and not yet in use here. */
  private peopleWait = false;
  /** Not before then, after a result nobody believed. */
  private peopleNotBefore = 0;
  private lastBuildAt = 0;
  private last: Omit<BuildResult, "shown"> | null = null;
  private problem: string | null = null;

  constructor(private readonly opts: FeedWorkerOptions) {
    this.schedule = { ...SCHEDULE, firstBuildSec: 60, ...opts.schedule };
  }

  start(): void {
    this.startedAt = Date.now();
    this.jobs = [this.run()];
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.halt.abort();
    this.opts.labeler?.stop();
    await this.collector?.stop();
    await Promise.all(this.jobs);
  }

  private async run(): Promise<void> {
    this.jobs.push(this.every("report", this.schedule.reportSec, 0, () => this.report()));
    // Nobody counts before somebody is known to, so nothing is read until then.
    while (!this.stopped && this.people.size === 0) {
      await this.attempt("people", () => this.updatePeople());
      if (this.people.size === 0) await this.pause(this.schedule.peopleRetrySec);
    }
    if (this.stopped) return;
    this.collector = new Collector({
      relays: this.opts.relays, isKnown: (pubkey) => this.people.has(pubkey), relay: this.opts.relay,
    });
    await this.attempt("authors", async () => this.collector!.intake.holdsNotesOf(await unknownAuthors()));
    await this.attempt("room", () => this.measure());
    if (this.stopped) return;
    this.collectingAt = Date.now();
    this.collector.start();
    this.jobs.push(
      this.every("lists", this.schedule.buildSec, this.schedule.firstBuildSec, () => this.build()),
      this.every("people", this.schedule.peopleRetrySec, this.schedule.peopleRetrySec, () => this.updatePeople()),
      // Soon, too: one that starts again every half hour would never clean.
      this.every("cleaning", this.schedule.pruneSec, Math.min(120, this.schedule.pruneSec), async () => void (await prune(Math.floor(Date.now() / 1000)))),
      this.every("room", this.schedule.roomSec, this.schedule.roomSec, () => this.measure()),
    );
  }

  private pause(seconds: number): Promise<void> {
    return sleep(seconds * 1000, undefined, { signal: this.halt.signal }).catch(() => {});
  }

  /** One job, never twice at once, until the worker stops. */
  private async every(name: string, seconds: number, first: number, job: () => Promise<void>): Promise<void> {
    await this.pause(first);
    while (!this.stopped) {
      await this.attempt(name, job);
      await this.pause(seconds);
    }
  }

  private async attempt(name: string, job: () => Promise<void>): Promise<void> {
    try {
      await job();
    } catch (err) {
      if (this.stopped) return;
      this.problem = `${name}: ${failureReason(err)}`;
      console.error(`[nostr-feed] ${name} failed:`, failureReason(err));
    }
  }

  /** Is there still room for what comes in? */
  private async measure(): Promise<void> {
    const { intake } = this.collector!;
    const full = await isFull(intake.full);
    if (full !== intake.full) console.warn(`[nostr-feed] ${full ? "no more room: nothing new is stored" : "there is room again"}`);
    intake.full = full;
  }

  /** Use the people in the database from now on. */
  private async takePeople(): Promise<void> {
    // First those who do not count any more and whose notes we hold: nobody
    // else would tell that their deletions still matter.
    this.collector?.intake.holdsNotesOf(await unknownAuthors());
    this.people = await loadPeople();
    this.peopleWait = false;
  }

  /** Work out who counts, when that is a day old. */
  private async updatePeople(): Promise<void> {
    if (this.people.size === 0 || this.peopleWait) await this.takePeople();
    const age = await peopleAge(this.opts.seeds);
    if (age !== null && age < this.schedule.peopleSec) return;
    if (this.people.size > 0 && Date.now() < this.peopleNotBefore) return;
    // A signal that was given before somebody listens is not heard.
    if (this.stopped) return;
    const feeds = this.opts.graphRelays.map((url) => connectOnce(url, this.opts.relay));
    // It takes minutes, and a shutdown has seconds.
    const halt = this.halt.signal;
    const leave = () => feeds.forEach((feed) => feed.stop());
    halt.addEventListener("abort", leave);
    try {
      const asks = (await Promise.all(feeds.map((f) => f.ready))).filter((a): a is Ask => a !== null);
      if (this.stopped) return;
      if (asks.length === 0) throw new Error("no relay for follow lists could be reached");
      const result = await refreshPeople(this.opts.seeds, asks, undefined, halt);
      if (!result.used) {
        // The people we have stay, and the relays get a rest.
        this.peopleNotBefore = Date.now() + this.schedule.peopleDoubtSec * 1000;
        throw new Error(`only ${result.people} people from ${result.lists} lists, so the old ones stay`);
      }
      this.peopleWait = true;
      await this.takePeople();
      console.log(`[nostr-feed] ${result.people} people count, from ${result.lists} follow lists`);
    } finally {
      halt.removeEventListener("abort", leave);
      leave();
    }
  }

  private async build(): Promise<void> {
    const collector = this.collector!;
    // After a start the gap is read first. If that does not end, go on with
    // what there is.
    while (!this.stopped && !collector.ready && Date.now() - this.collectingAt < this.schedule.deafSec * 1000) {
      await this.pause(Math.min(5, this.schedule.buildSec));
    }
    if (this.stopped) return;
    if (Date.now() - Math.max(collector.heardAt, this.collectingAt) > this.schedule.deafSec * 1000) {
      // Lists made from nothing new would look fresh and be old.
      throw new Error("no relay has sent anything for a while, so the lists stay as they are");
    }
    if (collector.intake.full) throw new Error("there is no room for new notes, so the lists stay as they are");
    await collector.lookUp();
    try {
      const { shown, ...stats } = await buildLists();
      this.last = stats;
      this.lastBuildAt = Date.now();
      this.problem = null;
      const { lists } = stats;
      console.log(
        `[nostr-feed] lists: ${Object.entries(lists).map(([name, n]) => `${name} ${n}`).join(", ")} ` +
          `from ${stats.candidates} notes in ${stats.tookMs} ms`,
      );
      await collector.topUp(shown.slice(0, TOP_UP));
      if (this.opts.labeler && !this.stopped) {
        const { labelled, failed, ended } = await this.opts.labeler.label(shown);
        if (labelled + failed > 0 || ended) {
          console.log(`[nostr-feed] labels: ${labelled} new, ${failed} failed${ended ? `, ended: ${ended}` : ""}`);
        }
      }
    } catch (err) {
      await recordFailedBuild(failureReason(err)).catch(() => {});
      throw err;
    }
  }

  private async report(): Promise<void> {
    const idleSec = (Date.now() - Math.max(this.lastBuildAt, this.startedAt)) / 1000;
    if (idleSec > this.schedule.giveUpSec) {
      return this.opts.onFatal(`no list was finished for ${Math.round(idleSec / 60)} minutes (${this.problem ?? "unknown reason"})`);
    }
    this.opts.onAlive?.();
    const status = {
      startedAt: new Date(this.startedAt).toISOString(),
      lastBuildAt: this.lastBuildAt ? new Date(this.lastBuildAt).toISOString() : null,
      people: this.people.size,
      lastBuild: this.last,
      problem: this.problem,
      relays: this.collector?.states() ?? [],
      events: this.collector?.intake.counts ?? {},
      waiting: this.collector?.intake.waiting ?? 0,
      storeBlocked: this.collector?.intake.blocked ?? false,
      storeFull: this.collector?.intake.full ?? false,
      model: this.opts.labeler ? (this.opts.labeler.paused ? "paused" : "on") : "off",
      memoryMb: Math.round(process.memoryUsage.rss() / 1024 / 1024),
    };
    await db.execute(sql`
      INSERT INTO app.nostr_feed_status (id, updated_at, status) VALUES (TRUE, NOW(), ${JSON.stringify(status, storable)}::jsonb)
      ON CONFLICT (id) DO UPDATE SET updated_at = NOW(), status = EXCLUDED.status`);
  }
}

/** Reasons can quote what a relay sent, and the database does not take every
 *  text. A report that cannot be stored would look like a dead worker. */
const storable = (_key: string, value: unknown) =>
  typeof value === "string" ? value.replaceAll("\0", "").toWellFormed() : value;

const CONNECT_SEC = 20;

/** A connection for asking only, as it is up, or null after a while. */
function connectOnce(url: string, options: CollectorOptions["relay"]): { ready: Promise<Ask | null>; stop: () => void } {
  let connected: (ask: Ask | null) => void;
  const ready = new Promise<Ask | null>((resolve) => (connected = resolve));
  const feed = new RelayFeed({
    url,
    onEvent: () => {},
    onConnected: () => connected((filters, onEvent) => feed.query(filters, onEvent, 20_000)),
    ...options,
  });
  const timer = setTimeout(() => connected(null), CONNECT_SEC * 1000);
  feed.start();
  return {
    ready,
    stop: () => {
      clearTimeout(timer);
      connected(null);
      feed.stop();
    },
  };
}
