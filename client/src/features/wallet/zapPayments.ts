/**
 * Zaps that are under way, kept outside the dialog that started them. A payment goes on
 * when the dialog is closed, and a dialog opened again has to show that payment: a form
 * with a Zap button would have people pay twice.
 *
 * Wallets do not always know what became of a payment, and some say that it failed while it
 * is still under way. What holds whatever they say: a Lightning invoice is paid only once.
 * So as long as the invoice of a zap that failed, or may have failed, can still be paid,
 * trying again pays that same invoice. A new one is fetched when it has run out, and only
 * after the wallet, or the person who looked there, said that it was not paid.
 *
 * In memory only: what somebody paid is not for Redux, storage or a log.
 */
import { prepareZap, type ZapInvoice, type ZapParams } from "../../lib/lightning/zap";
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
  /** Set once a wallet is told to pay it. */
  invoice?: ZapInvoice;
}

export type ZapPayment = Zap &
  (
    | { phase: "sending" }
    | { phase: "sent" }
    /** Not paid, by all that is known. An empty reason: the person said so themselves. */
    | { phase: "failed"; reason: string }
    | ({ phase: "unknown"; checking: boolean } & Omit<
        Extract<PaymentResult, { state: "unknown" }>,
        "state"
      >)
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

/** Whether the wallet is still at it, or may take it up yet. Then all that helps is to ask
 *  it again. */
export function isBusy(payment: ZapPayment, now = Date.now()): boolean {
  if (payment.phase !== "unknown") return payment.phase === "sending";
  return !!payment.sending || now < (payment.openUntil ?? 0);
}

/** Whether the invoice of the last try can be given to a wallet again. While it can, there
 *  is no other one to pay. */
export function canRetry(payment: ZapPayment | undefined, now = Date.now()): boolean {
  if (!payment?.invoice || payment.phase === "sent" || isBusy(payment, now)) return false;
  return now < payment.invoice.goodUntil;
}

/** Nothing that the next dialog has to know. */
const isOver = (payment: ZapPayment) =>
  payment.phase === "sent" || (payment.phase === "failed" && !payment.invoice);

/** Be told when the payment changes. A dialog does this for as long as it is open. */
export function watchZap(key: string, onChange: () => void): () => void {
  const open = watchers.get(key) ?? new Set();
  watchers.set(key, open.add(onChange));
  return () => {
    open.delete(onChange);
    if (open.size > 0) return;
    watchers.delete(key);
    // It was seen. The next dialog starts afresh.
    const payment = payments.get(key);
    if (payment && isOver(payment)) payments.delete(key);
  };
}

function put(key: string, payment: ZapPayment): void {
  const open = watchers.get(key);
  if (open || !isOver(payment)) payments.set(key, payment);
  else payments.delete(key); // a toast says it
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

function settle(key: string, zap: Zap, result: PaymentResult): void {
  // With the dialog open, only what it closes itself on needs a toast.
  const unseen = !watchers.has(key);
  if (result.state === "paid") {
    put(key, { ...zap, phase: "sent" });
    toast(zap, "⚡ Zap sent");
  } else if (result.state === "unknown") {
    const { reason, sending, said, openUntil } = result;
    put(key, { ...zap, phase: "unknown", reason, sending, said, openUntil, checking: false });
    if (unseen) toast(zap, "Zap not confirmed", ". Check your wallet before you send it again.");
  } else {
    put(key, { ...zap, phase: "failed", reason: result.reason });
    if (unseen) toast(zap, "Zap failed", `: ${result.reason}`);
  }
}

/**
 * Send a zap: fetch an invoice and pay it. Does nothing while the last zap to the same
 * target is open, or its invoice can still be paid: see `retryZap`. Never rejects.
 */
export async function startZap(
  key: string,
  zap: Omit<Zap, "invoice">,
  params: Omit<ZapParams, "account" | "amountSats" | "comment">,
): Promise<void> {
  const last = payments.get(key);
  if (last && (last.phase === "unknown" || isBusy(last) || canRetry(last))) return;
  put(key, { ...zap, phase: "sending" });
  if (last?.phase === "failed" && last.invoice) {
    // By now the wallet may know better than when it called this one failed.
    const before = await checkPayment(last.walletId, last.invoice.bolt11);
    if (before.state === "paid" || (before.state === "unknown" && before.sending)) {
      settle(key, last, before);
      return;
    }
  }
  let invoice: ZapInvoice;
  try {
    const { account, amountSats, comment } = zap;
    invoice = await prepareZap({ ...params, account, amountSats, comment });
  } catch (e) {
    const reason = e instanceof Error && e.message ? e.message : "The zap could not be prepared.";
    settle(key, zap, { state: "failed", reason });
    return;
  }
  const { bolt11, amountMsat } = invoice;
  settle(key, { ...zap, invoice }, await payInvoice(zap.walletId, bolt11, amountMsat));
}

/** Have the invoice of the last try paid once more. For a zap that failed, any wallet will
 *  do; for one that is `unknown` it is the wallet that was told to pay it. */
export async function retryZap(key: string, walletId?: string): Promise<void> {
  const last = payments.get(key);
  if (!last?.invoice || !canRetry(last) || (last.phase === "unknown" && last.checking)) return;
  const zap: Zap = last.phase === "failed" && walletId ? { ...last, walletId } : last;
  put(key, { ...zap, phase: "sending" });
  const { bolt11, amountMsat } = last.invoice;
  const result = await payInvoice(zap.walletId, bolt11, amountMsat, true);
  // That the wallet did nothing this time does not tell what it did the first time.
  const open = last.phase === "unknown" && result.state === "refused";
  settle(key, zap, open ? { ...last, state: "unknown", reason: result.reason } : result);
}

/** Ask the wallet once more what became of a payment that is `unknown`. */
export async function checkZap(key: string): Promise<void> {
  const payment = payments.get(key);
  if (payment?.phase !== "unknown" || payment.checking || !payment.invoice) return;
  put(key, { ...payment, checking: true });
  const { walletId, invoice, said, sending, openUntil } = payment;
  const result = await checkPayment(walletId, invoice.bolt11, said);
  // Without an answer, the wallet's last word stands.
  if (result.state === "unknown") settle(key, payment, { ...result, openUntil, sending: result.sending ?? sending });
  else settle(key, payment, result);
}

/** The person looked and says it was not paid. Not taken while the wallet is at it: what
 *  they saw there can change. */
export function zapWasNotPaid(key: string): void {
  const payment = payments.get(key);
  if (payment?.phase !== "unknown" || payment.checking || isBusy(payment)) return;
  put(key, { ...payment, phase: "failed", reason: "" });
}
