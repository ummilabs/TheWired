import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import * as nip44 from "nostr-tools/nip44";
import { bytesToHex } from "@noble/hashes/utils";
import type { ParsedNwc } from "@/lib/lightning/nwcClient";

/**
 * A wallet and its relay for tests of the wallet code: no network and no money.
 *
 * It sits behind the WebSocket that nostr-tools' relay class opens and speaks the real
 * wire format, so what the library does by itself (closing subscriptions with their
 * socket, making up an EOSE, giving up on a publish) is part of every test.
 */
export interface WalletRequest {
  method: string;
  params: Record<string, unknown>;
  tags: string[][];
}

type Answer = { result?: unknown; error?: { code?: string; message?: string } | null };

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  readonly subs = new Map<string, { kinds?: number[] }>();
  private readonly server: FakeWallet | undefined;

  constructor(url: string) {
    this.server = wallets.get(new URL(url).host);
    this.server?.accept(this);
  }

  send(data: string): void {
    if (this.readyState === FakeSocket.OPEN) this.server?.receive(this, JSON.parse(data));
  }

  close(): void {
    this.readyState = FakeSocket.CLOSED;
  }

  /** The other end hangs up, or the network does. */
  drop(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({});
  }

  reply(...frame: unknown[]): void {
    // Later, as over a network: never inside the call that asked.
    void Promise.resolve().then(() => {
      if (this.readyState === FakeSocket.OPEN) this.onmessage?.({ data: JSON.stringify(frame) });
    });
  }
}

const wallets = new Map<string, FakeWallet>();
Object.assign(globalThis, { WebSocket: FakeSocket });

export class FakeWallet {
  readonly walletPubkey: string;
  readonly uri: string;
  readonly parsed: ParsedNwc;
  /** Every socket ever opened to it. */
  readonly sockets: FakeSocket[] = [];
  /** Requests that reached the wallet, in order. */
  readonly requests: WalletRequest[] = [];

  /** Tags of the info event; null when the relay has none. */
  info: string[][] | null = [
    ["encryption", "nip44_v2 nip04"],
    ["notifications", "payment_received payment_sent"],
  ];
  methods = "pay_invoice get_balance lookup_invoice";
  /** False: a connection attempt fails. */
  reachable = true;
  /** True: the socket looks open, but nothing gets through in either direction. */
  dead = false;
  /** Set: the relay turns every request down with this reason. */
  refusal: string | null = null;
  /** Seconds the wallet's clock is ahead of this computer's. */
  clockAhead = 0;
  /** Set: what the relay says in place of the wallet's info event, under its signature. */
  forgedInfo: string[][] | null = null;
  /** What the wallet answers. `undefined`: nothing. */
  answer: (request: WalletRequest) => Answer | undefined = () => ({ result: { balance: 1_000_000 } });

  private readonly walletKey = generateSecretKey();
  private readonly convKey: Uint8Array;
  private readonly clientPubkey: string;

  constructor(host: string) {
    const clientKey = generateSecretKey();
    this.clientPubkey = getPublicKey(clientKey);
    this.walletPubkey = getPublicKey(this.walletKey);
    this.convKey = nip44.v2.utils.getConversationKey(this.walletKey, this.clientPubkey);
    this.parsed = {
      walletPubkey: this.walletPubkey,
      relayUrl: `wss://${host}`,
      secretHex: bytesToHex(clientKey),
    };
    this.uri = `nostr+walletconnect://${this.walletPubkey}?relay=${encodeURIComponent(this.parsed.relayUrl)}&secret=${this.parsed.secretHex}`;
    wallets.set(host, this);
  }

  get openSockets(): FakeSocket[] {
    return this.sockets.filter((s) => s.readyState === FakeSocket.OPEN);
  }

  /** Subscriptions to the wallet's notifications that are open right now. */
  get listeners(): number {
    return this.openSockets.reduce(
      (n, s) => n + [...s.subs.values()].filter((f) => f.kinds?.includes(23197)).length,
      0,
    );
  }

  paid(): WalletRequest[] {
    return this.requests.filter((r) => r.method === "pay_invoice");
  }

  drop(): void {
    for (const socket of this.openSockets) socket.drop();
  }

  notify(type = "payment_received"): void {
    this.publish(23197, [["p", this.clientPubkey]], { notification_type: type, notification: {} });
  }

  accept(socket: FakeSocket): void {
    this.sockets.push(socket);
    void Promise.resolve().then(() => {
      if (socket.readyState !== FakeSocket.CONNECTING) return;
      if (this.reachable) {
        socket.readyState = FakeSocket.OPEN;
        socket.onopen?.();
      } else {
        socket.readyState = FakeSocket.CLOSED;
        socket.onerror?.();
      }
    });
  }

  receive(socket: FakeSocket, [type, first, second]: [string, unknown, unknown]): void {
    if (this.dead) return;
    if (type === "CLOSE") socket.subs.delete(first as string);
    if (type === "REQ") {
      const filter = second as { kinds?: number[] };
      socket.subs.set(first as string, filter);
      if (filter.kinds?.includes(13194) && this.info) {
        const info = this.sign(13194, this.info, this.methods);
        socket.reply("EVENT", first, this.forgedInfo ? { ...info, tags: this.forgedInfo } : info);
      }
      socket.reply("EOSE", first);
    }
    if (type === "EVENT") {
      const event = first as { id: string; content: string; tags: string[][] };
      if (this.refusal) {
        socket.reply("OK", event.id, false, this.refusal);
        return;
      }
      socket.reply("OK", event.id, true, "");
      const { method, params } = JSON.parse(nip44.v2.decrypt(event.content, this.convKey));
      const request: WalletRequest = { method, params, tags: event.tags };
      this.requests.push(request);
      const answer = this.answer(request);
      if (answer) {
        this.publish(23195, [["p", this.clientPubkey], ["e", event.id]], { result_type: method, ...answer });
      }
    }
  }

  private publish(kind: number, tags: string[][], body: unknown): void {
    const event = this.sign(kind, tags, nip44.v2.encrypt(JSON.stringify(body), this.convKey));
    for (const socket of this.openSockets) {
      for (const [id, filter] of socket.subs) {
        if (filter.kinds?.includes(kind)) socket.reply("EVENT", id, event);
      }
    }
  }

  private sign(kind: number, tags: string[][], content: string) {
    const created_at = Math.floor(Date.now() / 1000) + this.clockAhead;
    return finalizeEvent({ kind, tags, content, created_at }, this.walletKey);
  }
}
