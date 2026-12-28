/**
 * Hand-rolled NWC (NIP-47) client. NWC encrypts with the *connection-secret* key from
 * the wallet URI (NOT the user's identity key), and uses its own dedicated relay — so
 * this can't reuse the keystore's nip44 commands or our relayManager.
 *
 * Built on nostr-tools primitives (nip44.v2 / nip04 / Relay / finalizeEvent). We only
 * need a few methods: get_balance, pay_invoice, lookup_invoice.
 *
 * The answer to a payment can get lost on its way back. Every failure therefore says
 * what is known about it (`NwcError.outcome`), and `unknown` is not a failure: look the
 * invoice up before anyone is offered to pay again.
 *
 * Logs name the method and how it ended, nothing else. Invoices, preimages and
 * balances stay out of the console and out of the trace people export.
 */
// Not `nostr-tools/relay`: that file brings its own copy of `nostr-tools/pure`.
import { AbstractRelay as Relay } from "nostr-tools/abstract-relay";
import {
  finalizeEvent,
  getPublicKey,
  verifyEvent,
  type Event as NostrToolsEvent,
} from "nostr-tools/pure";
import * as nip44 from "nostr-tools/nip44";
import * as nip04 from "nostr-tools/nip04";
import { hexToBytes } from "@noble/hashes/utils";
import { createLogger } from "../debug/logger";
import { RECONNECT } from "../nostr/constants";
import { computeBackoff } from "../nostr/reconnect";
import { isPreimage } from "./bolt11";

const nwcLog = createLogger("nwc");

export interface ParsedNwc {
  walletPubkey: string;
  relayUrl: string;
  secretHex: string;
  lud16?: string;
}

export interface NwcClientOptions {
  /** The wallet's relay went away. Not called for our own `close()`. */
  onClose?: () => void;
  /** The relay is back after `onClose`. */
  onRestored?: () => void;
}

/** NIP-47 notification payload pushed by the wallet (e.g. payment_received/sent). */
export interface WalletNotification {
  notification_type: string;
  notification: Record<string, unknown>;
}

/**
 * What is known about a request that did not come back with a result.
 * - `not-sent`: it never reached the wallet.
 * - `refused`: the wallet answered that it would not do it.
 * - `unknown`: it may have been carried out.
 */
export type NwcOutcome = "not-sent" | "refused" | "unknown";

export class NwcError extends Error {
  constructor(
    message: string,
    readonly outcome: NwcOutcome,
    /** The wallet's error code. Set only when it is the wallet that says no. */
    readonly code?: string,
    /** A payment that got no answer: until when (ms) the wallet may still act on it. */
    readonly openUntil?: number,
  ) {
    super(message);
    this.name = "NwcError";
  }
}

/**
 * What a wallet's result for a payment proves.
 * - `proven`: the preimage of the invoice is in it.
 * - `claimed`: there is no preimage at all. cashu.me answers so for a payment that it made.
 * - `open`: an empty one, zeros or another one. Zeus answers `{"preimage":""}` for a payment
 *   that is still under way.
 */
export type PayAnswer = "proven" | "claimed" | "open";

/**
 * What a wallet's records say about an invoice it was asked to pay. Only `paid` and
 * `failed` settle it.
 * - `unpaid`: "pending", without a word on whether it is a payment. Electrum says that of an
 *   invoice it never saw.
 * - `unclear`: a state that leaves it open. `expired` is one: Alby Hub says it of a payment
 *   that is still under way when the invoice runs out.
 * - `silent`: it does not say. The record has no state or is not about this invoice
 *   (cashu.me's), or there is no way to ask.
 * - `not-found`: no record. Some wallets only keep one of invoices they issued themselves.
 */
export type InvoiceState =
  | "paid"
  | "failed"
  | "pending"
  | "unpaid"
  | "unclear"
  | "silent"
  | "not-found";

/**
 * Parse a `nostr+walletconnect://` URI into its parts. Not with `URL`: its error can
 * quote the whole string, with the secret, and the form shows the message.
 */
