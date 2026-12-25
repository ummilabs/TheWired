import type { NostrEvent, NostrFilter, RelayMessage, ClientMessage } from "../../types/nostr";
import { Negentropy, NegentropyStorageVector } from "@ishtarservices/core";
import type { RelayMode, RelayStatus } from "../../types/relay";
import type { RelayEOSECallback, RelayOKCallback, RelayStatusCallback } from "./types";
import { computeBackoff, isStruckOut, StormDetector, type RelayTier } from "./reconnect";
import { RECONNECT } from "./constants";
import { NIP46_APPROVAL_TIMEOUT_MS } from "./nip46Perms";
import type { SubClass } from "./subClass";
import { createLogger } from "../debug/logger";

const log = createLogger("relay");

/** Internal callback that includes the subscription ID for routing */
type InternalEventCallback = (subId: string, event: NostrEvent, relayUrl: string, live: boolean) => void;

/** Default subscription cap per relay if NIP-11 doesn't specify one.
 *  Sized for users in many spaces: bg chat sub per joined space + a handful of
 *  priority subs (relay list, DM, gift wrap, music, followers). 100 leaves
 *  comfortable headroom; per-relay NIP-11 can still narrow this. */
const DEFAULT_MAX_SUBS = 100;

/** How many standing subs may have lent their slot at once to "load more"
 *  requests and lookups on a full relay. */
const MAX_LENT_SLOTS = 2;
/** Slots a class at the bottom keeps on a full relay, so that it is slow there
 *  but never stuck (see victimFor). */
const RESERVED_SLOTS = 2;
/** A lookup may borrow from an ALERT sub (only when there is nothing else to
 *  borrow from) at most this often: restoring it replays its history. */
const ALERT_LEND_INTERVAL_MS = 10_000;
/** The classes by rank, most urgent first. */
const CLASSES: SubClass[] = ["page", "view", "alert", "background", "lookup"];
const PAGE = 0;
const VIEW = 1;
const ALERT = 2;
const BACKGROUND = 3;
const LOOKUP = 4;
/** Rank of a one-shot (a lookup or a page) this relay has already answered:
 *  behind every class. */
const ANSWERED = 5;
/** Our relay answers a client CLOSE with `CLOSED <id> ""`. For this long after
 *  parking a sub, that acknowledgement is ignored instead of being read as the
 *  relay dropping the sub. */
const PARK_ACK_WINDOW_MS = 10_000;

/** Posts of one answer we keep until its EOSE. Whatever a feed misses for that it
 *  gets with the next page. */
const MAX_ANSWER = 2_000;

/** Wedge-safety: if a challenged relay never completes AUTH (signer offline, or
 *  no OK), release held REQs and events after this long so they don't hang
 *  forever. Starts again when the AUTH goes out. */
const AUTH_WEDGE_MS = 3000;
/** The signer could not be reached, so nobody was asked to sign in: when to
 *  try the same challenge again. */
const AUTH_RETRY_MS = 30_000;
/** A relay that wants yet another AUTH after this many on one connection is not
 *  going to be content with the next. */
const MAX_AUTHS_PER_SOCKET = 3;
/** A question to the signer that is older than this will not be answered: every
 *  signer with a time limit of its own has given up by then. */
const AUTH_QUESTION_MS = NIP46_APPROVAL_TIMEOUT_MS + 20_000;

/** The relay takes this event only from a connection that has signed in. Its
 *  "auth-required: not a member of this group" is about the author instead
 *  (see kickHandler.ts), and signing in does not change that. */
const SIGN_IN_FIRST_RE = /^auth-required:(?!.*not a member)/i;
/** Events remembered per socket until their OK, for those that must be sent
 *  again after signing in. Some relays never answer some kinds. */
const MAX_UNANSWERED = 100;

/** Max times a sub is re-deferred after a server CLOSED "too many subscriptions"
 *  before we give up — bounds the retry even if a relay's real cap is below ours. */
const MAX_CLOSED_RETRIES = 3;
/** A `CLOSED rate-limited:` / `CLOSED error:` (docs/DM_WIRE_CONTRACT.md §7.7)
 *  means the REQ was not registered and the relay wants it again later: re-REQ
 *  with exponential backoff, this many times, before giving the sub up. */
const MAX_RETRYABLE_CLOSED = 5;
const RETRYABLE_CLOSED_BASE_MS = 1_000;
const RETRYABLE_CLOSED_MAX_MS = 30_000;
const RETRYABLE_CLOSED_RE = /^(rate-limited|error|auth-required)\s*:/i;

