/**
 * Relays for tests, behind the WebSocket that the real relay code opens: with
 * them the relay manager, the subscriptions, the event pipeline and the store
 * run as they do in the app.
 *
 * Each relay holds its own posts and answers a REQ the way NIP-01 says: per
 * filter the newest ones first, at most `limit` of them, then EOSE, then what is
 * published later. It can also hand out fewer than it was asked for, say
 * nothing, or hang up.
 *
 *   vi.stubGlobal("WebSocket", ScriptedSocket);
 *   const relay = new ScriptedRelay("wss://a.example", posts);
 *   relayManager.connect(relay.url);
 *
 * Answers come on a timer, so advance the (fake) clock to receive them.
 */
import type { NostrEvent, NostrFilter } from "@/types/nostr";

const relays = new Map<string, ScriptedRelay>();

/** Forget every scripted relay (between tests). */
export function clearScriptedRelays(): void {
  relays.clear();
}

export function matchesFilter(event: NostrEvent, filter: NostrFilter): boolean {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.since !== undefined && event.created_at < filter.since) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;
  for (const [key, values] of Object.entries(filter)) {
    if (!key.startsWith("#")) continue;
    if (!event.tags.some((t) => t[0] === key.slice(1) && (values as string[]).includes(t[1]))) return false;
  }
  return true;
}

export class ScriptedRelay {
  /** Most posts it hands out per filter, whatever `limit` says. */
  cap = Infinity;
  /** Most posts it hands out per REQ, over all its filters. */
  capPerReq = Infinity;
  /** True: it takes requests and never answers them. */
  silent = false;
  /** False: a connection attempt fails. */
  reachable = true;
  /** How long it takes to answer, in ms. */
  delay = 5;
  /** Every REQ it was sent. */
  readonly requests: { subId: string; filters: NostrFilter[] }[] = [];
  private readonly sockets = new Set<ScriptedSocket>();

  constructor(
    readonly url: string,
    public stored: NostrEvent[] = [],
  ) {
    relays.set(url, this);
  }

  /** The posts it answers `filters` with. */
  answer(filters: NostrFilter[]): NostrEvent[] {
    const out = new Map<string, NostrEvent>();
    for (const filter of filters) {
      const matching = this.stored
        .filter((e) => matchesFilter(e, filter))
        .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
      for (const e of matching.slice(0, Math.min(filter.limit ?? Infinity, this.cap))) out.set(e.id, e);
    }
    return [...out.values()].slice(0, this.capPerReq);
  }

  /** A new post arrives at the relay: stored, and sent to who is listening. */
  publish(event: NostrEvent): void {
    this.stored = [...this.stored, event];
    for (const socket of this.sockets) {
      for (const [subId, filters] of socket.subs) {
        if (!this.silent && filters.some((f) => matchesFilter(event, f))) socket.say(["EVENT", subId, event]);
      }
    }
  }

  /** Whether the client still has this subscription open. */
  listening(subId: string): boolean {
    return [...this.sockets].some((socket) => socket.subs.has(subId));
  }

  /** Every connection to it breaks. The client dials again by itself. */
  hangUp(): void {
    for (const socket of [...this.sockets]) socket.drop();
  }

  /** The feed requests it got: those that ask for posts by `authors`. */
  pages(kind = 1): NostrFilter[][] {
    return this.requests.map((r) => r.filters).filter((fs) => fs.some((f) => f.authors && f.kinds?.includes(kind)));
  }

  accept(socket: ScriptedSocket): void {
    setTimeout(() => {
      if (socket.readyState !== ScriptedSocket.CONNECTING) return;
      if (!this.reachable) return socket.drop();
      this.sockets.add(socket);
      socket.readyState = ScriptedSocket.OPEN;
      socket.onopen?.();
    }, 0);
  }

  receive(socket: ScriptedSocket, frame: [string, ...unknown[]]): void {
    const subId = frame[1] as string;
    if (frame[0] === "CLOSE") socket.subs.delete(subId);
    if (frame[0] !== "REQ") return;
    const filters = frame.slice(2) as NostrFilter[];
    socket.subs.set(subId, filters);
    this.requests.push({ subId, filters });
    if (this.silent) return;
    setTimeout(() => {
      if (socket.subs.get(subId) !== filters) return; // closed or replaced meanwhile
      for (const event of this.answer(filters)) socket.say(["EVENT", subId, event]);
      socket.say(["EOSE", subId]);
    }, this.delay);
  }

  gone(socket: ScriptedSocket): void {
    this.sockets.delete(socket);
  }
}

/** What `WebSocket` is in these tests. An address without a relay fails to connect. */
export class ScriptedSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState: number = ScriptedSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  readonly subs = new Map<string, NostrFilter[]>();
  private readonly relay: ScriptedRelay | undefined;

  constructor(readonly url: string) {
    this.relay = relays.get(url);
    if (this.relay) this.relay.accept(this);
    else setTimeout(() => this.drop(), 0);
  }

  send(data: string): void {
    if (this.readyState === ScriptedSocket.OPEN) this.relay?.receive(this, JSON.parse(data));
  }

  say(frame: unknown[]): void {
    if (this.readyState === ScriptedSocket.OPEN) this.onmessage?.({ data: JSON.stringify(frame) });
  }

  close(): void {
    this.readyState = ScriptedSocket.CLOSED;
    this.relay?.gone(this);
  }

  drop(): void {
    if (this.readyState === ScriptedSocket.CLOSED) return;
    this.close();
    this.onclose?.();
  }
}
