/**
 * Zaps that are under way, kept outside the dialog that started them. A payment goes on
 * when the dialog is closed, and a dialog opened again has to show that payment: a form
 * with a Zap button would have people pay twice.
 *
 * Wallets do not always know what became of a payment, and some say that it failed while it
 * is still under way. What holds whatever they say: a Lightning invoice is paid only once.
 * So a zap keeps the list of wallets that may have its invoice (`told`). One gets on it when
 * it is told to pay, and off it only by proving that it did nothing.
 * - Nobody on the list: nobody can pay this invoice, which the app shows to no one. The zap
 *   can be changed and sent at once, with a new invoice.
 * - Otherwise trying again pays the same invoice, from whatever wallet. A new one is fetched
 *   when it has run out, and only after every wallet on the list has been asked. Where one
 *   can't be, the person has to say that it was not paid.
 *
 * The payments are kept in memory only, not in Redux, storage or a log.
 */
import { prepareZap, type ZapInvoice, type ZapParams } from "../../lib/lightning/zap";
import { store } from "../../store";
import {
  addNotification,
  dndActive,
  type InAppNotification,
} from "../../store/slices/notificationSlice";
import { checkPayment, payInvoice, type Told } from "./walletManager";
import type { ZapTarget } from "./WalletProvider";

interface Zap {
  account: string;
  /** The wallet it was last tried from. */
  walletId: string;
  /** Who gets it, for the toast. */
  recipient: string;
  /** What a click on the toast opens: the note, or the profile. */
  opens: Pick<InAppNotification, "noteId" | "actorPubkey">;
  amountSats: number;
  comment?: string;
  /** Set for as long as a wallet may have it. */
  invoice?: ZapInvoice;
  /** The wallets that may have the invoice, the last one told first. */
  told: Told[];
}