interface NegSession {
  neg: Negentropy;
  need: string[];
  have: string[];
  resolve: (r: { need: string[]; have: string[] } | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RelayConnection {
  readonly url: string;
  mode: RelayMode;

  private ws: WebSocket | null = null;
  private status: RelayStatus = "disconnected";
  /** Reconnects scheduled since the last stable connection (drives the delay). */
  private reconnectAttempts = 0;
  /** Consecutive failed connects: never opened, timed out, or opened and
   *  closed again before STABLE_AFTER. Reset by a stable connection and by
   *  resetBackoff() (browser `online`). */
  private strikes = 0;
  /** Dials so far whose socket never opened. */
  private failedDials = 0;
  /** The current socket has stayed open for STABLE_AFTER. */
  private stable = false;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the last socket was created (rate-limits kick()). */
  private lastDialAt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private subscriptions = new Map<string, NostrFilter[]>();
  private messageQueue: ClientMessage[] = [];
  private latencyMs = 0;
  private pingStart = 0;
  private eventCount = 0;
  /** When this connection was last asked for by name: dialed, targeted by a
   *  subscription, or sent an event. Drives the idle sweep in relayManager. */
  lastUsedAt = Date.now();

  /** Per-relay subscription cap (from NIP-11 or default). */
  private maxSubscriptions = DEFAULT_MAX_SUBS;
  /** The cap this socket has shown, when it is lower than the advertised one:
   *  how many subs were live when the relay said "too many subscriptions". */
  private learnedCap = Infinity;
  /** Overflow queue: subs without a slot, by rank, then first come first served. */
  private waiting: string[] = [];
  /** Class of each tracked sub, as its rank. */
  private classes = new Map<string, number>();
  /** Subs whose REQ has been written to a socket at least once. Lets callers
   *  tell "asked and got nothing" from "never left the client". */
  private reqSent = new Set<string>();
  /** Subs this relay has answered with EOSE at least once (kept across
   *  reconnects, cleared when the sub closes). */
  private eoseReceived = new Set<string>();
  /** Subs whose REQ is live on the CURRENT socket (cleared when it closes) →
   *  how many were live, this one included, when it was sent. */
  private onWire = new Map<string, number>();
  /** What the relay has sent for a REQ so far, from the moment it goes out (or
   *  goes out again) until EOSE. What comes after that is new. */
  private answers = new Map<string, NostrEvent[]>();
  /** Waiting subs that had a slot and gave it up (already CLOSEd on the wire).
   *  They wait at the head of their rank and are re-sent when a slot frees. */
  private parked = new Set<string>();
  /** Parked subs whose slot was lent for a moment (see MAX_LENT_SLOTS). */
  private lent = new Set<string>();
  private lastAlertLentAt = 0;
  /** subId → acknowledgements (`CLOSED <id> ""`) still expected for the CLOSEs
   *  that parked it, and when the last one went out. */
  private parkAcks = new Map<string, { n: number; at: number }>();
  /** Warn once per connection lifetime when the cap is first hit. Silent
   *  deferral was the failure mode that hid the original NIP-29 chat bug —
   *  surface it so future regressions don't quietly queue forever. */
  private hasWarnedDeferral = false;
  /** subId → number of times re-deferred after a server CLOSED "too many
   *  subscriptions". Cleared on EOSE (success) or close. Bounds the retry (#A5). */
  private closedRetries = new Map<string, number>();
  /** subId → pending re-REQ timer after a retryable CLOSED (§7.7). */
  private reqRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Events written to this socket that have no OK yet. */
  private unanswered = new Map<string, NostrEvent>();
  /** Events this relay wants again once we have signed in, with its refusal. */
  private awaitingAuth = new Map<NostrEvent, string>();

  // Callbacks
  private onEvent: InternalEventCallback | null = null;
  private onEOSE: RelayEOSECallback | null = null;
  private onOK: RelayOKCallback | null = null;
  private onStatusChange: RelayStatusCallback | null = null;
  /** NIP-42 AUTH callback: receives (challenge, relayUrl) and should return a signed kind:22242 event */
  private onAuth: ((challenge: string, relayUrl: string) => Promise<NostrEvent | null>) | null = null;
  /** Whether `onAuth` may be asked now. False: no AUTH is coming, so nothing
   *  waits for one. */
  private mayAuth = () => true;
  /** Whether we do not sign in here because the relay is nobody's choice (see
   *  relayManager.isForeign): what it keeps back for that counts as empty. */
  private isForeign = () => false;
  /** Last AUTH challenge from this relay that hasn't been answered successfully yet.
   *  Cached so we can replay AUTH after the user's signer becomes available
   *  (when the relay connects before login completes). */
  private pendingAuthChallenge: string | null = null;
  private stormDetector: StormDetector;
  /** How hard to hold on to this relay; asked at failure time because a relay
   *  can be promoted (the user adds it) while it is backing off. Defaults to
   *  never dropping. */
  private getTier: (() => RelayTier) | null = null;
  /** Called when a transient relay strikes out. Returns true if the owner
   *  dropped this connection (it must not schedule another dial). */
  private onStrikeOut: (() => boolean) | null = null;

  // ── REQ-AUTH cold-start race (NIP29_CHAT Phase 3) ──────────────────────
  // A relay that requires NIP-42 returns ZERO h-tagged history to a REQ that
  // arrives before AUTH completes. On (re)connect we send REQs in onopen,
  // *before* the buffered AUTH challenge is processed — so private/space history
  // came back empty. Fix: once a relay has challenged us, hold REQs on each
  // subsequent connect until AUTH succeeds (or a wedge timeout). Only engaged
  // when an `onAuth` handler exists AND the relay has challenged before, so
  // non-AUTH relays (and tests without onAuth) pay nothing.
  private reqGate: "open" | "holding" = "open";
  /** Subs whose REQ goes out once we are signed in: held by the gate, or
   *  refused with `auth-required:` while it was open. */
  private heldReqs = new Set<string>();
  private everChallenged = false;
  private authWedgeTimer: ReturnType<typeof setTimeout> | null = null;
  private authRetryTimer?: ReturnType<typeof setTimeout>;
  /** The question the signer is working on (for which connection, since when),
   *  and whether an AUTH was wanted again meanwhile (see tryAuth). */
  asking: { ws: WebSocket; at: number } | null = null;
  private authAskedAgain = false;
  /** How often the signer said yes on this connection. */
  private authsGiven = 0;
  /** Event id of the last AUTH (kind:22242) we sent, to match its OK. */
  private lastAuthEventId: string | null = null;

  // ── NIP-77 negentropy sessions (docs/DM_WIRE_CONTRACT.md §7.5) ──
  private negSessions = new Map<string, NegSession>();
  private negCounter = 0;
  /** Set once this relay answers NEG-OPEN with "unknown message type" —
   *  further reconciliations short-circuit to null (since-window fallback). */
  private negUnsupported = false;

  /** Short relay name for logging (computed once). */
  private shortUrl: string;

  constructor(url: string, mode: RelayMode, stormDetector: StormDetector) {
    this.url = url;
    this.mode = mode;
    this.stormDetector = stormDetector;
    this.shortUrl = url.replace("wss://", "").replace("ws://", "").replace(/\/$/, "");
  }

  setCallbacks(cbs: {
    onEvent?: InternalEventCallback;
    onEOSE?: RelayEOSECallback;
    onOK?: RelayOKCallback;
    onStatusChange?: RelayStatusCallback;
    onAuth?: (challenge: string, relayUrl: string) => Promise<NostrEvent | null>;
    mayAuth?: () => boolean;
    isForeign?: () => boolean;
    getTier?: () => RelayTier;
    onStrikeOut?: () => boolean;
  }) {
    if (cbs.onEvent) this.onEvent = cbs.onEvent;
    if (cbs.onEOSE) this.onEOSE = cbs.onEOSE;
    if (cbs.onOK) this.onOK = cbs.onOK;
    if (cbs.onStatusChange) this.onStatusChange = cbs.onStatusChange;
    if (cbs.onAuth) this.onAuth = cbs.onAuth;
    if (cbs.mayAuth) this.mayAuth = cbs.mayAuth;
    if (cbs.isForeign) this.isForeign = cbs.isForeign;
    if (cbs.getTier) this.getTier = cbs.getTier;
    if (cbs.onStrikeOut) this.onStrikeOut = cbs.onStrikeOut;
  }

  /** Dial the relay. A no-op while a socket exists or a retry is already
   *  scheduled: callers all over the app call this "to be sure" before
   *  publishing, and that must not bypass the backoff of a relay that is down. */
  connect(): void {
    if (this.ws || this.reconnectTimer) return;
    this.open();
  }

  /**
   * Dial now although a retry is scheduled for later — for a relay the app
   * asked for again (the user is sending to a space host that may be back).
   * Rate-limited: nothing happens if this relay was dialed less than
   * `minIntervalMs` ago, so repeated calls cannot hammer a relay that is down.
   * A no-op while a socket exists. Returns true if it dialed.
   */
  kick(minIntervalMs: number = RECONNECT.KICK_INTERVAL): boolean {
    if (this.ws || !this.reconnectTimer) return false;
    if (Date.now() - this.lastDialAt < minIntervalMs) return false;
    this.clearReconnectTimer();
    this.open();
    return true;
  }

  private open(): void {
    this.setStatus("connecting");
    this.pingStart = Date.now();
    this.lastDialAt = this.pingStart;
    this.stable = false;

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.setStatus("error", "Failed to create WebSocket");
      this.handleDrop(false);
      return;
    }
    this.ws = ws;

    // Every handler checks it still belongs to the current socket: an
    // abandoned one (connect timeout) must not touch the state of its successor.
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ws !== ws || ws.readyState === WebSocket.OPEN) return;
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      ws.close();
      this.ws = null;
      this.setStatus("error", "Connect timed out");
      this.setStatus("disconnected");
      this.handleDrop(false);
    }, RECONNECT.CONNECT_TIMEOUT);

    let opened = false;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      opened = true;
      this.clearConnectTimer();
      this.latencyMs = Date.now() - this.pingStart;
      // Only a connection that lasts counts as a success (see STABLE_AFTER).
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null;
        this.stable = true;
        this.strikes = 0;
        this.reconnectAttempts = 0;
      }, RECONNECT.STABLE_AFTER);
      // Hold REQs until AUTH if this relay is known to require it (see reqGate).
      this.learnedCap = Infinity;
      this.authsGiven = 0;
      this.maybeBeginAuthHold();
      this.flushQueue();
      // Re-send our own subs BEFORE announcing "connected": the status callback
      // makes relayManager forward pending subscriptions, which skips subs we
      // already track — announcing first made it forward+send them and then
      // resubscribe() re-sent the same REQs (double-send per sub).
      this.resubscribe();
      this.setStatus("connected");
    };

    ws.onmessage = (e: MessageEvent) => {
      if (this.ws !== ws) return;
      try {
        const msg = JSON.parse(e.data as string) as RelayMessage;
        this.handleMessage(msg);
      } catch {
        // Ignore malformed messages
      }
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.setStatus("error", "WebSocket error");
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearConnectTimer();
      this.failAllNeg();
      // Old AUTH challenge is invalid for the next session; clear it so we
      // don't replay a stale challenge that the relay will reject.
      this.pendingAuthChallenge = null;
      // Reset the REQ gate for the next connection (everChallenged persists so
      // the reconnect re-holds; heldReqs are rebuilt by resubscribe()).
      this.reqGate = "open";
      this.heldReqs.clear();
      this.onWire.clear();
      this.answers.clear();
      this.lastAuthEventId = null;
      this.unanswered.clear();
      this.settleAwaiting(false);
      if (this.authWedgeTimer) {
        clearTimeout(this.authWedgeTimer);
        this.authWedgeTimer = null;
      }
      if (this.status !== "disconnected") {
        // A storm is several live connections dropping together. A dial that
        // never opened is not one: dead relays failing over and over used to
        // keep the detector tripped and held every healthy relay's reconnect
        // to the storm cooldown.
        if (opened) this.stormDetector.recordDisconnect();
        this.setStatus("disconnected");
        this.handleDrop(opened);
      }
    };
  }

  /** The socket is gone (or never came up): count the strike and decide
   *  between another dial and giving up. */
  private handleDrop(opened: boolean): void {
    if (!opened) this.failedDials++;
    this.clearConnectTimer();
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    if (this.stable) {
      // A healthy connection dropped: not a failed connect.
      this.stable = false;
    } else {
      this.strikes++;
      if (isStruckOut(this.strikes)) {
        if (this.tier() === "transient" && this.onStrikeOut?.()) return; // dropped for the session
        if (this.strikes === RECONNECT.STRIKE_LIMIT) {
          log.info(`${this.shortUrl} unreachable after ${this.strikes} attempts, backing off`);
        }
      }
    }
    this.scheduleReconnect();
  }

  private tier(): RelayTier {
    return this.getTier?.() ?? "pinned";
  }

  /** No socket and no retry scheduled: connect() would dial right now. */
  isIdle(): boolean {
    return !this.ws && !this.reconnectTimer;
  }

  /** Consecutive failed connects so far (0 once a connection has held). */
  getStrikes(): number {
    return this.strikes;
  }

  /** How often the relay could not be reached. Unlike a strike, a connection
   *  that opened and was cut is not one, and it never goes back. */
  getFailedDials(): number {
    return this.failedDials;
  }

  /** Forget past failures (the browser came back online, or the network is
   *  evidently back). Cancels a pending retry; returns true when the caller
   *  should dial now, false when a socket is already up or on its way. */
  resetBackoff(): boolean {
    this.strikes = 0;
    this.reconnectAttempts = 0;
    if (this.ws) return false;
    if (!this.reconnectTimer) return false; // never dialed, or already given up on
    this.clearReconnectTimer();
    return true;
  }

  disconnect(): void {
    this.clearReconnectTimer();
    this.clearConnectTimer();
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    this.stable = false;
    this.setStatus("disconnected");
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    this.subscriptions.clear();
    this.messageQueue = [];
    this.waiting = [];
    this.classes.clear();
    this.reqSent.clear();
    this.eoseReceived.clear();
    this.onWire.clear();
    this.answers.clear();
    this.parked.clear();
    this.lent.clear();
    this.parkAcks.clear();
    this.closedRetries.clear();
    for (const t of this.reqRetryTimers.values()) clearTimeout(t);
    this.reqRetryTimers.clear();
    this.pendingAuthChallenge = null;
    this.reqGate = "open";
    this.heldReqs.clear();
    this.lastAuthEventId = null;
    this.unanswered.clear();
    this.awaitingAuth.clear();
    if (this.authWedgeTimer) {
      clearTimeout(this.authWedgeTimer);
      this.authWedgeTimer = null;
    }
  }

  /** Re-send a still-tracked subscription's REQ after `delay` (one timer per sub). */
  private scheduleReqRetry(subId: string, delay: number): void {
    this.clearReqRetry(subId);
    const timer = setTimeout(() => {
      this.reqRetryTimers.delete(subId);
      const filters = this.subscriptions.get(subId);
      if (!filters) return; // closed locally in the meantime
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return; // resubscribe() covers reconnects
      this.sendReq(subId, filters);
    }, delay);
    this.reqRetryTimers.set(subId, timer);
  }

  private clearReqRetry(subId: string): void {
    const t = this.reqRetryTimers.get(subId);
    if (t) {
      clearTimeout(t);
      this.reqRetryTimers.delete(subId);
    }
  }

  /** Send a REQ, or hold it if the AUTH gate is engaged (see reqGate). */
  private sendReq(subId: string, filters: NostrFilter[]): void {
    if (this.reqGate === "holding") {
      this.heldReqs.add(subId);
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      log.debug(`${this.shortUrl} REQ ${subId}`, filters);
      this.ws.send(JSON.stringify(["REQ", subId, ...filters]));
      this.heldReqs.delete(subId);
      this.clearReqRetry(subId);
      this.reqSent.add(subId);
      this.answers.set(subId, []);
      this.onWire.set(subId, this.onWire.size + (this.onWire.has(subId) ? 0 : 1));
    }
  }

  /** On (re)connect, hold REQs if this relay is known to require AUTH. */
  private maybeBeginAuthHold(): void {
    // No signer wired, the relay has never challenged us, or it would get no
    // answer → no point holding (sending REQs immediately is correct then).
    if (!this.onAuth || !this.everChallenged || !this.mayAuth()) {
      this.reqGate = "open";
      return;
    }
    this.reqGate = "holding";
    this.startAuthWedge();
  }

  /** From here on, held REQs and events wait for the relay's OK no longer than this. */
  private startAuthWedge(): void {
    if (this.authWedgeTimer) clearTimeout(this.authWedgeTimer);
    this.authWedgeTimer = setTimeout(() => {
      this.releaseReqGate();
      // The relay does not answer our AUTH: its refusals of our events stand.
      if (this.lastAuthEventId) this.settleAwaiting(false);
    }, AUTH_WEDGE_MS);
  }

  /** An AUTH went out, and the relay still has time to answer it. */
  private authUnderWay(): boolean {
    return !!this.lastAuthEventId && !!this.authWedgeTimer;
  }

  /** Open the gate and flush any held REQs: signed in, or no point in waiting
   *  (no AUTH is coming, or its OK is overdue). */
  private releaseReqGate(): void {
    this.reqGate = "open";
    if (this.authWedgeTimer) {
      clearTimeout(this.authWedgeTimer);
      this.authWedgeTimer = null;
    }
    for (const subId of [...this.heldReqs]) this.sendReq(subId, this.subscriptions.get(subId)!);
    this.settle();
  }

  /** This relay has asked for AUTH before (on an earlier connection): hold the
   *  first REQs of a new one for it, as a reconnect does. */
  expectAuth(): void {
    this.everChallenged = true;
  }

  /** Attempt to answer the cached AUTH challenge. Safe to call multiple times.
   *  Used both at challenge-receipt time and after login, to handle the case
   *  where the relay connected before the user's signer was ready.
   *
   *  One question at a time, whatever the challenge: a bunker or an extension
   *  can take a minute, and every read the relay refuses until then ends up
   *  here. A call made meanwhile is looked at once that question is answered:
   *  a no settles it, a yes to a challenge that is no longer the current one
   *  does not. `wanted`: the person asks for it, so earlier answers on this
   *  connection do not count. */
  tryAuth(wanted = false): void {
    if (wanted) this.authsGiven = 0;
    const challenge = this.pendingAuthChallenge;
    const ws = this.ws;
    // No challenge cached, callback not wired, or WS not open: caller will
    // retry on the next replay. Silent — `replayAuth` already logs a summary.
    if (!challenge || !this.onAuth || ws?.readyState !== WebSocket.OPEN) return;
    if (!this.mayAuth() || this.authsGiven >= MAX_AUTHS_PER_SOCKET) return this.noAuth();
    if (this.asking) {
      const left = this.asking.at + AUTH_QUESTION_MS - Date.now();
      const sameSocket = this.asking.ws === ws;
      if (left > 0 || (sameSocket && !wanted)) {
        this.authAskedAgain = true;
        // An extension may never answer. The next connection must not wait for it.
        if (!sameSocket) this.retryAuth(left);
        return;
      }
    }
    const question = (this.asking = { ws, at: Date.now() });
    this.authAskedAgain = false;

    this.onAuth(challenge, this.url).then((signedEvent) => {
      // Common during cold-start: relay challenged before signer is ready.
      // Subsequent replayAuth call (post-login) will succeed. Or the person
      // declined.
      if (!signedEvent) return this.noAuth();
      this.authsGiven++;
      // The signature is for one challenge on one connection.
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || this.pendingAuthChallenge !== challenge) {
        console.warn(`[auth] ${this.shortUrl} challenge superseded mid-sign, dropping`);
        return;
      }
      ws.send(JSON.stringify(["AUTH", signedEvent]));
      this.pendingAuthChallenge = null;
      // Remember the AUTH event id so the matching OK releases the REQ gate.
      this.lastAuthEventId = signedEvent.id;
      this.startAuthWedge(); // not every relay sends that OK
    }).catch((err) => {
      console.warn(`[auth] ${this.shortUrl} AUTH error`, err);
      this.retryAuth(AUTH_RETRY_MS);
    }).finally(() => {
      if (this.asking !== question) return; // given up on: a newer one took over
      this.asking = null;
      // Does nothing once the challenge was answered.
      if (this.authAskedAgain) this.tryAuth();
      if (!this.asking && !this.authUnderWay()) this.settleAwaiting(false); // no AUTH is coming
    });
  }

  /** Hold back a refusal that asks us to sign in first, and send the event once
   *  more when we have. False if this refusal is not one, or if there is no
   *  sign-in to wait for: then it is the answer. */
  private retryAfterAuth(event: NostrEvent, reason: string): boolean {
    if (!SIGN_IN_FIRST_RE.test(reason)) return false;
    if (!this.authUnderWay() && !(this.pendingAuthChallenge && this.onAuth)) return false;
    this.awaitingAuth.set(event, reason);
    this.tryAuth();
    return true;
  }

  /** The sender gave up waiting for an answer, and the person was told that it
   *  failed: a sign-in or a reconnect must not carry it out after that. */
  takeBack(event: NostrEvent): void {
    this.unanswered.delete(event.id);
    this.awaitingAuth.delete(event);
    this.messageQueue = this.messageQueue.filter((msg) => msg[1] !== event);
  }

  /** We have signed in, or will not: send the held events again, in order, or
   *  hand on the refusals they got. */
  private settleAwaiting(signedIn: boolean): void {
    const held = [...this.awaitingAuth];
    this.awaitingAuth.clear();
    for (const [event, reason] of held) {
      if (!signedIn) {
        this.onOK?.(event.id, false, reason, this.url);
        continue;
      }
      this.send(["EVENT", event]);
      this.unanswered.delete(event.id); // the second answer counts
    }
  }

  private retryAuth(delay: number): void {
    clearTimeout(this.authRetryTimer);
    this.authRetryTimer = setTimeout(() => this.tryAuth(), delay);
  }

  /** No AUTH is coming: nothing waits for it. Unless one went out already (its
   *  OK or its timer decides), or a question is still open (its end does). */
  private noAuth(): void {
    if (this.authUnderWay()) return;
    if (this.reqGate === "holding") this.releaseReqGate();
    if (!this.asking) this.settleAwaiting(false);
  }

  /**
   * NIP-77 set reconciliation: tell the relay which `(created_at, id)` pairs we
   * hold for `filter`; resolves with the ids we lack (`need`) and the ids the
   * relay lacks (`have`). Resolves null when the relay doesn't speak NEG-*,
   * errors, or times out — callers fall back to a since-window REQ.
   */
  negentropySync(
    filter: NostrFilter,
    items: Array<{ id: string; created_at: number }>,
    timeoutMs = 15_000,
  ): Promise<{ need: string[]; have: string[] } | null> {
    if (this.negUnsupported || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve(null);
    }
    const storage = new NegentropyStorageVector();
    for (const it of items) storage.insert(it.created_at, it.id);
    storage.seal();
    const neg = new Negentropy(storage, 60_000);
    const id = `neg_${++this.negCounter}_${Date.now().toString(36)}`;
    let initial: string;
    try {
      initial = neg.initiate();
    } catch {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.finishNeg(id, null), timeoutMs);
      this.negSessions.set(id, { neg, need: [], have: [], resolve, timer });
      this.ws!.send(JSON.stringify(["NEG-OPEN", id, filter, initial]));
    });
  }

  private finishNeg(id: string, result: { need: string[]; have: string[] } | null): void {
    const session = this.negSessions.get(id);
    if (!session) return;
    clearTimeout(session.timer);
    this.negSessions.delete(id);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(["NEG-CLOSE", id]));
    }
    session.resolve(result);
  }

  private failAllNeg(): void {
    for (const id of [...this.negSessions.keys()]) this.finishNeg(id, null);
  }

  send(msg: ClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (msg[0] === "EVENT") {
        this.unanswered.set(msg[1].id, msg[1]);
        const [oldest] = this.unanswered.keys();
        if (this.unanswered.size > MAX_UNANSWERED) this.unanswered.delete(oldest);
      }
      this.ws.send(JSON.stringify(msg));
    } else {
      this.messageQueue.push(msg);
    }
  }

  /** Update the subscription cap (called after fetching NIP-11). */
  setMaxSubscriptions(max: number): void {
    this.maxSubscriptions = max;
    this.settle();
  }

  private cap(): number {
    return Math.min(this.maxSubscriptions, this.learnedCap);
  }

  /** Subs counted against the relay's cap: sent, or to be sent on connect. */
  private slotsUsed(): number {
    return this.subscriptions.size - this.waiting.length;
  }

  /** Order on a full relay: the sub's class, with a one-shot this relay has
   *  already answered behind everything else. It may stay open for as long as
   *  another relay takes, and a sub that lent it the slot misses live events
   *  until then. */
  private rank(subId: string): number {
    const cls = this.classes.get(subId) ?? BACKGROUND;
    return (cls === LOOKUP || cls === PAGE) && this.eoseReceived.has(subId) ? ANSWERED : cls;
  }

  /** Queue a sub without a slot behind (or, `first`, ahead of) its own rank. */
  private enqueue(subId: string, first = false): void {
    if (this.waiting.includes(subId)) return;
    this.heldReqs.delete(subId);
    this.clearReqRetry(subId);
    const r = this.rank(subId);
    const at = this.waiting.findIndex((id) => (first ? this.rank(id) >= r : this.rank(id) > r));
    this.waiting.splice(at === -1 ? this.waiting.length : at, 0, subId);
  }

  /**
   * On a full relay: which sub gives its slot to a waiting sub of rank `r`, or
   * undefined when that one has to wait. `active` lists the subs holding a slot
   * by rank, oldest first.
   *
   * A lookup or page the relay has answered goes first: its caller has its result.
   * After that, a sub on screen and a "load more" take what they need from
   * below; the others leave the last RESERVED_SLOTS of a class below them
   * alone. Lookups borrow up to that many slots back, so names and counts keep
   * coming however busy the relay is, and return them once answered. VIEW subs
   * never give up a slot, and an ALERT sub only for a moment.
   */
  private victimFor(r: number, active: string[][]): string | undefined {
    const newest = (rank: number): string | undefined => active[rank][active[rank].length - 1];
    const answered = active[ANSWERED][0];
    const lookups = active[LOOKUP].length + active[ANSWERED].length;
    const spareLookup = active[LOOKUP].length > RESERVED_SLOTS ? newest(LOOKUP) : undefined;
    const canBorrow = this.lent.size < MAX_LENT_SLOTS;
    // What a lookup may borrow: not from a sub still waiting for its own answer.
    const settled = (rank: number): string | undefined => active[rank].filter((id) => this.eoseReceived.has(id)).pop();
    switch (r) {
      case PAGE:
        return answered ?? spareLookup ?? (canBorrow ? newest(BACKGROUND) ?? newest(ALERT) : undefined) ?? newest(LOOKUP);
      case VIEW:
        return answered ?? spareLookup ?? newest(BACKGROUND) ?? newest(LOOKUP);
      case ALERT:
        return answered ?? spareLookup ?? (active[BACKGROUND].length > RESERVED_SLOTS ? newest(BACKGROUND) : undefined);
      case BACKGROUND:
        // While lookups still wait, the reserved slots pass from one to the next
        // instead of going back and forth with a sub that replays its history.
        return lookups > RESERVED_SLOTS || !this.waiting.some((id) => this.rank(id) === LOOKUP)
          ? answered ?? spareLookup
          : undefined;
      case LOOKUP:
        if (answered || !canBorrow || lookups >= RESERVED_SLOTS) return answered;
        return (
          settled(BACKGROUND) ??
          (lookups === 0 && Date.now() - this.lastAlertLentAt >= ALERT_LEND_INTERVAL_MS ? settled(ALERT) : undefined)
        );
      default:
        return undefined;
    }
  }

  /** Take the slot of `subId`: CLOSE it (if its REQ is out) and queue it to be
   *  re-sent. It stays tracked, so nothing is lost for good. */
  private park(subId: string, forRank: number): void {
    const r = this.rank(subId);
    if (r < LOOKUP && (forRank === PAGE || forRank === LOOKUP)) {
      this.lent.add(subId);
      if (r === ALERT) this.lastAlertLentAt = Date.now();
    }
    if (this.onWire.delete(subId)) {
      this.ws!.send(JSON.stringify(["CLOSE", subId]));
      this.parkAcks.set(subId, { n: (this.parkAcks.get(subId)?.n ?? 0) + 1, at: Date.now() });
    }
    this.parked.add(subId);
    this.enqueue(subId, true);
  }

  /** Hand out slots: free ones in queue order, then the ones a waiting sub may
   *  take from another (victimFor). Called whenever a slot may have changed. */
  private settle(): void {
    if (this.waiting.length === 0 || this.reqGate === "holding") return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    for (;;) {
      let next: string | undefined = this.waiting[0];
      if (next === undefined) return;
      const held = new Set(this.waiting);
      const active: string[][] = [[], [], [], [], [], []];
      for (const id of this.subscriptions.keys()) if (!held.has(id)) active[this.rank(id)].push(id);
      if (this.slotsUsed() < this.cap()) {
        // A lookup that closed passes its reserved slot to the next one. Giving it
        // back to a background sub that the next lookup then borrows from again
        // would replay that sub's history once per lookup.
        if (this.rank(next) === BACKGROUND && active[LOOKUP].length + active[ANSWERED].length < RESERVED_SLOTS) {
          next = this.waiting.find((id) => this.rank(id) === LOOKUP) ?? next;
        }
      } else {
        let victim: string | undefined;
        let tried = -1;
        next = this.waiting.find((id) => {
          const r = this.rank(id);
          if (r === tried) return false; // same rank, same answer
          tried = r;
          victim = this.victimFor(r, active);
          return victim !== undefined;
        });
        if (next === undefined || victim === undefined) return;
        this.park(victim, tried);
      }
      this.waiting.splice(this.waiting.indexOf(next), 1);
      this.parked.delete(next);
      this.lent.delete(next);
      this.sendReq(next, this.subscriptions.get(next)!);
    }
  }

  /**
   * Track a subscription and send its REQ when the relay's cap allows. On a
   * full relay its class decides whether it takes another sub's slot now or
   * waits for one (see victimFor). Standing subs always get the relay's full
   * cap when nothing else asks for it.
   */
  subscribe(subId: string, filters: NostrFilter[], opts: { priority?: SubClass } = {}): void {
    this.subscriptions.set(subId, filters);
    this.classes.set(subId, CLASSES.indexOf(opts.priority ?? "background"));

    // slotsUsed() already includes this sub.
    if (this.slotsUsed() > this.cap()) {
      this.enqueue(subId);
      this.warnIfFirstDeferral();
      this.settle();
      return;
    }
    if (this.waiting.includes(subId)) return; // its new filters go out with it

    // Send REQ if connected (held by the AUTH gate if engaged); otherwise
    // resubscribe() handles it on connect. Do NOT queue REQs — that causes
    // double-sends when flushQueue + resubscribe both fire.
    this.sendReq(subId, filters);
  }

  /** True once this sub's REQ has actually been written to a socket. */
  wasReqSent(subId: string): boolean {
    return this.reqSent.has(subId);
  }

  /** True while this sub's REQ is open at the relay. */
  isReqOpen(subId: string): boolean {
    return this.onWire.has(subId);
  }

  /** Tracked subscriptions this relay has never answered with EOSE. */
  getUnansweredSubscriptionIds(): string[] {
    return [...this.subscriptions.keys()].filter((id) => !this.eoseReceived.has(id));
  }

  closeSubscription(subId: string): void {
    // Only a REQ this socket has needs a CLOSE. Never queued for the next one:
    // that starts from nothing, and an unsent frame keeps the socket wanted.
    if (this.onWire.has(subId) && this.ws?.readyState === WebSocket.OPEN) this.send(["CLOSE", subId]);
    this.forget(subId);
  }

  /** Drop every trace of a sub and hand its slot on. */
  private forget(subId: string): void {
    for (const tracked of [
      this.subscriptions, this.classes, this.reqSent, this.eoseReceived, this.closedRetries,
      this.onWire, this.answers, this.parkAcks, this.parked, this.lent,
      this.heldReqs, // so that opening the AUTH gate does not resurrect it
    ]) tracked.delete(subId);
    this.clearReqRetry(subId);
    this.waiting = this.waiting.filter((id) => id !== subId);
    this.settle();
  }

  /** Warn once per connection lifetime when the subscription cap is hit.
   *  The original NIP-29 chat bug presented as "messages don't show up" because
   *  the channel REQ silently waited for a slot after the cap was reached.
   *  Surfacing this makes that class of failure self-diagnosing in console. */
  private warnIfFirstDeferral(): void {
    if (this.hasWarnedDeferral) return;
    this.hasWarnedDeferral = true;
    console.warn(
      `[relay] ${this.shortUrl} subscription cap (${this.cap()}) reached — new subs deferred until a slot opens`,
    );
  }

  publish(event: NostrEvent): void {
    this.lastUsedAt = Date.now();
    this.send(["EVENT", event]);
  }

  /** The socket while something can be sent on it, else null. The same one twice
   *  means that the connection was not interrupted in between. */
  openSocket(): object | null {
    return this.ws?.readyState === WebSocket.OPEN ? this.ws : null;
  }

  /** Something written while the socket was down still waits to go out. */
  hasUnsent(): boolean {
    return this.messageQueue.length > 0;
  }

  getStatus(): RelayStatus {
    return this.status;
  }

  getLatency(): number {
    return this.latencyMs;
  }

  getEventCount(): number {
    return this.eventCount;
  }

  hasSubscription(subId: string): boolean {
    return this.subscriptions.has(subId);
  }

  private handleMessage(msg: RelayMessage): void {
    switch (msg[0]) {
      case "EVENT": {
        this.eventCount++;
        const answer = this.answers.get(msg[1]);
        if (answer && answer.length < MAX_ANSWER) answer.push(msg[2]);
        this.onEvent?.(msg[1], msg[2], this.url, !answer);
        break;
      }
      case "EOSE": {
        if (this.subscriptions.has(msg[1])) this.eoseReceived.add(msg[1]);
        this.closedRetries.delete(msg[1]); // succeeded — reset any retry counter
        const answer = this.answers.get(msg[1]);
        this.answers.delete(msg[1]);
        this.onEOSE?.(msg[1], this.url, answer);
        // An answered lookup may hand its slot on.
        this.settle();
        break;
      }
      case "OK": {
        const event = this.unanswered.get(msg[1]);
        this.unanswered.delete(msg[1]);
        if (event && !msg[2] && this.retryAfterAuth(event, msg[3])) break;
        // If this OK acknowledges our AUTH event, AUTH succeeded — release any
        // REQs we held waiting for it.
        if (msg[1] === this.lastAuthEventId) {
          this.lastAuthEventId = null;
          if (msg[2] === true) {
            const beforeAuth = [...this.onWire.keys()];
            this.releaseReqGate();
            // A REQ for a space that went out before the relay knew who asks
            // came back empty (it hides what it would not serve instead of
            // refusing). Ask again: the same id replaces the old REQ.
            for (const subId of beforeAuth) {
              const filters = this.subscriptions.get(subId);
              if (filters?.some((f) => "#h" in f) && this.onWire.has(subId)) this.sendReq(subId, filters);
            }
          }
          this.settleAwaiting(msg[2] === true);
        }
        this.onOK?.(msg[1], msg[2], msg[3], this.url);
        break;
      }
      case "NOTICE": {
        const text = String(msg[1] ?? "");
        // Our relay: "unknown message type: NEG-OPEN"; strfry: "bad msg: negentropy
        // disabled" — either way this relay won't reconcile, fall back.
        if (this.negSessions.size > 0 && /NEG-|negentropy/i.test(text)) {
          this.negUnsupported = true;
          this.failAllNeg();
          break;
        }
        console.warn(`[Relay ${this.shortUrl}] NOTICE: ${text}`);
        break;
      }
      case "NEG-MSG": {
        const session = this.negSessions.get(msg[1] as string);
        if (!session) break;
        try {
          const next = session.neg.reconcile(
            msg[2] as string,
            (id) => session.have.push(id),
            (id) => session.need.push(id),
          );
          if (next === null) {
            this.finishNeg(msg[1] as string, { need: session.need, have: session.have });
          } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(["NEG-MSG", msg[1], next]));
          }
        } catch (err) {
          console.warn(`[Relay ${this.shortUrl}] NEG-MSG error`, err);
          this.finishNeg(msg[1] as string, null);
        }
        break;
      }
      case "NEG-ERR": {
        console.warn(`[Relay ${this.shortUrl}] NEG-ERR ${msg[1]}: ${msg[2]}`);
        this.finishNeg(msg[1] as string, null);
        break;
      }
      case "CLOSED": {
        // Surface unexpected server-side closes (cap exceeded, rate-limited, etc.).
        // An empty reason is the normal response to our own CLOSE — not noteworthy.
        const subId = msg[1];
        const reason = (msg[2] ?? "").toString();
        if (reason) {
          console.warn(`[relay] ${this.shortUrl} CLOSED ${subId}: ${reason}`);
        } else {
          // The relay acknowledging a CLOSE that parked this sub (it is
          // still tracked, and re-sent or about to be): not the relay
          // dropping it.
          const ack = this.parkAcks.get(subId);
          if (ack && --ack.n <= 0) this.parkAcks.delete(subId);
          if (ack && Date.now() - ack.at < PARK_ACK_WINDOW_MS) break;
        }
        // About a REQ we have closed ourselves since: it is asked again anyway.
        if (this.parked.has(subId)) break;
        const liveThen = this.onWire.get(subId) ?? Infinity;
        this.onWire.delete(subId);
        // "too many subscriptions" is recoverable — the relay is momentarily full.
        // Re-defer the sub (bounded) so it's re-sent when a local slot frees,
        // instead of silently dropping it and letting the 5 s EOSE backstop mask
        // an empty result (the original NIP-29 "messages don't show up" signature).
        // What was live when the REQ went out, without it, is the relay's real
        // cap (some may have been closed since): remember it for this socket, so
        // the retry waits for a slot that exists.
        // MAX_CLOSED_RETRIES bounds it all the same.
        // NIP-42 `auth-required:` (e.g. a kind-1059 REQ sent before AUTH
        // completed — docs/DM_WIRE_CONTRACT.md §7.1). Keep the sub tracked and
        // re-send it after the AUTH OK. Until somebody signs, which may be
        // never, the relay would only refuse it again. Where we do not sign
        // in at all, that is the end of the read for whoever waits for it.
        if (/^auth-required/i.test(reason) && this.subscriptions.has(subId)) {
          this.everChallenged = true;
          this.heldReqs.add(subId);
          if (this.isForeign()) {
            this.handleMessage(["EOSE", subId]);
            break;
          }
          if (this.pendingAuthChallenge || this.authUnderWay()) {
            this.tryAuth();
            break;
          }
          // Nothing to wait for (none came yet, or the relay does not answer
          // our AUTH): the bounded retry below.
        }
        if (/too many subscriptions/i.test(reason) && this.subscriptions.has(subId)) {
          const tries = (this.closedRetries.get(subId) ?? 0) + 1;
          if (tries <= MAX_CLOSED_RETRIES) {
            this.closedRetries.set(subId, tries);
            this.learnedCap = Math.max(1, Math.min(this.cap(), liveThen - 1));
            this.enqueue(subId);
            this.warnIfFirstDeferral();
            // It may take a slot from another of our subs now. Not while more
            // refusals are on their way (we count more than the relay holds).
            // With slots to spare by our count, the relay gets a moment first.
            if (this.slotsUsed() === this.cap()) this.settle();
            else if (this.slotsUsed() < this.cap()) setTimeout(() => this.settle(), RETRYABLE_CLOSED_BASE_MS);
            break; // keep it tracked; settle() re-sends it
          }
          // out of retries → fall through and drop it
        }
        // `rate-limited:` / `error:` (§7.7; checked after the cap case, whose
        // text is `error: too many subscriptions`), or `auth-required:` with
        // nothing left to sign: the REQ was not registered and the
        // relay is asking for it again later, not refusing it. Keep the sub
        // tracked and re-REQ with backoff (bounded); EOSE resets the counter.
        if (
          RETRYABLE_CLOSED_RE.test(reason) &&
          !/too many subscriptions/i.test(reason) && // the cap case above ran out of retries: drop
          this.subscriptions.has(subId)
        ) {
          const tries = (this.closedRetries.get(subId) ?? 0) + 1;
          if (tries <= MAX_RETRYABLE_CLOSED) {
            this.closedRetries.set(subId, tries);
            this.scheduleReqRetry(
              subId,
              Math.min(RETRYABLE_CLOSED_BASE_MS * 2 ** (tries - 1), RETRYABLE_CLOSED_MAX_MS),
            );
            break;
          }
          // out of retries → fall through and drop it
        }
        this.forget(subId);
        break;
      }
      case "AUTH": {
        // NIP-42 auth challenge — sign and respond with kind:22242
        const challenge = msg[1] as string;
        if (!challenge) break;
        // This relay requires AUTH — remember it so future reconnects hold REQs
        // until AUTH completes (avoids the empty-history cold-start race).
        this.everChallenged = true;
        // Cache the challenge so we can replay AUTH if the signer isn't ready yet.
        this.pendingAuthChallenge = challenge;
        this.tryAuth();
        break;
      }
    }
  }

  private setStatus(status: RelayStatus, error?: string): void {
    const prev = this.status;
    this.status = status;
    if (prev !== status) {
      const subCount = this.subscriptions.size;
      if (status === "connected") {
        log.info(`${this.shortUrl} connected (${this.latencyMs}ms, ${subCount} subs to resend)`);
      } else if (status === "error") {
        log.warn(`${this.shortUrl} error${error ? `: ${error}` : ""}`);
      } else if (status === "disconnected") {
        log.info(`${this.shortUrl} disconnected (had ${subCount} subs)`);
      } else {
        log.debug(`${this.shortUrl} → ${status}`);
      }
    }
    this.onStatusChange?.(this.url, status, error);
  }

  private flushQueue(): void {
    const queue = this.messageQueue;
    this.messageQueue = [];
    for (const msg of queue) {
      this.send(msg);
    }
  }

  /** Re-send active subscriptions after reconnect, staggered in batches
   *  to avoid overwhelming relays with concurrent REQs. Respects the relay
   *  subscription cap so the server doesn't reject overflow with CLOSED
   *  (which would permanently delete those subs from this connection). */
  private resubscribe(): void {
    if (this.subscriptions.size === 0) return;
    // By rank, then in the order they were opened (the sort is stable). The
    // server's state is fresh after a reconnect: decide who waits from scratch.
    const ids = [...this.subscriptions.keys()].sort((x, y) => this.rank(x) - this.rank(y));
    this.waiting = ids.splice(this.cap());
    this.parked.clear();
    this.lent.clear();
    this.parkAcks.clear();
    if (this.waiting.length > 0) this.warnIfFirstDeferral();

    const BATCH_SIZE = 5;
    const BATCH_DELAY_MS = 150;

    const ws = this.ws;
    const sendBatch = (batch: string[]) => {
      if (this.ws !== ws || ws?.readyState !== WebSocket.OPEN) return;
      for (const subId of batch) {
        const filters = this.subscriptions.get(subId);
        // Closed, sent or out of its slot since the batches were laid out.
        if (!filters || this.onWire.has(subId) || this.waiting.includes(subId)) continue;
        this.sendReq(subId, filters);
      }
    };
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const batch = ids.slice(i, i + BATCH_SIZE);
      if (i === 0) sendBatch(batch);
      else setTimeout(() => sendBatch(batch), (i / BATCH_SIZE) * BATCH_DELAY_MS);
    }
    // Lookups take their reserved slots now if everything above them filled up.
    this.settle();
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const stormCooldown = this.stormDetector.getCooldown();
    const backoff = computeBackoff(this.reconnectAttempts);
    const delay = Math.max(backoff, stormCooldown);
    this.reconnectAttempts++;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }
}
