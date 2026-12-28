/**
 * NIP-57 zaps up to the payment: build + sign a kind:9734 zap request, fetch the BOLT11
 * invoice from the recipient's LNURL callback and check it. Paying it is the wallet's
 * job (`features/wallet/zapPayments.ts`); receipts are read in `verifiedZap.ts`.
 *
 * Amounts are handled internally in **millisats**; the UI works in sats (× 1000).
 */
import { generateSecretKey, finalizeEvent } from "nostr-tools/pure";
import type { NostrEvent } from "../../types/nostr";
import { getSigner, getSignerTimeoutMs } from "../nostr/loginFlow";
import { signingQueue } from "../nostr/signingQueue";
import { relayManager } from "../nostr/relayManager";
import { fetchRelayList } from "../nostr/nip65";
import { BOOTSTRAP_RELAYS } from "../nostr/constants";
import { isReplaceable } from "../nostr/replaceable";
import { invoiceLifetime, invoiceMsat } from "./bolt11";
import {
  commentLimit,
  commentTooLong,
  resolveZapEndpoint,
  requestZapInvoice,
  requestPlainInvoice,
} from "./lnurl";

const MAX_ZAP_RELAYS = 8;
const RECIPIENT_RELAY_WAIT_MS = 4000;

const ACCOUNT_CHANGED = "The account changed. Nothing was paid.";

/** Gather relays where the recipient's wallet should publish the kind:9735 receipt. */
async function gatherZapRelays(recipientPubkey: string): Promise<string[]> {
  const set = new Set<string>();
  for (const conn of relayManager.getWriteRelays()) set.add(conn.url);

  const recipientRelays = await new Promise<string[]>((resolve) => {
    let done = false;
    const subId = fetchRelayList(recipientPubkey, (entries) => {
      if (done) return;
      done = true;
      resolve(entries.filter((e) => e.mode !== "read").map((e) => e.url));
    });
    setTimeout(() => {
      if (done) return;
      done = true;
      relayManager.closeSubscription(subId);
      resolve([]);
    }, RECIPIENT_RELAY_WAIT_MS);
  });
  for (const url of recipientRelays) set.add(url);

  if (set.size === 0) for (const url of BOOTSTRAP_RELAYS) set.add(url);
  return [...set].slice(0, MAX_ZAP_RELAYS);
}

/**
 * Build a kind:9734 zap request and sign it. NOT published to relays — it's sent to the
 * LNURL callback. `anonymous` signs with a throwaway key instead of the user's signer.
 *
 * It is a statement by `account`, in that person's words. Another account may have been
 * switched to by the time it is signed, and must not sign it.
 */
export async function buildAndSignZapRequest(opts: {
  account?: string;
  recipientPubkey: string;
  amountMsat: number;
  relays: string[];
  comment?: string;
  event?: NostrEvent;
  lnurlBech32: string;
  anonymous?: boolean;
}): Promise<NostrEvent> {
  const { event } = opts;
  const tags = [
    ["p", opts.recipientPubkey],
    ["amount", String(opts.amountMsat)],
    ["relays", ...opts.relays],
    ["lnurl", opts.lnurlBech32],
  ];
  if (event) {
    tags.push(["e", event.id], ["k", String(event.kind)]);
    if (isReplaceable(event.kind)) {
      const d = event.kind >= 30000 ? event.tags.find((t) => t[0] === "d")?.[1] : "";
      tags.push(["a", `${event.kind}:${event.pubkey}:${d ?? ""}`]);
    }
  }
  const template = {
    kind: 9734,
    created_at: Math.floor(Date.now() / 1000),
    content: opts.comment ?? "",
    tags,
  };

  if (opts.anonymous) {
    const sk = generateSecretKey();
    return finalizeEvent(template, sk) as unknown as NostrEvent;
  }

  const signer = getSigner();
  if (!signer) throw new Error("Not logged in.");
  const signed = await signingQueue.enqueue(async () => {
    const pubkey = await signer.getPublicKey();
    if (pubkey !== opts.account) throw new Error(ACCOUNT_CHANGED);
    return signer.signEvent({ ...template, pubkey });
  }, getSignerTimeoutMs());
  // An extension signs as whoever is chosen in it at that moment.
  if (signed.pubkey !== opts.account) throw new Error(ACCOUNT_CHANGED);
  return signed;
}