export type ZapPayment = Zap &
  (
    | { phase: "sending" }
    | { phase: "sent" }
    /** Not paid, by all that is known. An empty reason: the person said so themselves. */
    | { phase: "failed"; reason: string }
    /** `open`: the wallet that has to be heard first. */
    | { phase: "unknown"; open: Told; checking: boolean }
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
function isBusy(payment: ZapPayment, now = Date.now()): boolean {
  if (payment.phase !== "unknown") return payment.phase === "sending";
  const { sending, openUntil = 0 } = payment.open;
  return sending === true || now < openUntil;
}

/** Whether the invoice of the last try can be given to a wallet again. While it can, there
 *  is no other one to pay. */
export function canRetry(payment: ZapPayment | undefined, now = Date.now()): boolean {
  if (!payment?.invoice || payment.phase === "sent" || isBusy(payment, now)) return false;
  return now < payment.invoice.goodUntil;
}

/** Whether the person may say that it was not paid. Not while the wallet is at it, or may
 *  be: what they see there can change. */
export function canDeny(payment: ZapPayment, now = Date.now()): boolean {
  return payment.phase === "unknown" && !payment.open.sending && !isBusy(payment, now);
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

/** Feedback on the person's own zap: a toast. Do Not Disturb keeps toasts away, so what they
 *  have to do something about (`todo`) is then listed in the bell. */
function toast(zap: Zap, title: string, todo = ""): void {
  whenActive(zap.account, () => {
    store.dispatch(
      addNotification({
        ...zap.opens,
        // Counted as well: a lost connection ends several payments in one moment.
        id: `zap-${Date.now()}-${toasts++}`,
        type: "zap",
        title,
        body: `${zap.amountSats.toLocaleString()} sats to ${zap.recipient}${todo}`,
        timestamp: Date.now(),
        ephemeral: !todo || !dndActive(store.getState().notifications.preferences),
      }),
    );
  });
}

/** At once, or as soon as this account is back: nobody else is told about its zaps. A switch
 *  has to be over, because it ends with the saved notifications replacing the list. */
function whenActive(account: string, run: () => void): void {
  const isActive = () => {
    const { pubkey, switchingAccount } = store.getState().identity;
    return pubkey === account && !switchingAccount;
  };
  if (isActive()) return run();
  const stop = store.subscribe(() => {
    if (!isActive()) return;
    stop();
    run();
  });
}

function fail(key: string, zap: Zap, reason: string, asked = zap): void {
  put(key, { ...zap, phase: "failed", reason });
  // With the dialog open, only what it closes itself on needs a toast.
  if (!watchers.has(key)) toast(asked, "Zap failed", `: ${reason}`);
}

/** Draw the conclusion from what the wallets said. */
function settle(key: string, zap: Zap, paid: boolean, reason = ""): void {
  const open =
    zap.told.find((t) => t.sending === true) ?? zap.told.find((t) => t.state === "unknown");
  if (paid) {
    put(key, { ...zap, phase: "sent" });
    toast(zap, "⚡ Zap sent");
  } else if (open) {
    put(key, { ...zap, phase: "unknown", open, checking: false });
    if (!watchers.has(key)) {
      toast(zap, "Zap not confirmed", ". Check your wallet before you send it again.");
    }
  } else {
    fail(key, zap.told.length > 0 ? zap : { ...zap, invoice: undefined }, reason);
  }
}

/** Have the invoice paid from this wallet. */
async function pay(key: string, zap: Zap & { invoice: ZapInvoice }): Promise<void> {
  put(key, { ...zap, phase: "sending" });
  const { walletId, invoice } = zap;
  const result = await payInvoice(walletId, invoice.bolt11, invoice.amountMsat, zap.told);
  const others = zap.told.filter((t) => t.walletId !== walletId);
  const told = "walletId" in result ? [result, ...others] : others;
  settle(key, { ...zap, told }, result.state === "paid", result.reason);
}

/** Ask the wallets on the list what became of the invoice: all of them, or those that have
 *  not said yet. */
async function ask(zap: Zap, { bolt11 }: ZapInvoice, all = false) {
  const results = await Promise.all(
    zap.told.map((t) => (all || t.state === "unknown" ? checkPayment(t, bolt11) : t)),
  );
  const told = results.filter((r) => "walletId" in r);
  return { zap: { ...zap, told }, paid: told.length < results.length };
}

/**
 * Send a zap: fetch an invoice and pay it. Does nothing while the last zap to the same
 * target is open, or its invoice can still be paid: see `retryZap`. Never rejects.
 */
export async function startZap(
  key: string,
  asked: Omit<Zap, "invoice" | "told" | "opens">,
  params: Omit<ZapParams, "account" | "amountSats" | "comment">,
): Promise<void> {
  const last = payments.get(key);
  if (last && (last.phase === "unknown" || isBusy(last) || canRetry(last))) return;
  const opens = { noteId: params.event?.id, actorPubkey: params.recipientPubkey };
  const zap: Zap = { ...asked, opens, told: [] };
  put(key, { ...zap, phase: "sending" });
  let before = zap;
  if (last?.phase === "failed" && last.invoice) {
    // By now a wallet may know better than when it called this one failed.
    const now = await ask(last, last.invoice, true);
    if (now.paid || now.zap.told.some((t) => t.state === "unknown")) {
      settle(key, now.zap, now.paid);
      return;
    }
    before = now.zap;
  }
  let invoice: ZapInvoice;
  try {
    const { account, amountSats, comment } = zap;
    invoice = await prepareZap({ ...params, account, amountSats, comment });
  } catch (e) {
    const reason = e instanceof Error && e.message ? e.message : "The zap could not be prepared.";
    // There is no other invoice yet, so the last one is still what the wallets are asked for.
    fail(key, before, reason, zap);
    return;
  }
  await pay(key, { ...zap, invoice });
}

/** Have the invoice of the last try paid once more. For a zap that failed, any wallet will
 *  do; for one that is `unknown` it is the wallet that has not answered for it. */
export async function retryZap(key: string, walletId?: string): Promise<void> {
  const last = payments.get(key);
  if (!last?.invoice || !canRetry(last) || (last.phase === "unknown" && last.checking)) return;
  const from = last.phase === "unknown" ? last.open.walletId : (walletId ?? last.walletId);
  await pay(key, { ...last, invoice: last.invoice, walletId: from });
}

/** Ask once more what became of a payment that is `unknown`. */
export async function checkZap(key: string): Promise<void> {
  const payment = payments.get(key);
  if (payment?.phase !== "unknown" || payment.checking || !payment.invoice) return;
  put(key, { ...payment, checking: true });
  const { zap, paid } = await ask(payment, payment.invoice);
  settle(key, zap, paid, zap.told.find((t) => t.walletId === payment.open.walletId)?.reason);
}

/** The person looked into the wallet that is `open` and says that it was not paid. */
export function zapWasNotPaid(key: string): void {
  const payment = payments.get(key);
  if (payment?.phase !== "unknown" || payment.checking || !canDeny(payment)) return;
  const { walletId } = payment.open;
  const told = payment.told.map((t): Told =>
    t.walletId === walletId ? { walletId, state: "failed", reason: "", seen: true } : t,
  );
  settle(key, { ...payment, told }, false);
}
