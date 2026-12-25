import { vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { relayManager } from "@/lib/nostr/relayManager";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import { isNewerEvent, isReplaceable } from "@/lib/nostr/replaceable";
import type { NostrEvent, NostrFilter } from "@/types/nostr";

/**
 * Relays at the other end of a fake WebSocket, for tests that run the real
 * `relayManager`: connecting, backoff, reconnects and the send queue are the
 * app's own. A relay keeps what it is given (of a replaceable event the newest
 * copy, as NIP-01 says) and answers requests. How it fails is set by the test.
 *
 * Needs fake timers: every answer takes `lag` milliseconds.
 */

type Mood =
  | "well"
  /** Accepts the connection and never says anything. */
  | "silent"
  /** Refuses the connection. */
  | "down"
  /** The connection neither opens nor fails. */
  | "hanging";

const matches = (event: NostrEvent, { kinds, authors }: NostrFilter) =>
  (!kinds || kinds.includes(event.kind)) && (!authors || authors.includes(event.pubkey));

export class WorldRelay {
  mood: Mood = "well";
  /** How long connecting takes, and every answer. */
  lag = 20;
  /** How much longer the answer to a request takes. */
  thinksFor = 0;
  /** Answers every event with `OK false` and this text. */
  refuses: string | null = null;
  /** Turns this many events away with `rate-limited:` first. */
  busyFor = 0;
  /** Closes every request with this text instead of answering it. */
  closesRequests: string | null = null;
  /** Closes every request with this text right after the answer, and tells of
   *  nothing that is saved later. */
  endsRequests: string | null = null;
  /** Wants a sign-in (NIP-42) before it answers a request. */
  wantsSignIn = false;
  /** Wants one before it takes an event. */
  wantsSignInToWrite = false;
  /** False: keeps events without confirming them. */
  confirms = true;
  /** Sends these along with every answer, whatever was asked. */
  adds: NostrEvent[] = [];
  /** Runs when an event has arrived, before it is kept. A connection cut here
   *  takes the event with it. */
  onEvent: ((event: NostrEvent) => void) | null = null;
  /** Everything that was sent here. */
  readonly received: NostrEvent[] = [];
  requests = 0;
  dials = 0;
  private kept: NostrEvent[] = [];
  private readonly sockets = new Set<WorldSocket>();

  constructor(
    readonly url: string,
    private readonly sent: NostrEvent[],
  ) {}

  /** Questions that are open now. */
  get openRequests(): number {
    return [...this.sockets].reduce((sum, socket) => sum + socket.requests.size, 0);
  }

  copy(kind: number): NostrEvent | undefined {
    return this.kept.find((event) => event.kind === kind);
  }

  /** Another device or app saves here. Open requests are told. */
  hold(...events: NostrEvent[]): this {
    for (const event of events) this.keep(event);
    return this;
  }

  /** Cut every connection. */
  cut(): void {
    for (const socket of [...this.sockets]) socket.lost();
  }

  /** Close the requests that are open. */
  endRequests(reason: string): void {
    for (const socket of this.sockets) {
      const ids = [...socket.requests.keys()];
      socket.requests.clear();
      for (const id of ids) socket.say(["CLOSED", id, reason]);
    }
  }

  /** The other end has said goodbye, and the browser has not told the app yet. */
  closing(): void {
    for (const socket of this.sockets) socket.readyState = WorldSocket.CLOSING;
  }

  dialed(socket: WorldSocket): void {
    this.dials++;
    setTimeout(() => {
      if (socket.readyState !== WorldSocket.CONNECTING || this.mood === "hanging") return;
      if (this.mood === "down") return socket.lost();
      this.sockets.add(socket);
      socket.readyState = WorldSocket.OPEN;
      socket.onopen?.();
    }, this.lag);
  }

  hungUp(socket: WorldSocket): void {
    this.sockets.delete(socket);
  }

  hear(socket: WorldSocket, [type, ...rest]: unknown[]): void {
    if (this.mood === "silent") return;
    if (type === "AUTH") {
      socket.isSignedIn = true;
      this.answer(socket, () => socket.say(["OK", (rest[0] as NostrEvent).id, true, ""]));
    } else if (type === "CLOSE") socket.requests.delete(rest[0] as string);
    else if (type === "REQ") this.asked(socket, rest as [string, ...NostrFilter[]]);
    else if (type === "EVENT") this.given(socket, rest[0] as NostrEvent);
  }

  private asked(socket: WorldSocket, [id, ...filters]: [string, ...NostrFilter[]]): void {
    this.requests++;
    this.answer(socket, () => {
      if (this.closesRequests !== null) return socket.say(["CLOSED", id, this.closesRequests]);
      if (this.wantsSignIn && !socket.isSignedIn) {
        socket.say(["AUTH", "a challenge"]);
        return socket.say(["CLOSED", id, "auth-required: sign in first"]);
      }
      socket.requests.set(id, filters);
      for (const event of this.kept) {
        if (filters.some((filter) => matches(event, filter))) socket.say(["EVENT", id, event]);
      }
      for (const event of this.adds) socket.say(["EVENT", id, event]);
      socket.say(["EOSE", id]);
      if (this.endsRequests !== null) this.endRequests(this.endsRequests);
    }, this.thinksFor);
  }

  private given(socket: WorldSocket, event: NostrEvent): void {
    this.received.push(event);
    if (!this.sent.some((other) => other.id === event.id)) this.sent.push(event);
    this.onEvent?.(event);
    if (!this.sockets.has(socket)) return;
    if (this.wantsSignInToWrite && !socket.isSignedIn) {
      return this.answer(socket, () => {
        socket.say(["AUTH", "a challenge"]);
        socket.say(["OK", event.id, false, "auth-required: sign in first"]);
      });
    }
    const isBusy = this.busyFor > 0;
    if (isBusy) this.busyFor--;
    const reason = isBusy ? "rate-limited: slow down" : this.refuses;
    if (reason === null) this.keep(event);
    if (this.confirms) this.answer(socket, () => socket.say(["OK", event.id, reason === null, reason ?? ""]));
  }

  /** `say` after the lag, if the connection still stands. */
  private answer(socket: WorldSocket, say: () => void, later = 0): void {
    setTimeout(() => {
      if (this.sockets.has(socket) && this.mood === "well") say();
    }, this.lag + later);
  }

  private keep(event: NostrEvent): void {
    const isSame = (other: NostrEvent) => other.kind === event.kind && other.pubkey === event.pubkey;
    if (isReplaceable(event.kind)) {
      if (this.kept.some((other) => isSame(other) && !isNewerEvent(event, other))) return;
      this.kept = this.kept.filter((other) => !isSame(other));
    }
    this.kept.push(event);
    for (const socket of this.sockets) {
      for (const [id, filters] of socket.requests) {
        if (filters.some((filter) => matches(event, filter))) {
          this.answer(socket, () => socket.say(["EVENT", id, event]));
        }
      }
    }
  }
}

class WorldSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = WorldSocket.CONNECTING;
  isSignedIn = false;
  readonly requests = new Map<string, NostrFilter[]>();
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(private readonly relay: WorldRelay) {
    relay.dialed(this);
  }

  send(data: string): void {
    if (this.readyState === WorldSocket.OPEN) this.relay.hear(this, JSON.parse(data) as unknown[]);
  }

  say(frame: unknown[]): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  close(): void {
    this.readyState = WorldSocket.CLOSED;
    this.relay.hungUp(this);
  }

  lost(): void {
    this.close();
    this.onerror?.();
    this.onclose?.();
  }
}

