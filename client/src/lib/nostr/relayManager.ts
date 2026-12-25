import { EVENT_KINDS, type NostrEvent, type NostrFilter, type UnsignedEvent } from "../../types/nostr";
import type { RelayMode } from "../../types/relay";
import type { RelayEventCallback, RelayEOSECallback, RelayOKCallback, RelayStatusCallback, SubscribeOptions, RelayConfig } from "./types";
import { RelayConnection } from "./relayConnection";
import { StormDetector, type RelayTier } from "./reconnect";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS, RECONNECT, SEARCH_RELAY } from "./constants";
import { normalizeRelayUrl } from "./relayUrl";
import { noteRefusal } from "./publishRefusals";
import type { SubClass } from "./subClass";
import { createLogger, shortRelay } from "../debug/logger";

const log = createLogger("sub");
const relayLog = createLogger("relay");

/** Loopback relays (dev relay, the embedded relay) stay reachable with no
 *  network at all, so their being connected says nothing about the network. */
function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "[::1]" || host === "::1" || host.startsWith("127.");
  } catch {
    return false;
  }
}

/** Dial order when a burst is being spaced out (lower dials first). */
function dialRank(tier: RelayTier, mode: RelayMode): number {
  if (tier === "app") return 0;
  if (tier === "pinned") return mode === "read" ? 2 : 1;
  return 3;
}

/** Kinds the indexer-only relays (purplepag.es / user.kindpag.es) actually serve:
 *  metadata, contacts, relay list. They reject everything else and have strict
 *  concurrent-REQ caps, so we must never send them chat/engagement/note subs. */
const INDEXER_KINDS = new Set([0, 3, 10002]);

const INDEXER_SET = new Set<string>(INDEXER_RELAYS);

/** True if every filter is limited to indexer-served kinds (so it's safe to send
 *  to an indexer relay). A filter with no `kinds` matches everything → not safe.
 *  Exported so layers above (subscriptionManager) can mirror the same strip and
 *  not wait on EOSE from a relay that was never actually subscribed. */
export function isIndexerSafe(filters: NostrFilter[]): boolean {
  return filters.every((f) => f.kinds != null && f.kinds.every((k) => INDEXER_KINDS.has(k)));
}

/** A relay that will not take a wrap now: how long to leave it out for. */
const PEER_RATE_LIMITED_MS = 60_000;
/** Gift wraps whose relay answers are still matched to their recipient. */
const MAX_TRACKED_WRAPS = 500;
/** Open connections to relays that only a post names, for what loads by itself. */
const MAX_HINT_RELAYS = 12;

/** Indexer-relay URL set (frozen — used by callers to mirror the strip). */
export const INDEXER_URL_SET = INDEXER_SET;

let subIdCounter = 0;
function nextSubId(): string {
  return `sub_${++subIdCounter}_${Date.now().toString(36)}`;
}

class RelayManagerImpl {
  private connections = new Map<string, RelayConnection>();
  private stormDetector = new StormDetector();
  private onEventCallbacks = new Map<string, RelayEventCallback>();
  private onEOSECallbacks = new Map<string, RelayEOSECallback>();
  private globalOnOK: RelayOKCallback | null = null;
  private globalOnStatusChange: RelayStatusCallback | null = null;
  /** Fired when a connection is removed via disconnect() so the Redux
   *  connections record can shrink in lockstep (wired in loginFlow). */
  private onRelayRemoved: ((url: string) => void) | null = null;

  /** Normalized URLs of the user's relay list as last applied via
   *  reconcileUserRelays — lets the next reconcile disconnect dropped relays. */
  private userRelayUrls = new Set<string>();
  /** Locally-disabled relays (normalized). Honored by reconcileUserRelays /
   *  connectFromConfig only — raw connect() stays permissive so transient
   *  feature dials (space host, DM recipients, preview, search) keep working. */
  private userDisabled = new Set<string>();

  /** Relays the user or the app chose this session (explicit connect(), a
   *  space host, DM relays). With the platform relay, bootstrap/indexer relays
   *  and the user's relay list they form the set that is never dropped. */
  private pinned = new Set<string>();
  /** Fan-out relays that struck out: not dialed again this session (until the
   *  browser reports `online`, or the relay is explicitly chosen). */
  private sessionDropped = new Set<string>();
  /** Relays dialed for something that loads by itself, oldest first (dialNamed). */
  private hinted = new Set<string>();

  /** Dials waiting their turn while a burst is being spaced out. */
  private dialQueue: RelayConnection[] = [];
  private dialTimer: ReturnType<typeof setTimeout> | null = null;
  private dialBudget: number = RECONNECT.DIAL_BURST;
  private lastDialAt = 0;
  /** Relays whose NIP-11 document has been requested for the current connection. */
  private nip11Requested = new Set<string>();
  /** True inside disconnectAll(): per-relay status/removed callbacks are
   *  skipped (the caller resets its whole view of the relays instead). */
  private tearingDown = false;
  /** Whether any non-loopback relay was connected at the last status change. */
  private hadNetworkEvidence = false;
  /** When the last outside relay went away (null: never had one, or one is up). */
  private networkLostAt: number | null = null;
  /** When noteNetworkEvidence last ran a restore. */
  private lastEvidenceRestoreAt = 0;