export interface ZapParams {
  /** Who zaps: the account that was active when they said so. Not used for `anonymous`. */
  account?: string;
  recipientPubkey: string;
  amountSats: number;
  comment?: string;
  event?: NostrEvent;
  lud16?: string;
  lnurl?: string;
  anonymous?: boolean;
}

/** An invoice for a zap, checked and ready to be paid. */
export interface ZapInvoice {
  bolt11: string;
  amountMsat: number;
  /** When (ms) it has run out, for certain: counted from when it came, not from the time
   *  in it, which is from a clock that need not agree with this one. */
  goodUntil: number;
}

/**
 * Resolve the endpoint, sign the 9734, fetch the invoice and check it. This pays
 * nothing, so when it throws nothing was paid.
 */
export async function prepareZap(params: ZapParams): Promise<ZapInvoice> {
  const { recipientPubkey, comment } = params;
  const amountMsat = Math.round(params.amountSats * 1000);
  if (amountMsat <= 0) throw new Error("Enter an amount greater than zero.");

  const endpoint = await resolveZapEndpoint({
    lud16: params.lud16,
    lnurl: params.lnurl,
  });

  if (endpoint.minSendable && amountMsat < endpoint.minSendable) {
    throw new Error(`Minimum is ${Math.ceil(endpoint.minSendable / 1000)} sats.`);
  }
  if (endpoint.maxSendable && amountMsat > endpoint.maxSendable) {
    throw new Error(`Maximum is ${Math.floor(endpoint.maxSendable / 1000)} sats.`);
  }
  // Said, not cut: half a message is not what they wrote.
  const limit = commentLimit(endpoint);
  if (comment && comment.length > limit) throw new Error(commentTooLong(limit));

  let bolt11: string;
  if (endpoint.allowsNostr) {
    const zapRequest = await buildAndSignZapRequest({
      account: params.account,
      recipientPubkey,
      amountMsat,
      relays: await gatherZapRelays(recipientPubkey),
      comment,
      event: params.event,
      lnurlBech32: endpoint.lnurlBech32,
      anonymous: params.anonymous,
    });
    bolt11 = await requestZapInvoice({
      callback: endpoint.callback,
      amountMsat,
      zapRequest,
      lnurlBech32: endpoint.lnurlBech32,
    });
  } else {
    bolt11 = await requestPlainInvoice(endpoint.callback, amountMsat, comment);
  }

  // #10 — amount-tampering guard. The BOLT11 comes from the recipient's LNURL
  // server (untrusted: derived from profile lud16/lud06). NIP-47 pay_invoice pays
  // whatever amount is encoded in the invoice, so a malicious/compromised provider
  // could return an invoice for ANY amount. Verify the invoice encodes exactly what
  // we asked for, and reject zero-amount invoices, BEFORE paying.
  const invoiced = invoiceMsat(bolt11);
  if (!invoiced) {
    throw new Error("The Lightning provider returned a zero-amount invoice. Zap cancelled — nothing was paid.");
  }
  if (invoiced !== amountMsat) {
    const sats = (msat: number) => (msat / 1000).toLocaleString();
    throw new Error(
      `Invoice amount mismatch: requested ${sats(amountMsat)} sats but the provider's invoice is for ${sats(invoiced)} sats. Zap cancelled — nothing was paid.`,
    );
  }
  return { bolt11, amountMsat, goodUntil: Date.now() + invoiceLifetime(bolt11) * 1000 };
}
