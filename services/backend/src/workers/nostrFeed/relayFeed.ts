/**
 * One connection to a relay somebody else runs: it stays up, asks again after a
 * break, and cannot be made to cost more than its share.
 *
 * What a relay sends is bounded before it is parsed (bytes and frames per
 * window, length of a frame). One that goes over, sends events with false
 * signatures or keeps dropping us is left alone for a while, and a little
 * longer each time. Nothing here trusts the content: see intake.ts.
 */
import { WebSocket } from "ws";
import { failureReason } from "../../lib/failureReason.js";
import { LIMITS } from "../../lib/nostrFeed/params.js";
import { checkDialTarget, pinnedLookup, type RelayUrlCheck, type VettedAddress } from "../../lib/relayUrlGuard.js";

export type Filter = Record<string, unknown>;

export interface RelayFeedOptions {
  url: string;
  /** Our own relay: its address is a private one, and it may be quiet for hours. */
  own?: boolean;
  /** What to follow while connected; asked at each connection. */
  live?: () => Filter[];
  onEvent: (event: unknown, relay: RelayFeed) => void;
  /** Each time the live request is out. */
  onConnected?: (relay: RelayFeed) => void;
  dialGuard?: (url: string) => Promise<RelayUrlCheck>;
  timing?: Partial<RelayTiming>;
}

export interface RelayTiming {
  retryMs: number;
  maxRetryMs: number;
  /** Failures in a row before the relay is left alone for `pauseMs`. */
  pauseAfter: number;
  pauseMs: number;
  /** A connection that lasted this long was a good one. */
  stableMs: number;
  pingMs: number;
  /** Without a word, not even a pong, the line is dead. */
  silentMs: number;
  /** Without one live event the subscription is, even if the line is not. */
  quietMs: number;
  windowMs: number;
  maxFrames: number;
  maxBytes: number;
}

const TIMING: RelayTiming = {
  retryMs: 5_000,
  maxRetryMs: 5 * 60_000,
  pauseAfter: 8,
  pauseMs: 30 * 60_000,
  stableMs: 60_000,
  pingMs: 25_000,
  silentMs: 90_000,
  quietMs: 15 * 60_000,
  windowMs: 10_000,
  maxFrames: 10_000,
  maxBytes: 40 * 1024 * 1024,
};

/** The same where follow lists are read. We ask for thousands of them and keep
 *  next to nothing of each, and a fast relay sends 100 MB in that time. */
const LIST_BYTES = 300 * 1024 * 1024;
const CONNECT_MS = 10_000;
/** The socket closes on a longer frame, so this is far above LIMITS.frame:
 *  otherwise one huge event could cut us off from a relay again and again. */
const MAX_PAYLOAD = 4 * 1024 * 1024;
/** False signatures and broken events from one connection, per hour. */
const MAX_STRIKES = 20;
const STRIKES_MS = 3_600_000;
const MAX_QUERIES = 20;

/** What a relay says, as something that can be logged and stored. */
const words = (value: unknown): string =>
  typeof value === "string" ? value.slice(0, 120).replace(/[\x00-\x1f\x7f]/g, " ").toWellFormed() : "no reason";

export interface QueryResult {
  /** The relay said that this was everything it has. */
  complete: boolean;
  count: number;
}

interface Query {
  onEvent: (event: unknown) => void;
  done: (complete: boolean) => void;
  count: number;
}

export interface RelayState {
  url: string;
  connected: boolean;
  failures: number;
  /** Unix ms, 0 = never. */
  lastEventAt: number;
  lastProblem: string | null;
}

export class RelayFeed {
  readonly url: string;
  private readonly opts: RelayFeedOptions;
  private readonly timing: RelayTiming;
  private ws: WebSocket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private heart: NodeJS.Timeout | null = null;
  private queries = new Map<string, Query>();
  private seq = 0;
  private stopped = true;
  private openedAt = 0;
  private heardAt = 0;
  private eventAt = 0;
  private lastLiveAt = 0;
  private failures = 0;
  private strikes = 0;
  private strikesSince = 0;
  private windowStart = 0;
  private frames = 0;
  private bytes = 0;
  private problem: string | null = null;
  private misbehaved = false;
  private refreshing = false;

