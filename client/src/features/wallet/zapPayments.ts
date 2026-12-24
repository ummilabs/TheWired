/**
 * Zaps that are under way, kept outside the dialog that started them. A payment goes on
 * when the dialog is closed, and a dialog opened again has to show that payment: a form
 * with a Zap button would have people pay twice.
 *
 * What this file is about is `unknown`: the wallet was told to pay, and nobody knows
 * whether it did. That ends when the wallet can say, or when the person looked into
 * their wallet and says it was not paid. It never turns into a second try by itself.
 *
 * In memory only: what somebody paid is not for Redux, storage or a log.
 */
import { prepareZap, type ZapParams } from "../../lib/lightning/zap";
import { store } from "../../store";
import { addNotification } from "../../store/slices/notificationSlice";
import { checkPayment, payInvoice, type PaymentResult } from "./walletManager";
import type { ZapTarget } from "./WalletProvider";

interface Zap {
  account: string;
  walletId: string;
  /** Who gets it, for the toast. */
  recipient: string;
  amountSats: number;
  comment?: string;
}

export type ZapPayment = Zap &
  (
    | { phase: "sending" }
    | { phase: "sent" }
    /** Nothing was paid. An empty reason: the person said so themselves. */
    | { phase: "failed"; reason: string }
    | {
        phase: "unknown";
        reason: string;
        invoice: string;
        refusal?: string;
        /** Until then (ms) the wallet may still carry it out. */
        openUntil: number;
        checking: boolean;
      }
  );

const payments = new Map<string, ZapPayment>();
const watchers = new Map<string, Set<() => void>>();

/** One payment at a time per account and target. */
export function zapKey(account: string, target: ZapTarget): string {
  return `${account}:${target.event?.id ?? target.recipientPubkey}`;
}

export function zapPayment(key: string): ZapPayment | undefined {
  return payments.get(key);
}

/** Be told when the payment changes. A dialog does this for as long as it is open. */
export function watchZap(key: string, onChange: () => void): () => void {
  const open = watchers.get(key) ?? new Set();
  watchers.set(key, open.add(onChange));
  return () => {
    open.delete(onChange);
    if (open.size > 0) return;
    watchers.delete(key);
    // It was seen. The next dialog starts afresh.
    const phase = payments.get(key)?.phase;
    if (phase === "sent" || phase === "failed") payments.delete(key);
  };
}

function put(key: string, payment: ZapPayment): void {
  const open = watchers.get(key);
  if (open || payment.phase === "sending" || payment.phase === "unknown") {
    payments.set(key, payment);
  } else {
    payments.delete(key); // a toast says it
  }
  open?.forEach((onChange) => onChange());
}

let toasts = 0;

/** Feedback on the person's own zap: a toast, not a bell entry. */
function toast(zap: Zap, title: string, note = ""): void {
  if (store.getState().identity.pubkey !== zap.account) return;
  store.dispatch(
    addNotification({
      // Counted as well: a lost connection ends several payments in one moment.
      id: `zap-${Date.now()}-${toasts++}`,
      type: "zap",
      title,
      body: `${zap.amountSats.toLocaleString()} sats to ${zap.recipient}${note}`,
      timestamp: Date.now(),
      ephemeral: true,
    }),
  );
}

function settle(key: string, zap: Zap, result: PaymentResult, invoice = ""): void {
  // With the dialog open, only what it closes itself on needs a toast.
  const unseen = !watchers.has(key);
  if (result.state === "paid") {
    put(key, { ...zap, phase: "sent" });
    toast(zap, "⚡ Zap sent");
  } else if (result.state === "failed") {
    put(key, { ...zap, phase: "failed", reason: result.reason });
    if (unseen) toast(zap, "Zap failed", `: ${result.reason}`);
  } else {
    const { reason, refusal, openUntil = 0 } = result;
    put(key, { ...zap, phase: "unknown", reason, refusal, openUntil, invoice, checking: false });
    if (unseen) toast(zap, "Zap not confirmed", ". Check your wallet before you send it again.");
  }
}

/** Send a zap, unless one to the same target is still open. Never rejects. */
export async function startZap(
  key: string,
  zap: Zap,
  params: Omit<ZapParams, "amountSats" | "comment">,
): Promise<void> {
  const phase = payments.get(key)?.phase;
  if (phase === "sending" || phase === "unknown") return;
  put(key, { ...zap, phase: "sending" });
  let prepared;
  try {
    prepared = await prepareZap({ ...params, amountSats: zap.amountSats, comment: zap.comment });
  } catch (e) {
    const reason = e instanceof Error && e.message ? e.message : "The zap could not be prepared.";
    settle(key, zap, { state: "failed", reason });
    return;
  }
  const { invoice, amountMsat } = prepared;
  settle(key, zap, await payInvoice(zap.walletId, invoice, amountMsat), invoice);
}

/** Ask the wallet once more what became of a payment that is `unknown`. */
export async function checkZap(key: string): Promise<void> {
  const payment = payments.get(key);
  if (payment?.phase !== "unknown" || payment.checking) return;
  put(key, { ...payment, checking: true });
  const { walletId, invoice, refusal, openUntil } = payment;
  const result = await checkPayment(walletId, invoice, refusal);
  settle(key, payment, result.state === "unknown" ? { ...result, openUntil } : result, invoice);
}

/** The person looked and says it was not paid. Not taken while the wallet may still
 *  carry it out: what they see there could change. */
export function zapWasNotPaid(key: string): void {
  const payment = payments.get(key);
  if (payment?.phase !== "unknown" || payment.checking || Date.now() < payment.openUntil) return;
  put(key, { ...payment, phase: "failed", reason: "" });
}