export function parseNwcUri(uri: string): ParsedNwc {
  const [, walletPubkey, query] =
    /^[a-z+]+:(?:\/\/)?([0-9a-f]{64})\/?\?([^#]+)/i.exec(uri.replace(/\s/g, "")) ?? [];
  const params = new URLSearchParams(query);
  const relayUrl = params.get("relay");
  const secretHex = params.get("secret");
  if (!walletPubkey || !relayUrl || !secretHex || !/^[0-9a-f]{64}$/i.test(secretHex)) {
    throw new Error("This is not a complete wallet connection string.");
  }
  return {
    walletPubkey: walletPubkey.toLowerCase(),
    relayUrl,
    secretHex,
    lud16: params.get("lud16") ?? undefined,
  };
}

type EncryptionMode = "nip44_v2" | "nip04";

interface NwcInfo {
  encryption: EncryptionMode;
  methods: string[];
  /** Notification types the wallet advertises (e.g. "payment_received", "payment_sent"). */
  notifications: string[];
}

/** Assumed when the relay has no info event: what current wallets speak. */
const NO_INFO: NwcInfo = { encryption: "nip44_v2", methods: [], notifications: [] };

interface Ready {
  relay: Relay;
  info: NwcInfo;
}

const CALL_TIMEOUT_MS = 30_000;
const INFO_TIMEOUT_MS = 5_000;

/** A connection nothing was heard from for this long is checked before it is used. */
const QUIET_MS = 30_000;

/**
 * How long a payment request is good for. It carries this as its `expiration`, so a
 * wallet that wakes up later ignores it, and we wait for the answer just as long: once
 * we stop waiting, the request can no longer be picked up behind the person's back.
 */
const PAY_TTL_S = 90;
/** For clocks that differ a little, and an answer given at the last moment. */
const PAY_GRACE_S = 5;

/** Codes that mean "I did not try to pay". Any other one can come from a wallet whose
 *  payment is still under way, PAYMENT_FAILED too: NIP-47 has it for a timeout as well,
 *  and nostr-wallet-connect-lnd for a payment it lost sight of. */
const REFUSED = new Set([
  "RATE_LIMITED",
  "NOT_IMPLEMENTED",
  "INSUFFICIENT_BALANCE",
  "QUOTA_EXCEEDED",
  "RESTRICTED",
  "UNAUTHORIZED",
  "UNSUPPORTED_ENCRYPTION",
]);

const LOST = "The connection to your wallet was lost.";

/** Text from the wallet or its relay ends up on screen: keep it short. */
const brief = (text: unknown) => String(text).slice(0, 200);

export class NwcClient {
  private relay: Relay | null = null;
  private connecting: Promise<Relay> | null = null;
  private preparing: Promise<Ready> | null = null;
  private info: NwcInfo | null = null;
  /** Set once notifications are wanted. From then on the connection is kept. */
  private onNotification: ((notif: WalletNotification) => void) | null = null;
  private listeningOn: Relay | null = null;
  private closed = false;
  private down = false;
  private attempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private openedAt = 0;
  private heardAt = 0;
  /** Seconds the wallet's clock is ahead of ours, from its last answer. */
  private walletAhead = 0;
  private readonly secretBytes: Uint8Array;
  private readonly convKey: Uint8Array;
  private readonly clientPubkey: string;

  constructor(
    private readonly parsed: ParsedNwc,
    private readonly opts: NwcClientOptions = {},
  ) {
    this.secretBytes = hexToBytes(parsed.secretHex);
    this.convKey = nip44.v2.utils.getConversationKey(
      this.secretBytes,
      parsed.walletPubkey,
    );
    this.clientPubkey = getPublicKey(this.secretBytes);
  }

  static fromUri(uri: string, opts?: NwcClientOptions): NwcClient {
    return new NwcClient(parseNwcUri(uri), opts);
  }

  /** The open connection, or the one being opened. Everybody who asks meanwhile gets
   *  the same one: a second socket would be nobody's to close. */
  private getRelay(): Promise<Relay> {
    if (this.relay?.connected) return Promise.resolve(this.relay);
    this.connecting ??= this.open().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async open(): Promise<Relay> {
    let relay: Relay | undefined;
    if (!this.closed) {
      try {
        relay = await Relay.connect(this.parsed.relayUrl, {
          verifyEvent,
          timeout: RECONNECT.CONNECT_TIMEOUT,
        });
      } catch {
        /* the library rejects with a bare string; said in our words below */
      }
    }
    if (this.closed) {
      relay?.close();
      throw new NwcError("The wallet connection was closed.", "not-sent");
    }
    if (!relay) {
      this.wentDown();
      throw new NwcError("Couldn't reach your wallet's relay.", "not-sent");
    }

    // A publish may only fail because the relay said no or the socket closed. A relay
    // that is slow to confirm has the request all the same.
    relay.publishTimeout = 2 * PAY_TTL_S * 1000;
    relay.onclose = () => {
      if (this.relay !== relay) return;
      this.relay = null;
      if (Date.now() - this.openedAt > RECONNECT.STABLE_AFTER) this.attempts = 0;
      this.wentDown();
    };
    this.relay = relay;
    this.openedAt = this.heardAt = Date.now();
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    // Not awaited: it needs the connection this call is about to hand out.
    this.listen().catch(() => {});
    if (this.down) {
      this.down = false;
      this.opts.onRestored?.();
    }
    return relay;
  }

  /** Tell the owner, once, and get a connection that is being kept back by itself. */
  private wentDown(): void {
    if (!this.down) {
      this.down = true;
      this.opts.onClose?.();
    }
    if (!this.onNotification || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.getRelay().catch(() => {}); // a failure comes through here again
    }, computeBackoff(this.attempts++));
  }

  /** Read the 13194 info event: encryption, methods, notifications. Resolves to
   *  whether the relay answered at all. */
  private readInfo(relay: Relay): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      let sub: { close: () => void } | undefined;
      const finish = (answered: boolean, event?: NostrToolsEvent) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sub?.close();
        if (answered) this.heardAt = Date.now();
        if (event) {
          const tag = (name: string) =>
            event.tags.find((t) => t[0] === name)?.[1] ?? "";
          this.info = {
            // No `encryption` tag means nip04 only (NIP-47).
            encryption: tag("encryption").includes("nip44_v2") ? "nip44_v2" : "nip04",
            methods: event.content.split(/\s+/).filter(Boolean),
            notifications: tag("notifications").split(/\s+/).filter(Boolean),
          };
        } else if (answered) {
          this.info ??= NO_INFO;
        }
        resolve(answered);
      };
      const timer = setTimeout(() => finish(false), INFO_TIMEOUT_MS);
      sub = relay.subscribe(
        [{ kinds: [13194], authors: [this.parsed.walletPubkey], limit: 1 }],
        {
          onevent: (evt) => finish(true, evt),
          oneose: () => finish(true),
          onclose: () => finish(false),
          // The library makes up an EOSE after a while. That one is no answer.
          eoseTimeout: 2 * INFO_TIMEOUT_MS,
        },
      );
    });
  }

  /** A connection that answers, and what the wallet supports. */
  private ready(): Promise<Ready> {
    this.preparing ??= this.prepare().finally(() => {
      this.preparing = null;
    });
    return this.preparing;
  }

  private async prepare(): Promise<Ready> {
    let relay = await this.getRelay();
    const quiet = Date.now() - this.heardAt > QUIET_MS;
    if ((quiet || !this.info) && !(await this.readInfo(relay)) && quiet) {
      // The socket died without telling us (the computer slept, the network
      // changed), and a payment sent into it would end as "maybe paid". Nothing was
      // sent yet, so a new connection costs nothing.
      if (this.relay === relay) this.relay = null;
      relay.close();
      relay = await this.getRelay();
      if (!this.info) await this.readInfo(relay);
    }
    return { relay, info: this.info ?? NO_INFO };
  }

  private encrypt(plaintext: string, mode: EncryptionMode): string {
    return mode === "nip04"
      ? nip04.encrypt(this.secretBytes, this.parsed.walletPubkey, plaintext)
      : nip44.v2.encrypt(plaintext, this.convKey);
  }

  private decrypt(payload: string, mode: EncryptionMode): string {
    return mode === "nip04"
      ? nip04.decrypt(this.secretBytes, this.parsed.walletPubkey, payload)
      : nip44.v2.decrypt(payload, this.convKey);
  }

  /** Send an NWC request and await the matching 23195 response (correlated by `e` tag).
   *  Rejects with an `NwcError`. */
  private async call<T extends object>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const { relay, info } = await this.ready();
    // Nothing can close the socket between here and the publish below.
    if (!relay.connected) throw new NwcError(LOST, "not-sent");

    const pays = method === "pay_invoice";
    const mode = info.encryption;
    const now = Math.floor(Date.now() / 1000);
    const tags: string[][] = [["p", this.parsed.walletPubkey]];
    if (mode === "nip44_v2") tags.push(["encryption", "nip44_v2"]);
    let openUntil: number | undefined;
    if (pays) {
      // On a computer whose clock is behind, our "in 90 seconds" is over already.
      const walletNow = now + Math.max(0, this.walletAhead);
      tags.push(["expiration", String(walletNow + PAY_TTL_S)]);
      // A wallet whose clock is behind ours takes it for that much longer.
      const behind = Math.max(0, -this.walletAhead);
      openUntil = Date.now() + (PAY_TTL_S + PAY_GRACE_S + behind) * 1000;
    }
    const request = finalizeEvent(
      {
        kind: 23194,
        created_at: now,
        tags,
        content: this.encrypt(JSON.stringify({ method, params }), mode),
      },
      this.secretBytes,
    );

    // The answer, the timeout, a closed socket and a refused publish all end here,
    // so the promise always settles, once, and leaves nothing running.
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let sub: { close: () => void } | undefined;
      const finish = (run: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sub?.close();
        run();
      };
      const fail = (message: string, outcome: NwcOutcome, code?: string) =>
        finish(() => {
          nwcLog.warn("call failed", { method, outcome, code });
          reject(new NwcError(message, outcome, code, code ? undefined : openUntil));
        });

      const timer = setTimeout(
        () => fail("Your wallet did not answer in time.", "unknown"),
        pays ? (PAY_TTL_S + PAY_GRACE_S) * 1000 : CALL_TIMEOUT_MS,
      );
      sub = relay.subscribe(
        [
          {
            kinds: [23195],
            authors: [this.parsed.walletPubkey],
            "#e": [request.id],
          },
        ],
        {
          onevent: (evt) => {
            this.heardAt = Date.now();
            this.walletAhead = evt.created_at - Math.floor(this.heardAt / 1000);
            let answer: {
              result?: T | null;
              error?: { code?: string; message?: string } | null;
            };
            try {
              answer = JSON.parse(this.decrypt(evt.content, mode));
            } catch {
              answer = {};
            }
            const { result, error } = answer;
            if (error) {
              const code = brief(error.code || "OTHER");
              fail(
                brief(error.message || code),
                REFUSED.has(code) ? "refused" : "unknown",
                code,
              );
            } else if (result && typeof result === "object") {
              nwcLog.info("call ok", { method });
              finish(() => resolve(result));
            } else {
              fail("Your wallet's answer could not be read.", "unknown");
            }
          },
          onclose: () => fail(LOST, "unknown"),
        },
      );
      relay.publish(request).then(
        () => {
          this.heardAt = Date.now();
        },
        (e) => {
          // Still connected: the relay itself turned the request down.
          if (relay.connected) {
            const reason = e instanceof Error ? e.message : e;
            fail(`Your wallet's relay refused the request: ${brief(reason)}`, "not-sent");
          } else {
            fail(LOST, "unknown");
          }
        },
      );
    });
  }

  getBalance(): Promise<{ balance: number }> {
    return this.call<{ balance: number }>("get_balance");
  }

  /** Resolves when the wallet answers with a result. Unless that is `proven`, the payment
   *  has to be looked up. See `NwcOutcome` for the rest. */
  async payInvoice(invoice: string, amountMsat?: number): Promise<PayAnswer> {
    const params: Record<string, unknown> = { invoice };
    if (amountMsat !== undefined) params.amount = amountMsat;
    const { preimage } = await this.call<{ preimage?: unknown }>("pay_invoice", params);
    if (preimage === undefined) return "claimed";
    return isPreimage(preimage, invoice) ? "proven" : "open";
  }

  /** Ask the wallet what became of an invoice. Rejects when no answer comes. */
  async lookupInvoice(invoice: string): Promise<InvoiceState> {
    const { methods } = (await this.ready()).info;
    if (methods.length > 0 && !methods.includes("lookup_invoice")) return "silent";
    let found: { invoice?: string; type?: string; state?: string; preimage?: string };
    try {
      found = await this.call("lookup_invoice", { invoice });
    } catch (e) {
      if (!(e instanceof NwcError && e.code)) throw e;
      return e.code === "NOT_FOUND" ? "not-found" : "silent";
    }
    const { type, state, preimage } = found;
    if (found.invoice && found.invoice.toLowerCase() !== invoice.toLowerCase()) return "silent";
    // Without a state it takes the preimage, and then only for a payment that the wallet
    // made: of an invoice it issued itself it has known the preimage from the start.
    if (!state) return type === "outgoing" && isPreimage(preimage, invoice) ? "paid" : "silent";
    if (state === "settled") return "paid";
    if (state === "pending" && !type) return "unpaid";
    return type !== "incoming" && (state === "failed" || state === "pending") ? state : "unclear";
  }

  /**
   * Receive the wallet's push notifications (kind 23197 nip44_v2, 23196 nip04 legacy),
   * if it sends any. From here on the client keeps itself connected: a relay that drops
   * is dialed again until `close()`, and the subscription comes back with it.
   */
  async startNotifications(
    onNotification: (notif: WalletNotification) => void,
  ): Promise<void> {
    this.onNotification = onNotification;
    await this.listen();
  }

  private async listen(): Promise<void> {
    if (!this.onNotification) return;
    const { relay, info } = await this.ready();
    if (info.notifications.length === 0 || this.listeningOn === relay) return;
    this.listeningOn = relay;
    relay.subscribe(
      [
        {
          kinds: [info.encryption === "nip44_v2" ? 23197 : 23196],
          authors: [this.parsed.walletPubkey],
          "#p": [this.clientPubkey],
          // Some relays keep these. Old ones are not news.
          limit: 1,
        },
      ],
      {
        onevent: (evt) => {
          this.heardAt = Date.now();
          try {
            this.onNotification?.(
              JSON.parse(this.decrypt(evt.content, info.encryption)),
            );
          } catch {
            /* malformed notification — ignore */
          }
        },
      },
    );
  }

  /** Close for good. Requests still waiting for an answer end as `unknown`. */
  close(): void {
    this.closed = true;
    this.onNotification = null;
    clearTimeout(this.retryTimer);
    const relay = this.relay;
    // Forgotten before it closes, so its close handler tells nobody.
    this.relay = null;
    relay?.close();
  }
}