  constructor(opts: RelayFeedOptions) {
    this.opts = opts;
    this.url = opts.url;
    this.timing = { ...TIMING, ...(opts.live ? {} : { maxBytes: LIST_BYTES }), ...opts.timing };
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.drop();
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Unix ms of the last live event, or of when the line came up. Nothing says
   *  that the live request still works after that. */
  get liveAt(): number {
    return this.lastLiveAt;
  }

  state(): RelayState {
    return {
      url: this.url,
      connected: this.connected,
      failures: this.failures,
      lastEventAt: this.eventAt,
      lastProblem: this.problem,
    };
  }

  /** Something it sent was false or broken. A few are an accident. */
  strike(): void {
    const now = Date.now();
    if (now - this.strikesSince > STRIKES_MS) {
      this.strikesSince = now;
      this.strikes = 0;
    }
    this.strikes += 1;
    if (this.strikes >= MAX_STRIKES) this.refuse("false or broken events");
  }

  /**
   * Ask for stored events. Ends with the relay's answer, after `timeoutMs`
   * without one, or with the connection. Never throws.
   */
  query(filters: Filter[], onEvent: (event: unknown) => void, timeoutMs = 15_000): Promise<QueryResult> {
    return new Promise((resolve) => {
      if (!this.connected || this.queries.size >= MAX_QUERIES) return resolve({ complete: false, count: 0 });
      this.seq += 1;
      // A new name each time: a relay's late CLOSED would end the next request.
      const id = `q${this.seq}`;
      let timer: NodeJS.Timeout;
      const query: Query = {
        onEvent,
        count: 0,
        done: (complete) => {
          clearTimeout(timer);
          if (!this.queries.delete(id)) return;
          this.send(["CLOSE", id]);
          resolve({ complete, count: query.count });
        },
      };
      timer = setTimeout(() => query.done(false), timeoutMs);
      this.queries.set(id, query);
      if (!this.send(["REQ", id, ...filters])) query.done(false);
    });
  }

  private send(message: unknown[]): boolean {
    if (!this.connected) return false;
    try {
      this.ws!.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private async connect(): Promise<void> {
    this.timer = null;
    let addresses: readonly VettedAddress[] | undefined;
    if (!this.opts.own) {
      const check = await (this.opts.dialGuard ?? checkDialTarget)(this.url).catch(() => null);
      if (this.stopped || this.ws) return;
      if (!check?.ok) {
        this.problem = check?.reason ?? "address check failed";
        return this.retry(false);
      }
      addresses = check.addresses;
    }
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url, {
        handshakeTimeout: CONNECT_MS,
        maxPayload: MAX_PAYLOAD,
        // No inflating on a stranger's behalf.
        perMessageDeflate: false,
        ...(addresses ? { lookup: pinnedLookup(addresses) } : {}),
      });
    } catch (err) {
      this.problem = failureReason(err);
      return this.retry(false);
    }
    this.ws = ws;
    this.openedAt = 0;
    this.strikes = 0;
    this.misbehaved = false;
    this.refreshing = false;
    ws.on("open", () => this.ws === ws && this.opened());
    ws.on("message", (data: Buffer) => this.ws === ws && this.heard(data));
    ws.on("pong", () => this.ws === ws && (this.heardAt = Date.now()));
    ws.on("error", (err) => {
      if (this.ws === ws) this.problem = failureReason(err);
    });
    ws.on("close", () => this.ws === ws && this.closed());
  }

  private opened(): void {
    const now = Date.now();
    this.openedAt = this.heardAt = this.lastLiveAt = this.windowStart = now;
    this.frames = this.bytes = 0;
    this.heart = setInterval(() => this.beat(), this.timing.pingMs);
    const live = this.opts.live?.() ?? [];
    if (live.length > 0) this.send(["REQ", "live", ...live]);
    this.opts.onConnected?.(this);
  }

  private beat(): void {
    const now = Date.now();
    if (now - this.heardAt > this.timing.silentMs) {
      this.problem = "went silent";
      this.ws?.terminate();
      return;
    }
    if (!this.opts.own && this.opts.live && now - this.lastLiveAt > this.timing.quietMs) {
      this.problem = "no live events";
      this.refreshing = true;
      this.ws?.terminate();
      return;
    }
    try {
      this.ws?.ping();
    } catch {
      // closing already
    }
  }

  private heard(data: Buffer): void {
    const now = Date.now();
    this.heardAt = now;
    if (now - this.windowStart > this.timing.windowMs) {
      this.windowStart = now;
      this.frames = this.bytes = 0;
    }
    this.frames += 1;
    this.bytes += data.length;
    if (this.frames > this.timing.maxFrames || this.bytes > this.timing.maxBytes) return this.refuse("too much at once");

    // A connection without a live request is one for follow lists.
    if (data.length > (this.opts.live ? LIMITS.frame : LIMITS.listFrame)) return;
    try {
      this.read(data, now);
    } catch (err) {
      // Nothing a relay sends may end the process, whatever we overlooked.
      this.problem = failureReason(err);
      this.strike();
    }
  }

  private read(data: Buffer, now: number): void {
    let frame: unknown;
    try {
      frame = JSON.parse(data.toString("utf8"));
    } catch {
      return this.strike();
    }
    if (!Array.isArray(frame)) return this.strike();
    const [type, id, body] = frame as unknown[];
    const query = typeof id === "string" ? this.queries.get(id) : undefined;
    if (type === "EVENT") {
      this.eventAt = now;
      if (query) {
        query.count += 1;
        query.onEvent(body);
      } else if (id === "live") {
        this.lastLiveAt = now;
        this.opts.onEvent(body, this);
      }
    } else if (type === "EOSE") {
      query?.done(true);
    } else if (type === "CLOSED") {
      if (query) return query.done(false);
      if (id === "live") {
        this.problem = `refused the live request: ${words(body)}`;
        this.ws?.terminate();
      }
    }
  }

  private refuse(why: string): void {
    if (this.misbehaved) return;
    this.misbehaved = true;
    this.problem = why;
    console.warn(`[nostr-feed] leaving ${this.url}: ${why}`);
    this.ws?.terminate();
  }

  private closed(): void {
    const lasted = this.openedAt > 0 && Date.now() - this.openedAt >= this.timing.stableMs;
    this.drop();
    this.retry(lasted && !this.misbehaved);
  }

  /** Let go of the socket and end what waits for it. */
  private drop(): void {
    if (this.heart) clearInterval(this.heart);
    this.heart = null;
    const ws = this.ws;
    this.ws = null;
    for (const query of [...this.queries.values()]) query.done(false);
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      // An error while it goes away is of no interest, and would be fatal
      // without somebody listening.
      ws.on("error", () => {});
      ws.terminate();
    }
  }

  private retry(wasGood: boolean): void {
    if (this.stopped || this.timer) return;
    const { retryMs, maxRetryMs, pauseAfter, pauseMs } = this.timing;
    if (wasGood || this.refreshing) this.failures = 0;
    else this.failures += 1;
    // Our own relay is never left alone.
    const paused = !this.opts.own && (this.failures >= pauseAfter || this.misbehaved);
    if (paused && this.failures === pauseAfter) console.warn(`[nostr-feed] pausing ${this.url}: ${this.problem ?? "keeps failing"}`);
    const wait = paused ? pauseMs : Math.min(maxRetryMs, retryMs * 2 ** Math.max(0, this.failures - 1));
    // Not all at the same moment after an outage on our side.
    this.timer = setTimeout(() => void this.connect(), wait * (0.8 + Math.random() * 0.4));
  }
}