export interface RelayWorld {
  relay(url: string): WorldRelay;
  /** What the app has sent, in order: each event once, however many relays got it. */
  readonly sent: NostrEvent[];
  /** The relays that got it. */
  sentTo(event: NostrEvent): string[];
  close(): void;
}

/** From here on every WebSocket of the app ends at a WorldRelay. */
export function relayWorld(): RelayWorld {
  const relays = new Map<string, WorldRelay>();
  const sent: NostrEvent[] = [];
  const relay = (url: string) => {
    const key = normalizeRelayUrl(url) ?? url;
    let found = relays.get(key);
    if (!found) relays.set(key, (found = new WorldRelay(key, sent)));
    return found;
  };
  // Put back by hand: `vi.unstubAllGlobals()` would also take away what the
  // test setup has stubbed.
  const { WebSocket, fetch } = globalThis;
  Object.assign(globalThis, {
    WebSocket: class extends WorldSocket {
      constructor(url: string) {
        super(relay(url));
      }
    },
    // The relays' information documents: none.
    fetch: () => Promise.reject(new Error("offline")),
  });
  // The jitter of the backoff.
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  relayManager.disconnectAll();
  return {
    relay,
    sent,
    sentTo: ({ id }) => [...relays.values()].filter((r) => r.received.some((event) => event.id === id)).map((r) => r.url),
    close() {
      relayManager.disconnectAll();
      random.mockRestore();
      Object.assign(globalThis, { WebSocket, fetch });
    },
  };
}

/** Let this much time go by. What the disk and the relays have to do gets done
 *  meanwhile. */
export const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A person with a throwaway key. */
export function person() {
  const secret = generateSecretKey();
  return {
    pubkey: getPublicKey(secret),
    secret,
    /** As it comes from a relay: without the mark nostr-tools leaves on what
     *  it has signed itself. */
    sign: (event: { kind: number; tags?: string[][]; content?: string; created_at: number }): NostrEvent =>
      JSON.parse(JSON.stringify(finalizeEvent({ tags: [], content: "", ...event }, secret))) as NostrEvent,
  };
}

export type Person = ReturnType<typeof person>;