  constructor() {
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("online", () => this.handleNetworkRestored());
    }
  }

  /** Canonical connection key: normalized URL (trailing slash stripped) so
   *  `wss://x/` and `wss://x` share one socket. Falls back to the raw string
   *  for unparseable input. */
  private key(url: string): string {
    return normalizeRelayUrl(url) ?? url;
  }

  /** Transient one-shot status listeners used by waitForConnection /
   *  connectToBootstrapAndWait. Additive (a Set) so concurrent waiters — e.g.
   *  two logins racing, or an account switch — don't clobber each other's
   *  callback the way overwriting a single field did. */
  private statusWaiters = new Set<RelayStatusCallback>();

  /** Tracks active subscriptions that targeted specific relay URLs.
   *  When a relay connects for the first time, pending subs are forwarded to it. */
  private pendingSubscriptions = new Map<string, {
    filters: NostrFilter[];
    intendedUrls: string[];
    /** No-URL "broadcast" sub: forward to every read relay that connects later
     *  (not just relays connected at subscribe time) — see #24. */
    broadcast?: boolean;
    /** A broadcast that only goes to the relays of getOwnReadRelays. */
    own?: boolean;
    /** Whether this sub is allowed to target indexer-only relays. */
    indexerSafe?: boolean;
    /** Who gets a slot first on a full relay (see SubClass). */
    priority?: SubClass;
  }>();

  /** Per-event-id callbacks for publish confirmation. More than one while the
   *  same event goes to further relays before the first have all answered. */
  private publishOKCallbacks = new Map<string, Set<PublishOKCallback>>();

  /** Relays we must NOT auto-answer NIP-42 AUTH for (AUTH-privacy). Connecting to
   *  a relay and signing its challenge reveals the user's pubkey; for relays the
   *  user hasn't opted into (e.g. an arbitrary relay dialed while *previewing* a
   *  group to import) we suppress AUTH until they actually join. */
  private authSuppressed = new Set<string>();

  /** Relays dialed only to hand a gift wrap to a recipient's kind-10050 inbox
   *  (AUTH-privacy, docs/DM_WIRE_CONTRACT.md §1). The wrap is signed by an
   *  ephemeral key, so a kind 22242 signed by the identity key would be the one
   *  frame on that socket naming the sender — to a relay the *recipient* chose.
   *  Never answer AUTH there (isForeign), and keep the socket out of the
   *  read/write pools so no broadcast REQ (`authors=[me]`) and no untargeted
   *  publish reaches it either. A later pinRelay() or plain connect() for the
   *  same URL (user relay list, space host, group import) lifts the
   *  restriction: the user chose it after all. */
  private peerOnly = new Set<string>();

  /** Relays that asked for NIP-42 AUTH this session. A new connection to one
   *  holds its first REQs for the AUTH, which a relay we never met cannot. */
  private authRelays = new Set<string>();

  /** Relays the person was asked to sign in to, without success → whether they
   *  said no (quiet until they change their mind, see signIn) or did not answer
   *  (quiet until the next connection). */
  private signInRefused = new Map<string, boolean>();
  /** Sign-in questions put to the signer so far, and per relay the last one that
   *  was approved. A prompt can outlive the connection it was made for, and a
   *  no to one from before the last yes says nothing. */
  private questions = 0;
  private approved = new Map<string, number>();

  /** Recent gift wraps we published: event id → recipient (oldest first). */
  private wrapRecipients = new Map<string, string>();
  /** Relays that refused a gift wrap → until when they are left out. The key is
   *  `relay recipient`, or the relay alone for a rate limit. */
  private wrapRefusals = new Map<string, number>();

  /** Runs only while there are fan-out connections (see closeIdle). */
  private idleTimer?: ReturnType<typeof setInterval>;

  /** Relays that have reached "connected" at least once this session — lets us
   *  tell a reconnect apart from a first connect. */
  private everConnected = new Set<string>();
  /** Listeners fired when a relay reconnects (connected after a prior connect). */
  private reconnectListeners = new Set<(relayUrl: string) => void>();

  setGlobalCallbacks(cbs: {
    onOK?: RelayOKCallback;
    onStatusChange?: RelayStatusCallback;
    onRelayRemoved?: (url: string) => void;
  }) {
    if (cbs.onOK) this.globalOnOK = cbs.onOK;
    if (cbs.onStatusChange) this.globalOnStatusChange = cbs.onStatusChange;
    if (cbs.onRelayRemoved) this.onRelayRemoved = cbs.onRelayRemoved;
  }

  /** Register a listener fired when a relay reconnects (reaches "connected"
   *  after a previous connect this session). Returns an unsubscribe fn.
   *  Additive so multiple subsystems can listen without clobbering. */
  onReconnect(cb: (relayUrl: string) => void): () => void {
    this.reconnectListeners.add(cb);
    return () => this.reconnectListeners.delete(cb);
  }

  /** Dial a relay (or return the existing connection — the requested mode is
   *  ignored for an existing connection; use reconcileUserRelays to change
   *  modes). Deliberately permissive: does NOT honor the user-disabled set, so
   *  transient feature dials (space host relays, DM recipients, group preview,
   *  search) always work. User-list-driven connects go through
   *  reconcileUserRelays / connectFromConfig, which do honor it.
   *
   *  A plain connect() marks the relay as chosen: it is retried forever (with
   *  capped backoff) and never dropped, and calling it again while the relay
   *  backs off dials at once (at most every RECONNECT.KICK_INTERVAL per
   *  relay). Pass `transient` for a relay dialed
   *  only because someone else's data points at it (outbox fan-out, search):
   *  after RECONNECT.STRIKE_LIMIT failed connects it is dropped for the session. */
  connect(url: string, mode: RelayMode = "read+write", opts: { transient?: boolean } = {}): RelayConnection {
    const k = this.key(url);
    if (!opts.transient) this.pinRelay(k);
    const existing = this.connections.get(k);
    if (existing) {
      existing.lastUsedAt = Date.now();
      if (existing.isIdle()) {
        this.enqueueDial(existing);
      } else if (!opts.transient) {
        // The app wants a chosen relay that is waiting out its backoff — e.g.
        // the user is sending to a space whose host just came back. Dial now
        // instead of making the send wait for the retry timer; rate-limited
        // per relay inside kick(). A transient caller never shortens a backoff.
        existing.kick();
      }
      return existing;
    }

    const conn = new RelayConnection(k, mode, this.stormDetector);
    conn.setCallbacks({
      onEvent: (subId, event, relayUrl, live) => {
        // Route to the specific subscription callback
        const cb = this.onEventCallbacks.get(subId);
        if (cb) {
          cb(event, relayUrl, live);
        }
      },
      onEOSE: (subId, relayUrl, answer) => {
        this.onEOSECallbacks.get(subId)?.(subId, relayUrl, answer);
      },
      onOK: (eventId, success, message, relayUrl) => {
        this.globalOnOK?.(eventId, success, message, relayUrl);
        this.publishOKCallbacks.get(eventId)?.forEach((cb) => cb(relayUrl, success, message));
        if (!success) {
          this.noteWrapRefusal(eventId, relayUrl, message);
          noteRefusal(eventId, message, relayUrl);
        }
      },
      onStatusChange: (relayUrl, status, error) => {
        if (this.tearingDown) return;
        this.globalOnStatusChange?.(relayUrl, status, error);
        for (const waiter of this.statusWaiters) waiter(relayUrl, status, error);
        if (status === "connected") {
          if (this.signInRefused.get(relayUrl) === false) this.signInRefused.delete(relayUrl);
          const isReconnect = this.everConnected.has(relayUrl);
          this.everConnected.add(relayUrl);
          this.forwardPendingSubscriptions(relayUrl, conn);
          // Fire reconnect listeners only on a genuine reconnect, not the first
          // connect (avoids needless bg-sub rebuilds during cold start).
          if (isReconnect) {
            for (const cb of this.reconnectListeners) cb(relayUrl);
          }
        }
        this.noteNetworkEvidence();
      },
      getTier: () => this.tierOf(k),
      onStrikeOut: () => this.handleStrikeOut(k),
      // AUTH-privacy: never reveal the user's pubkey to a relay they haven't
      // opted into (somebody else's data names it, or we dialed it just to
      // preview a group for import), or have refused to sign in to.
      mayAuth: () => !this.authSuppressed.has(k) && !this.isForeign(k) && !this.signInRefused.has(k),
      isForeign: () => !this.authSuppressed.has(k) && this.isForeign(k),
      onAuth: async (challenge: string, relayUrl: string): Promise<NostrEvent | null> => {
        this.authRelays.add(relayUrl);
        // Lazy imports to avoid circular dependency
        const { getSigner } = await import("./loginFlow");
        const { store } = await import("../../store");
        const signer = getSigner();
        const pubkey = store.getState().identity.pubkey;
        // Silent: this is the expected state pre-login; replayAuth retries
        // once login completes.
        if (!signer || !pubkey) return null;
        const unsigned: UnsignedEvent = {
          pubkey,
          created_at: Math.floor(Date.now() / 1000),
          kind: 22242,
          tags: [
            ["relay", relayUrl],
            ["challenge", challenge],
          ],
          content: "",
        };
        const question = ++this.questions;
        try {
          const signed = await signer.signEvent(unsigned);
          this.signInRefused.delete(relayUrl);
          this.approved.set(relayUrl, question);
          return signed;
        } catch (err) {
          // Set by nip46Signer for a bunker that has not said no.
          const why = (err as Error | undefined)?.name;
          // Nobody was asked, so the connection tries again later.
          if (why === "SignerUnreachable") throw err;
          console.warn(`[auth] signEvent failed for ${relayUrl}`, err);
          // About another account, or a leftover prompt: a newer one was approved.
          if (getSigner() !== signer || question < (this.approved.get(relayUrl) ?? 0)) return null;
          const declined = why !== "SignerSilent";
          this.signInRefused.set(relayUrl, declined);
          // A new connection costs no signature any more: may close when idle.
          if (declined) this.authRelays.delete(relayUrl);
          return null;
        }
      },
    });
    if (this.authRelays.has(k)) conn.expectAuth();
    this.connections.set(k, conn);
    this.enqueueDial(conn);
    if (!this.idleTimer && this.tierOf(k) === "transient") {
      this.idleTimer = setInterval(() => this.closeIdle(), RECONNECT.IDLE_SWEEP_EVERY);
    }
    return conn;
  }

  /** Mark a relay as chosen without dialing it or changing its mode: a space
   *  host (or mirror) the app subscribes to is the user's choice, so it must
   *  keep being retried and never be dropped as a dead fan-out target. Lifts a
   *  session drop. If only somebody else's data named it until now, a challenge
   *  it already sent is answered. */
  pinRelay(url: string): void {
    const k = this.key(url);
    const wasForeign = this.isForeign(k);
    this.pinned.add(k);
    this.sessionDropped.delete(k);
    this.peerOnly.delete(k);
    if (wasForeign) this.connections.get(k)?.tryAuth();
  }

  /** Only somebody else's data names this relay: an author's write relays, a
   *  hint in a post, a poll's relays, a recipient's inbox. We do not sign in
   *  there, which would tell the relay who is reading, and nobody is asked. A
   *  read that it keeps back for that ends at once, and empty. A relay that was
   *  the person's own stays so for the session (see disconnect). */
  private isForeign(k: string): boolean {
    return this.peerOnly.has(k) || (this.tierOf(k) === "transient" && k !== SEARCH_RELAY);
  }

  /** True while `url` is a struck-out fan-out relay that will not be dialed
   *  again this session. Layers above mirror this so they do not wait on EOSE
   *  from a relay that was never asked. */
  isSessionDropped(url: string): boolean {
    return this.sessionDropped.has(this.key(url));
  }

  /** How hard the client holds on to `k` (a normalized URL). */
  private tierOf(k: string): RelayTier {
    if (k === this.key(APP_RELAY)) return "app";
    if (this.pinned.has(k) || this.userRelayUrls.has(k)) return "pinned";
    if (BOOTSTRAP_RELAYS.some((b) => this.key(b) === k) || INDEXER_SET.has(k)) return "pinned";
    return "transient";
  }

  // ── Dial scheduling ─────────────────────────────────────────────────
  // A login or account switch asks for every relay at once. The first few
  // dials go out immediately (the platform relay always does); the rest are
  // spaced a few tens of ms apart in priority order — write-capable chosen
  // relays, then read-only ones, then fan-out targets — so the sockets, their
  // NIP-11 fetches and the status updates they trigger do not all land in the
  // same main-thread task as the first render of the new session.

  private enqueueDial(conn: RelayConnection): void {
    // Up, on its way, or waiting out its backoff: nothing to dial.
    if (!conn.isIdle()) return;
    const tier = this.tierOf(conn.url);
    const now = Date.now();
    if (this.dialQueue.length === 0 && now - this.lastDialAt >= RECONNECT.DIAL_SPACING * RECONNECT.DIAL_BURST) {
      this.dialBudget = RECONNECT.DIAL_BURST; // idle long enough: a fresh burst
    }
    if (tier === "app") {
      this.dialNow(conn);
      return;
    }
    if (this.dialQueue.length === 0 && this.dialBudget > 0) {
      this.dialBudget--;
      this.dialNow(conn);
      return;
    }
    if (!this.dialQueue.includes(conn)) this.dialQueue.push(conn);
    if (!this.dialTimer) {
      const wait = Math.max(0, this.lastDialAt + RECONNECT.DIAL_SPACING - now);
      this.dialTimer = setTimeout(() => this.drainDialQueue(), wait);
    }
  }

  private drainDialQueue(): void {
    this.dialTimer = null;
    // Rank at dial time: a relay can be promoted (pinned) while it waits.
    let best = -1;
    let bestRank = Infinity;
    for (let i = 0; i < this.dialQueue.length; i++) {
      const c = this.dialQueue[i];
      const rank = dialRank(this.tierOf(c.url), c.mode);
      if (rank < bestRank) {
        best = i;
        bestRank = rank;
      }
    }
    if (best === -1) return;
    const [conn] = this.dialQueue.splice(best, 1);
    // Skip a connection that was removed (or replaced) while it waited.
    if (this.connections.get(conn.url) === conn) this.dialNow(conn);
    if (this.dialQueue.length > 0) {
      this.dialTimer = setTimeout(() => this.drainDialQueue(), RECONNECT.DIAL_SPACING);
    }
  }

  private dialNow(conn: RelayConnection): void {
    this.lastDialAt = Date.now();
    if (!this.nip11Requested.has(conn.url)) {
      this.nip11Requested.add(conn.url);
      // Fetch NIP-11 relay info to learn subscription limits (non-blocking)
      void this.fetchNip11(conn.url, conn);
    }
    conn.connect();
  }

  private resetDialQueue(): void {
    if (this.dialTimer) clearTimeout(this.dialTimer);
    this.dialTimer = null;
    this.dialQueue = [];
    this.dialBudget = RECONNECT.DIAL_BURST;
    this.lastDialAt = 0;
  }

  // ── Dead relays ─────────────────────────────────────────────────────

  /** Any non-loopback relay connected, i.e. proof the network itself works. */
  private hasNetworkEvidence(exceptUrl?: string): boolean {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
    for (const c of this.connections.values()) {
      if (c.url !== exceptUrl && c.getStatus() === "connected" && !isLoopback(c.url)) return true;
    }
    return false;
  }

  /** A fan-out relay failed STRIKE_LIMIT connects in a row. Drop it for the
   *  session — unless nothing else is connected either, in which case the
   *  network is down and the failures say nothing about this relay. Returns
   *  true if the connection was dropped. */
  private handleStrikeOut(k: string): boolean {
    if (this.tierOf(k) !== "transient") return false;
    if (!this.hasNetworkEvidence(k)) return false;
    const conn = this.connections.get(k);
    if (!conn) return false;
    relayLog.info(`${shortRelay(k)} unreachable, not dialing it again this session`);
    this.sessionDropped.add(k);
    this.drop(k, conn);
    return true;
  }

  /** Close a fan-out connection for good. The subscriptions it never answered
   *  get their end-of-stored-events now: it will not come, and an EOSE quorum
   *  must not sit out its timeout for it. One it already sent EOSE for must
   *  not get a second, made-up one. */
  private drop(k: string, conn: RelayConnection): void {
    const unanswered = conn.getUnansweredSubscriptionIds();
    this.disconnect(k);
    for (const subId of unanswered) this.onEOSECallbacks.get(subId)?.(subId, k);
  }

  // ── Idle fan-out relays ─────────────────────────────────────────────

  /** Close the relays nobody chose (outbox, search, a peer's inbox) once
   *  nothing has asked for them by name for a while. A chosen relay is never
   *  touched, and one still holding an unsent event is left to the strike-out.
   *  With `only`, that relay alone, and without the wait.
   *
   *  The search relay stays open too once we have signed in to it: every new
   *  connection costs a signature, which a browser extension asks the person
   *  for each time.
   *
   *  A subscription that goes to every read relay does not keep one open: it
   *  rides along on whatever is connected. Nor does a lookup once it is over
   *  (profile lookups name every connected relay). */
  private closeIdle(only?: string): void {
    const now = Date.now();
    for (const [k, conn] of [...this.connections]) {
      if ((only && k !== only) || this.tierOf(k) !== "transient") continue;
      if (this.authRelays.has(k) && !this.peerOnly.has(k)) continue;
      const users = [...this.pendingSubscriptions.values()].filter((p) => p.intendedUrls.includes(k));
      const unsent = conn.hasUnsent();
      if (unsent || users.some((p) => p.priority !== "lookup")) conn.lastUsedAt = now;
      if (unsent || users.length > 0) continue;
      const wait = this.peerOnly.has(k) ? RECONNECT.PEER_IDLE_CLOSE_AFTER : RECONNECT.IDLE_CLOSE_AFTER;
      if (only || now - conn.lastUsedAt >= wait) this.drop(k, conn);
    }
    if (![...this.connections.keys()].some((k) => this.tierOf(k) === "transient")) this.stopIdleTimer();
  }

  private stopIdleTimer(): void {
    clearInterval(this.idleTimer);
    this.idleTimer = undefined;
  }

  /** The caller is done with a relay it dialed as `transient` (a preview was
   *  closed): hang up now unless the relay was chosen, or something else still
   *  needs it. */
  release(url: string): void {
    this.closeIdle(this.key(url));
  }

  // ── Relays that refuse gift wraps ───────────────────────────────────

  /** Remember who a gift wrap is for, so that a refusal can be matched to them. */
  private trackWrap(event: NostrEvent): void {
    if (event.kind !== EVENT_KINDS.GIFT_WRAP) return;
    const to = event.tags.find((t) => t[0] === "p")?.[1];
    if (!to) return;
    this.wrapRecipients.set(event.id, to);
    if (this.wrapRecipients.size > MAX_TRACKED_WRAPS) {
      this.wrapRecipients.delete(this.wrapRecipients.keys().next().value!);
    }
  }

  private noteWrapRefusal(eventId: string, k: string, message: string): void {
    const to = this.wrapRecipients.get(eventId);
    if (!to) return;
    if (/^rate-limited\s*:/i.test(message)) this.wrapRefusals.set(k, Date.now() + PEER_RATE_LIMITED_MS);
    // Only on a relay we do not sign in to: on one of ours, `auth-required`
    // means the AUTH is still under way.
    else if (this.isForeign(k) && /^(auth-required|blocked|restricted|pow)\s*:/i.test(message)) this.wrapRefusals.set(`${k} ${to}`, Infinity);
  }

  /** True while there is no point in sending `recipient`'s gift wraps to this
   *  relay: it refused one in a way that will repeat. Kept for the session,
   *  one minute for `rate-limited:`. */
  refusesWraps(url: string, recipient: string): boolean {
    const k = this.key(url);
    return [k, `${k} ${recipient}`].some((key) => (this.wrapRefusals.get(key) ?? 0) > Date.now());
  }

  /** Track whether the network has come back without the browser saying so
   *  (wake from sleep, VPN flap): an outside relay connecting after none had
   *  been connected for NETWORK_DOWN_MIN clears every other relay's backoff,
   *  at most once per RESTORE_MIN_INTERVAL. A single relay that drops and is
   *  back a second later is that relay flapping, not the network returning;
   *  treating every such flap as a restore redialed every dead relay again. */
  private noteNetworkEvidence(): void {
    const has = this.hasNetworkEvidence();
    const had = this.hadNetworkEvidence;
    this.hadNetworkEvidence = has;
    const now = Date.now();
    if (had && !has) {
      this.networkLostAt = now;
      return;
    }
    if (!has || had) return;
    const lostAt = this.networkLostAt;
    this.networkLostAt = null;
    if (lostAt === null) return; // first outside relay of the session: nothing to restore
    if (now - lostAt < RECONNECT.NETWORK_DOWN_MIN) return;
    if (now - this.lastEvidenceRestoreAt < RECONNECT.RESTORE_MIN_INTERVAL) return;
    this.lastEvidenceRestoreAt = now;
    this.handleNetworkRestored();
  }

  /** The network is back (browser `online`, or a relay just connected after
   *  none were): forget strikes, redial what was backing off — in the usual
   *  priority order — and give dropped fan-out relays another chance where a
   *  live subscription still wants them. Connected sockets are left alone. */
  private handleNetworkRestored(): void {
    const dropped = new Set(this.sessionDropped);
    this.sessionDropped.clear();
    for (const conn of this.connections.values()) {
      if (conn.resetBackoff()) this.enqueueDial(conn);
    }
    if (dropped.size === 0) return;
    for (const { intendedUrls, priority } of this.pendingSubscriptions.values()) {
      for (const url of intendedUrls) {
        if (dropped.has(url) && !this.connections.has(url)) this.dialNamed(url, priority);
      }
    }
  }

  /** Dial a relay because a subscription names it. Not a relay anyone chose
   *  (unless tierOf says otherwise): if it turns out to be dead it is dropped
   *  for the session, not retried forever. Embeds and the votes of a poll load
   *  by themselves for everybody who sees the post, so all of them together
   *  keep MAX_HINT_RELAYS open. One that nothing uses any more makes room;
   *  with none, nothing is dialed. */
  private dialNamed(url: string, priority?: SubClass): RelayConnection | undefined {
    if (priority !== "view" && priority !== "page" && this.tierOf(url) === "transient") {
      const open = [...this.hinted].filter((k) => this.tierOf(k) === "transient");
      let room = MAX_HINT_RELAYS - open.length;
      for (const k of open) {
        if (room > 0) break;
        this.closeIdle(k);
        if (!this.hinted.has(k)) room++;
      }
      if (room <= 0) return undefined;
      this.hinted.add(url);
    }
    return this.connect(url, "read", { transient: true });
  }

  /** Dial a relay only because a DM recipient's kind-10050 list names it
   *  (docs/DM_WIRE_CONTRACT.md §1), or a poll for its votes. Unlike connect(),
   *  the socket never answers NIP-42 AUTH as the user and joins neither the
   *  read nor the write pool: only explicitly targeted frames (the wrap, the
   *  vote) go there. Relays the user or the app already chose — an existing
   *  connection, the platform relay (it needs AUTH for self-wrap detection,
   *  §7.3), bootstrap and NIP-65 relays — are dialed like connect(), since they
   *  carry the user's signed events anyway. Callers that know further
   *  user-chosen relays (the own 10050 list, a space's) route those through
   *  connect() themselves. */
  connectPeer(url: string): RelayConnection {
    const k = this.key(url);
    const existing = this.connections.get(k);
    if (existing) {
      existing.lastUsedAt = Date.now();
      this.enqueueDial(existing);
      return existing;
    }
    const chosen =
      k === this.key(APP_RELAY) ||
      BOOTSTRAP_RELAYS.some((b) => this.key(b) === k) ||
      this.userRelayUrls.has(k);
    if (chosen) return this.connect(url);
    this.peerOnly.add(k);
    // A DM send is the user's own action: a peer relay that struck out earlier
    // gets a fresh (bounded) set of attempts for it.
    this.sessionDropped.delete(k);
    return this.connect(url, "write", { transient: true });
  }

  /** True while `url` is held only for a peer's inbox (see connectPeer). */
  isPeerOnly(url: string): boolean {
    return this.peerOnly.has(this.key(url));
  }

  disconnect(url: string): void {
    const k = this.key(url);
    const conn = this.connections.get(k);
    if (conn) {
      conn.disconnect();
      this.connections.delete(k);
      this.hinted.delete(k);
      this.peerOnly.delete(k);
      // `pinned` is kept: once chosen, a relay stays chosen for the session.
      this.nip11Requested.delete(k);
      this.dialQueue = this.dialQueue.filter((c) => c !== conn);
      // Forget the connect history so a future re-add counts as a first
      // connect, not a "reconnect" (no needless publishOutbox replay).
      this.everConnected.delete(k);
      if (!this.tearingDown) this.onRelayRemoved?.(k);
    }
  }

  /** Tear every connection down (logout, account switch). Per-relay status and
   *  removed callbacks are NOT fired: with dozens of relays that was two store
   *  updates per relay in one task. The caller clears its own record of the
   *  relays in one step instead. */
  disconnectAll(): void {
    this.tearingDown = true;
    try {
      for (const [url] of this.connections) {
        this.disconnect(url);
      }
    } finally {
      this.tearingDown = false;
    }
    this.resetDialQueue();
    this.stopIdleTimer();
    this.authRelays.clear();
    this.signInRefused.clear();
    this.approved.clear();
    this.wrapRecipients.clear();
    this.wrapRefusals.clear();
    this.stormDetector.reset();
    this.pinned.clear();
    this.sessionDropped.clear();
    this.nip11Requested.clear();
    this.hadNetworkEvidence = false;
    this.networkLostAt = null;
    this.lastEvidenceRestoreAt = 0;
    this.pendingSubscriptions.clear();
    this.publishOKCallbacks.clear();
    this.everConnected.clear();
    // #80: also clear the per-sub callback maps + the AUTH-suppress set so this
    // is self-sufficient. Raw relayManager.subscribe() session subs
    // (followers / user-data / DM gift-wrap) never go through
    // subscriptionManager.closeAll(), so without this their onEvent/onEOSE
    // callbacks (and stale authSuppressed entries) accumulate across
    // login → logout → login cycles.
    this.onEventCallbacks.clear();
    this.onEOSECallbacks.clear();
    this.authSuppressed.clear();
    this.peerOnly.clear();
    // User relay config is per-account — clear it so an account switch starts
    // clean (the next login reloads its own list + disabled set).
    this.userRelayUrls.clear();
    this.userDisabled.clear();
  }

  /** Publish an event to write relays. Returns the number of relays it was sent to. */
  publish(
    event: NostrEvent,
    targets?: string[],
  ): number {
    this.trackWrap(event);
    const relays = targets
      ? targets
          .map((url) => this.connections.get(this.key(url)))
          .filter((c): c is RelayConnection => !!c)
      : this.getWriteRelays();

    for (const conn of relays) {
      conn.publish(event);
    }
    return relays.length;
  }

  subscribe(opts: SubscribeOptions): string {
    const subId = nextSubId();
    const { filters, relayUrls, own, onEvent, onEOSE } = opts;
    const priority = opts.priority;

    this.onEventCallbacks.set(subId, onEvent);
    if (onEOSE) {
      this.onEOSECallbacks.set(subId, onEOSE);
    }

    // Indexer-only relays serve just kind:0/3/10002 and cap concurrent REQs hard.
    // Drop them from any subscription carrying other kinds — otherwise engagement
    // (kind 7/6/1), chat, and note subs flood them with "too many concurrent REQs"
    // and they reject the profile queries too. This guard applies even when a caller
    // explicitly targets PROFILE_RELAYS (e.g. NoteCard's reaction sub).
    const indexerSafe = isIndexerSafe(filters);

    if (relayUrls) {
      const normalized = [...new Set(relayUrls.map((u) => this.key(u)))];
      const urls = indexerSafe ? normalized : normalized.filter((u) => !INDEXER_SET.has(u));
      // Track intended URLs so deferred relays get the subscription when they connect
      this.pendingSubscriptions.set(subId, { filters, intendedUrls: urls, priority });

      const notConnected: string[] = [];
      for (const url of urls) {
        let conn = this.connections.get(url);
        if (!conn && this.sessionDropped.has(url)) {
          // A fan-out relay that already struck out this session: not dialed again.
          notConnected.push(`${shortRelay(url)}:dropped`);
          continue;
        }
        if (!conn) {
          // The relay was targeted but never dialed. This is the bug behind
          // profiles stuck as hashes: PROFILE_RELAYS includes indexer-only relays
          // (purplepag.es / user.kindpag.es) that nothing else connects, so kind:0
          // REQs had nowhere to go. Dial it read-only now; forwardPendingSubscriptions
          // (re)sends the REQ once the socket opens.
          conn = this.dialNamed(url, priority);
        }
        if (!conn) {
          notConnected.push(`${shortRelay(url)}:no room`);
          // Nobody waits for it. Later, when the caller has the id.
          queueMicrotask(() => this.onEOSECallbacks.get(subId)?.(subId, url));
          continue;
        }
        if (priority !== "lookup") conn.lastUsedAt = Date.now();
        conn.subscribe(subId, filters, { priority }); // queues internally until WS opens
        if (conn.getStatus() !== "connected") notConnected.push(`${shortRelay(url)}:${conn.getStatus()}`);
      }
      log.debug(`${subId} → ${urls.length} relays`, { filters, notConnected });
    } else {
      // No specific URLs: send to all current read relays (minus indexers unless
      // safe). Record it as a BROADCAST pending sub so a read relay that connects
      // LATER (cold start, where most read relays open after the first feed/DM
      // subs are created) still receives this REQ — previously it only ever
      // reached relays already connected at subscribe time (#24).
      this.pendingSubscriptions.set(subId, { filters, intendedUrls: [], broadcast: true, own, indexerSafe, priority });
      const reads = this.getReadRelays().filter((c) => (indexerSafe || !INDEXER_SET.has(c.url)) && (!own || this.isOwnReadRelay(c)));
      for (const conn of reads) {
        // A relay closed as idle counts as "nothing older here": not while the
        // page is being answered.
        if (priority === "page") conn.lastUsedAt = Date.now();
        conn.subscribe(subId, filters, { priority });
      }
      log.debug(`${subId} → broadcast to ${reads.length} read relays`, { filters });
    }

    return subId;
  }

  /** NIP-77 reconciliation against one relay (null = unsupported / not connected). */
  negentropySync(
    url: string,
    filter: NostrFilter,
    items: Array<{ id: string; created_at: number }>,
  ): Promise<{ need: string[]; have: string[] } | null> {
    const conn = this.connections.get(this.key(url));
    if (!conn || conn.getStatus() !== "connected") return Promise.resolve(null);
    return conn.negentropySync(filter, items);
  }

  /** Where a subscription stands: how many relays track it and on how many its
   *  REQ has actually gone out (`sentUrls`, by connection key). `sent === 0`
   *  means it never left the client (no relay connected, or every relay's cap
   *  was full). */
  getSubscriptionDelivery(subId: string): { relays: number; sent: number; sentUrls: string[] } {
    let relays = 0;
    const sentUrls: string[] = [];
    for (const [url, conn] of this.connections) {
      if (!conn.hasSubscription(subId)) continue;
      relays++;
      if (conn.wasReqSent(subId)) sentUrls.push(url);
    }
    return { relays, sent: sentUrls.length, sentUrls };
  }

  /** Does this relay hold the subscription right now? An EOSE for one that it
   *  does not hold is our own, so that nobody waits for it. */
  isReqOpen(url: string, subId: string): boolean {
    return this.connections.get(this.key(url))?.isReqOpen(subId) ?? false;
  }

  closeSubscription(subId: string): void {
    this.onEventCallbacks.delete(subId);
    this.onEOSECallbacks.delete(subId);
    this.pendingSubscriptions.delete(subId);
    for (const conn of this.connections.values()) {
      if (conn.hasSubscription(subId)) {
        conn.closeSubscription(subId);
      }
    }
  }

  /** Connected write relays — never a peer-only socket (connectPeer). */
  getWriteRelays(): RelayConnection[] {
    return [...this.connections.values()].filter(
      (c) =>
        (c.mode === "write" || c.mode === "read+write") &&
        c.getStatus() === "connected" &&
        !this.peerOnly.has(c.url),
    );
  }

  /** Connected read relays — never a peer-only socket (connectPeer). */
  getReadRelays(): RelayConnection[] {
    return [...this.connections.values()].filter(
      (c) =>
        (c.mode === "read" || c.mode === "read+write") &&
        c.getStatus() === "connected" &&
        !this.peerOnly.has(c.url),
    );
  }

  /** The relays a feed is read from: chosen by the person or the app, connected
   *  or not. Somebody else's data can bring in a relay for a profile or an
   *  embed, and that one is not told who the person follows. */
  getOwnReadRelays(): string[] {
    return [...this.connections.values()].filter((c) => this.isOwnReadRelay(c)).map((c) => c.url);
  }

  private isOwnReadRelay({ url, mode }: RelayConnection): boolean {
    return mode !== "write" && !this.peerOnly.has(url) && !INDEXER_SET.has(url) && this.tierOf(url) !== "transient";
  }

  getAllConnections(): Map<string, RelayConnection> {
    return this.connections;
  }

  connectToBootstrap(): void {
    for (const url of BOOTSTRAP_RELAYS) {
      this.connect(url, "read+write");
    }
  }

  /** Re-attempt NIP-42 AUTH on every connection that has a pending challenge.
   *  Called after the user's signer/pubkey becomes available, to recover from
   *  the race where a relay sent its AUTH challenge before login completed. */
  replayAuth(): void {
    for (const conn of this.connections.values()) {
      conn.tryAuth();
    }
  }

  /** Suppress NIP-42 AUTH for a relay the user hasn't opted into — e.g. one
   *  dialed only to preview a group before importing it (AUTH-privacy). */
  suppressAuth(url: string): void {
    this.authSuppressed.add(this.key(url));
  }

  /** End a suppressAuth. If the person wants to be known there (they join the
   *  group), use signIn. */
  allowAuth(url: string): void {
    this.authSuppressed.delete(this.key(url));
  }

  /** The person wants to be signed in to this relay, which makes it one of
   *  theirs: ask their signer, now or at the relay's next challenge, even if
   *  they declined before. */
  signIn(url: string): void {
    const k = this.key(url);
    this.allowAuth(k);
    this.signInRefused.delete(k);
    this.pinRelay(k);
    this.connections.get(k)?.tryAuth(true);
  }

  /** True while the person has declined, or not answered, this relay's sign-in. */
  isSignInRefused(url: string): boolean {
    return this.signInRefused.has(this.key(url));
  }

  isConnected(url: string): boolean {
    return this.connections.get(this.key(url))?.getStatus() === "connected";
  }

  /** Wait for a specific relay to reach 'connected' status */
  waitForConnection(url: string, timeout = 10_000): Promise<boolean> {
    const k = this.key(url);
    const conn = this.connections.get(k);
    if (!conn) return Promise.resolve(false);
    if (conn.getStatus() === "connected") return Promise.resolve(true);

    return new Promise((resolve) => {
      const done = (val: boolean) => {
        clearTimeout(timer);
        this.statusWaiters.delete(waiter);
        resolve(val);
      };
      const timer = setTimeout(() => done(false), timeout);
      const waiter: RelayStatusCallback = (relayUrl, status) => {
        if (relayUrl === k && status === "connected") done(true);
      };
      this.statusWaiters.add(waiter);
    });
  }

  /** Connect to bootstrap relays and wait until at least one is connected */
  async connectToBootstrapAndWait(timeout = 10_000): Promise<void> {
    this.connectToBootstrap();

    // Check if any are already connected
    for (const url of BOOTSTRAP_RELAYS) {
      const conn = this.connections.get(url);
      if (conn?.getStatus() === "connected") return;
    }

    // Wait for any one to connect
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.statusWaiters.delete(waiter);
        resolve();
      };
      // Resolve even on timeout -- subscriptions will queue in messageQueue
      const timer = setTimeout(done, timeout);
      const waiter: RelayStatusCallback = (relayUrl, status) => {
        if (status === "connected" && BOOTSTRAP_RELAYS.includes(relayUrl)) done();
      };
      this.statusWaiters.add(waiter);
    });
  }

  connectFromConfig(configs: RelayConfig[]): void {
    for (const cfg of configs) {
      // Honor the local disable list for config-driven connects (transient
      // feature dials use connect() directly and stay permissive).
      if (this.userDisabled.has(this.key(cfg.url))) continue;
      this.connect(cfg.url, cfg.mode);
    }
  }

  /** Replace the set of locally-disabled relays (normalized). No side effects —
   *  callers decide whether to disconnect (setRelayDisabled in relayListEdit.ts). */
  setUserDisabledRelays(urls: string[]): void {
    this.userDisabled = new Set(urls.map((u) => this.key(u)));
  }

  /** Reconcile live connections with the user's relay list (NIP-65):
   *  - connects new entries (skipping locally-disabled ones)
   *  - recreates connections whose mode changed (pendingSubscriptions
   *    forwarding re-sends subs on reconnect)
   *  - only reads from the bootstrap relays that a non-empty list leaves out.
   *    They stay connected: one may still have to say that it has a newer
   *    list, and the inbox asks them for messages.
   *  - disconnects any other relay dropped since the previous reconcile
   *
   *  APP_RELAY is sticky: it is the platform relay (space host chat, DM relays,
   *  profile lookups, NIP-29 group metadata) that most features hinge on, so it
   *  is never pruned, dropped, or recreated-on-mode-change here regardless of
   *  whether the user's published NIP-65 list happens to include it. It used to
   *  be churned on every kind:10002 reconcile, and the relay then re-flooded its
   *  100-sub cap on each reconnect ("subscription cap reached" → dropped socket
   *  → "network connection was lost" death spiral). See commit 8fcaf79.
   */
  reconcileUserRelays(entries: RelayConfig[]): void {
    const newMap = new Map<string, RelayMode>();
    for (const e of entries) {
      const k = normalizeRelayUrl(e.url);
      if (k) newMap.set(k, e.mode); // dedupe: last entry wins
    }

    const appRelayKey = this.key(APP_RELAY);

    if (newMap.size > 0) {
      for (const url of BOOTSTRAP_RELAYS.map((b) => this.key(b))) {
        const conn = this.connections.get(url);
        if (!conn || url === appRelayKey || newMap.has(url)) continue;
        this.userRelayUrls.delete(url);
        if (conn.mode === "read") continue;
        conn.mode = "read";
        // The row that shows it is made anew.
        this.onRelayRemoved?.(url);
        this.globalOnStatusChange?.(url, conn.getStatus());
      }
    }

    for (const [url, mode] of newMap) {
      if (this.userDisabled.has(url)) {
        if (this.connections.has(url)) this.disconnect(url);
        continue;
      }
      const existing = this.connections.get(url);
      // Recreate on a mode change — but NOT for APP_RELAY (sticky), and NOT
      // while the socket is still mid-handshake ("connecting"): tearing it down
      // there is what produced "WS closed between sign and send, dropping AUTH".
      // A later reconcile re-evaluates the mode once it has settled.
      if (
        existing &&
        existing.mode !== mode &&
        url !== appRelayKey &&
        existing.getStatus() !== "connecting"
      ) {
        this.disconnect(url); // mode changed → recreate
      }
      this.connect(url, mode);
    }

    // Disconnect relays dropped from the user list since the last reconcile
    // (never APP_RELAY — it is not governed by the user's NIP-65 list).
    for (const url of this.userRelayUrls) {
      if (url !== appRelayKey && !newMap.has(url)) this.disconnect(url);
    }

    this.userRelayUrls = new Set(newMap.keys());
  }

  /** Hear the relays' answers to one event. Returns how to stop. */
  private onPublishOK(eventId: string, cb: PublishOKCallback): () => void {
    const callbacks = this.publishOKCallbacks.get(eventId) ?? new Set();
    this.publishOKCallbacks.set(eventId, callbacks.add(cb));
    return () => {
      callbacks.delete(cb);
      if (callbacks.size === 0 && this.publishOKCallbacks.get(eventId) === callbacks) this.publishOKCallbacks.delete(eventId);
    };
  }

  /**
   * Publish an event and wait for OK responses from relays.
   * Resolves with relay responses when all relays respond or timeout. A relay
   * that gave no answer by then does not get the event later either: the
   * caller tells the person that it failed.
   */
  publishWithConfirmation(
    event: NostrEvent,
    targets?: string[],
    timeout = 10_000,
  ): Promise<{ relayUrl: string; success: boolean; message: string }[]> {
    const relays = targets
      ? targets
          .map((url) => this.connections.get(this.key(url)))
          .filter((c): c is RelayConnection => !!c)
      : this.getWriteRelays();

    if (relays.length === 0) {
      return Promise.resolve([]);
    }

    return new Promise((resolve) => {
      const results: { relayUrl: string; success: boolean; message: string }[] = [];
      const pending = new Set(relays.map((c) => c.url));
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopListening();
        for (const conn of relays) if (pending.has(conn.url)) conn.takeBack(event);
        resolve(results);
      };

      const stopListening = this.onPublishOK(event.id, (relayUrl, success, message) => {
        if (!pending.has(relayUrl)) return;
        results.push({ relayUrl, success, message });
        pending.delete(relayUrl);
        if (pending.size === 0) finish();
      });

      for (const conn of relays) {
        conn.publish(event);
      }

      const timer = setTimeout(finish, timeout);
    });
  }

  /**
   * Publish like `publish` (same targets, same count), and report whether a
   * relay that COUNTS took it: `accepted` resolves with that relay's URL at
   * the first OK true (or a `duplicate:` refusal — the relay already holds
   * it), and with null once every counting relay refused or `timeout` passed
   * without one. `countAs` names the relays whose OK counts (default: every
   * target); for a DM that is the platform relay — the only one the push
   * ingester and the phone read — plus the recipient's kind-10050 relays, so
   * a public relay's OK alone leaves the send pending. A socket that is
   * reconnecting queues the event, so the count alone proves nothing.
   *
   * `outcome` settles later — when every target answered, or at the timeout —
   * with each target's verdict, so a caller can see that the platform relay
   * refused even though another relay accepted (no push will follow).
   *
   * `live` is for an event that must not arrive late (ownListRelays): it is
   * asked before every send to a relay, the ones after a rate limit included.
   * What a relay wants a sign-in for is taken back when the time is over.
   */
  publishTracked(
    event: NostrEvent,
    targets?: string[],
    opts: { timeout?: number; countAs?: string[]; live?: (relayUrl: string) => boolean } = {},
  ): TrackedPublish {
    this.trackWrap(event);
    const timeout = opts.timeout ?? 10_000;
    const { live } = opts;
    const relays = (targets
      ? targets
          .map((url) => this.connections.get(this.key(url)))
          .filter((c): c is RelayConnection => !!c)
      : this.getWriteRelays()
    ).filter((c) => !live || live(c.url));
    if (relays.length === 0) {
      return { sent: 0, accepted: Promise.resolve(null), outcome: Promise.resolve({ acceptedBy: null, byRelay: {} }) };
    }

    const countKeys = opts.countAs ? new Set(opts.countAs.map((u) => this.key(u))) : null;
    const byUrl = new Map(relays.map((c) => [c.url, c]));
    const waiting = new Set(relays.filter((c) => !countKeys || countKeys.has(this.key(c.url))).map((c) => c.url));
    const byRelay: Record<string, PublishVerdict> = {};
    for (const c of relays) byRelay[c.url] = "silent";

    let resolveAccepted!: (relay: string | null) => void;
    let resolveOutcome!: (o: PublishOutcome) => void;
    const accepted = new Promise<string | null>((r) => { resolveAccepted = r; });
    const outcome = new Promise<PublishOutcome>((r) => { resolveOutcome = r; });

    let acceptedBy: string | null = null;
    let acceptedSettled = false;
    const settleAccepted = (relay: string | null) => {
      if (acceptedSettled) return;
      acceptedSettled = true;
      acceptedBy = relay;
      resolveAccepted(relay);
    };
    // `OK false rate-limited:` (docs/DM_WIRE_CONTRACT.md §7.7): the relay did
    // NOT store the event and wants it again later. Re-send with backoff
    // inside the send window; the relay stays silent (neither sent nor
    // failed) until it answers otherwise or the timeout passes.
    const rateRetries = new Map<string, number>();
    const retryTimers = new Set<ReturnType<typeof setTimeout>>();
    const finishAll = () => {
      clearTimeout(timer);
      for (const t of retryTimers) clearTimeout(t);
      stopListening();
      if (live) for (const [url, conn] of byUrl) if (byRelay[url] === "silent") conn.takeBack(event);
      settleAccepted(null);
      resolveOutcome({ acceptedBy, byRelay: { ...byRelay } });
    };
    // No relay whose OK could count is even a target: it can never be sent.
    if (waiting.size === 0) settleAccepted(null);

    const stopListening = this.onPublishOK(event.id, (relayUrl, success, message) => {
      if (byRelay[relayUrl] !== "silent") return; // not a target, or answered already
      if (success || message.startsWith("duplicate:")) {
        byRelay[relayUrl] = "accepted";
        if (waiting.delete(relayUrl)) settleAccepted(relayUrl);
      } else if (PUBLISH_RATE_LIMITED_RE.test(message) && (rateRetries.get(relayUrl) ?? 0) < PUBLISH_RATE_LIMITED_RETRIES) {
        const n = (rateRetries.get(relayUrl) ?? 0) + 1;
        rateRetries.set(relayUrl, n);
        const conn = byUrl.get(relayUrl)!;
        const t = setTimeout(() => {
          retryTimers.delete(t);
          if (!live || live(relayUrl)) conn.publish(event);
        }, PUBLISH_RATE_LIMITED_BASE_MS * 2 ** (n - 1));
        retryTimers.add(t);
        return; // still waiting on this relay
      } else {
        byRelay[relayUrl] = "refused";
        if (waiting.delete(relayUrl) && waiting.size === 0) settleAccepted(null);
      }
      if (Object.values(byRelay).every((v) => v !== "silent")) finishAll();
    });
    const timer = setTimeout(finishAll, timeout);
    for (const conn of relays) conn.publish(event);
    return { sent: relays.length, accepted, outcome };
  }

  /** Fetch NIP-11 relay info document to learn subscription limits.
   *  Non-blocking — if it fails, the default cap is used. */
  private async fetchNip11(url: string, conn: RelayConnection): Promise<void> {
    try {
      const httpUrl = url.replace("wss://", "https://").replace("ws://", "http://");
      const response = await fetch(httpUrl, {
        headers: { Accept: "application/nostr+json" },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return;
      const info = await response.json();
      const maxSubs = info?.limitation?.max_subscriptions;
      if (typeof maxSubs === "number" && maxSubs > 0) {
        conn.setMaxSubscriptions(maxSubs);
      }
    } catch {
      // NIP-11 not available — use default cap
    }
  }

  /** Forward pending subscriptions to a newly-connected relay */
  private forwardPendingSubscriptions(relayUrl: string, conn: RelayConnection): void {
    const isReadRelay = conn.mode === "read" || conn.mode === "read+write";
    let forwarded = 0;
    for (const [subId, pending] of this.pendingSubscriptions) {
      if (conn.hasSubscription(subId)) continue;
      if (!this.onEventCallbacks.has(subId)) continue;
      if (pending.broadcast) {
        // Broadcast subs go to any read relay allowed to carry them — never a
        // peer-only socket (connectPeer), whatever its mode.
        if (!isReadRelay || this.peerOnly.has(relayUrl)) continue;
        if (!pending.indexerSafe && INDEXER_SET.has(relayUrl)) continue;
        if (pending.own && !this.isOwnReadRelay(conn)) continue;
      } else if (!pending.intendedUrls.includes(relayUrl)) {
        continue;
      }
      conn.subscribe(subId, pending.filters, { priority: pending.priority });
      forwarded++;
    }
    if (forwarded > 0) {
      log.debug(`forwarded ${forwarded} pending subs to ${shortRelay(relayUrl)} on connect`);
    }
  }
}

/** One target relay's answer to a tracked publish. */
export type PublishVerdict = "accepted" | "refused" | "silent";
export interface PublishOutcome {
  /** The counting relay whose OK settled the send, or null. */
  acceptedBy: string | null;
  /** Every target relay's verdict (keys are the connection URLs as dialed). */
  byRelay: Record<string, PublishVerdict>;
}
export interface TrackedPublish {
  sent: number;
  accepted: Promise<string | null>;
  outcome: Promise<PublishOutcome>;
}

type PublishOKCallback = (relayUrl: string, success: boolean, message: string) => void;

/** `OK false rate-limited:` re-sends inside publishTracked's window (§7.7). */
const PUBLISH_RATE_LIMITED_RE = /^rate-limited\s*:/i;
const PUBLISH_RATE_LIMITED_RETRIES = 3;
const PUBLISH_RATE_LIMITED_BASE_MS = 1_500;

/** Singleton relay manager */
export const relayManager = new RelayManagerImpl();
