/**
 * Module-singleton owner of every NWC client for the active account. Decoupled from
 * React: dispatches directly to Redux so the auto-load (on login), explicit add/
 * remove (from settings), and pay path (from ZapModal) share one source of truth.
 *
 * Multi-wallet model: storage is a single blob per account (`nwc_wallets_<pubkey>`)
 * holding `[{id, label, uri}]` + `defaultWalletId`. URIs stay in memory + the keychain
 * — never in Redux (which is exposed to devtools). The wallet slice carries only
 * non-secret display data.
 */
import { nanoid } from "nanoid";
import { store } from "../../store";
import {
  addWalletEntry,
  updateWalletEntry,
  removeWalletEntry,
  setDefaultWalletId,
  clearWallets,
} from "../../store/slices/walletSlice";
import {
  getSecret,
  setSecret,
  deleteSecret,
  nwcWalletsKey,
} from "../../lib/nostr/secretStore";
import { NwcClient, NwcError, parseNwcUri, type InvoiceState } from "../../lib/lightning/nwcClient";

interface StoredWallet {
  id: string;
  label: string;
  uri: string;
}

interface StoredConfig {
  wallets: StoredWallet[];
  defaultWalletId: string | null;
}

const clients = new Map<string, NwcClient>();
const uris = new Map<string, string>(); // id → URI (kept here, NEVER in Redux)
/** The account whose wallets these are. A new object for every login: work begun under an
 *  earlier one, of the same account too, can tell that its time is over. */
let session: { readonly pubkey: string } | null = null;
/** The read of the active account's saved wallets. Rejects when the keychain can't be read. */
let loading: Promise<void> = Promise.resolve();

const ACCOUNT_CHANGED = "The account changed. Connect the wallet again.";

/** A wallet that was told to pay an invoice, and may have it still: what is known by now. */
export interface Told {
  walletId: string;
  /** `failed`: not paid, by the wallet's word or by that of the person who looked there. */
  state: "failed" | "unknown";
  reason: string;
  /** It is the person who said so. That holds without the wallet; its own word may have come
   *  too early. */
  seen?: boolean;
  /** Whether the wallet says that it is still sending. "perhaps": it may only mean that the
   *  invoice is open. */
  sending?: boolean | "perhaps";
  /** What it answered when it was told to pay, where that proves nothing by itself. */
  said?: "paid" | "failed";
  /** Until then (ms) it may still take up the request, which it never answered. */
  openUntil?: number;
  /** It was not the first request to pay this invoice. */
  again?: boolean;
}

/** What came of a request to pay, or of a question about it. */
export type PaymentResult =
  /** `refused`: the wallet did nothing, or never got the request. It does not have the invoice. */
  | { state: "paid" | "refused"; reason: string }
  | Told;

async function loadConfig(pubkey: string): Promise<StoredConfig | null> {
  const raw = await getSecret(nwcWalletsKey(pubkey));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredConfig;
    if (parsed && Array.isArray(parsed.wallets)) return parsed;
  } catch {
    /* corrupt blob */
  }
  return null;
}

async function persistConfig(pubkey: string): Promise<void> {
  const state = store.getState().wallet;
  const wallets: StoredWallet[] = [];
  for (const entry of Object.values(state.wallets)) {
    const uri = uris.get(entry.id);
    if (uri) wallets.push({ id: entry.id, label: entry.label, uri });
  }
  if (wallets.length === 0) {
    await deleteSecret(nwcWalletsKey(pubkey));
    return;
  }
  const cfg: StoredConfig = {
    wallets,
    defaultWalletId: state.defaultWalletId,
  };
  await setSecret(nwcWalletsKey(pubkey), JSON.stringify(cfg));
}

function hostFromRelay(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Show a wallet as offline, unless this client is no longer the wallet's client. */
function setOffline(id: string, client: NwcClient, lastError: string): void {
  if (clients.get(id) !== client) return;
  store.dispatch(updateWalletEntry({ id, patch: { status: "error", lastError } }));
}

const messageOf = (e: unknown) =>
  e instanceof Error && e.message ? e.message : "Couldn't reach your wallet.";

async function fetchBalance(id: string, client: NwcClient): Promise<void> {
  try {
    const { balance } = await client.getBalance();
    if (clients.get(id) !== client) return;
    store.dispatch(
      updateWalletEntry({
        id,
        patch: { status: "connected", balanceMsat: balance },
      }),
    );
  } catch (e) {
    setOffline(id, client, messageOf(e));
    throw e;
  }
}

/** Connect a wallet, in place of the client it had, and check it with a get_balance
 *  round trip. The client is in `clients` from the start: one that is still connecting
 *  has to be closed as well when the wallet or the account goes away. */
async function connectAndVerify(id: string, uri: string): Promise<void> {
  store.dispatch(updateWalletEntry({ id, patch: { status: "connecting" } }));
  clients.get(id)?.close();
  const client = NwcClient.fromUri(uri, {
    onClose: () =>
      setOffline(id, client, "Lost the connection to your wallet's relay. Trying again."),
    onRestored: () => void refreshBalance(id),
  });
  clients.set(id, client);
  // Balance updates, when the wallet sends notifications. This also keeps the client
  // connected: from here on it dials a relay that dropped again by itself.
  client.startNotifications(() => void refreshBalance(id)).catch(() => {});
  await fetchBalance(id, client);
}

/** Forget a wallet: its connection, its secret and its entry. */
function dropWallet(id: string): void {
  clients.get(id)?.close();
  clients.delete(id);
  uris.delete(id);
  store.dispatch(removeWalletEntry(id));
}

/** Auto-load every stored wallet for the active account (on login / account switch). */
export function loadWalletsForAccount(pubkey: string): Promise<void> {
  resetWalletManager();
  const mine = (session = { pubkey });
  loading = loadStoredWallets(mine);
  return loading;
}

async function loadStoredWallets(mine: { readonly pubkey: string }): Promise<void> {
  const cfg = await loadConfig(mine.pubkey);
  // The account changed while its secrets were read: these are somebody else's wallets.
  if (session !== mine || !cfg || cfg.wallets.length === 0) return;

  for (const stored of cfg.wallets) {
    let parsed;
    try {
      parsed = parseNwcUri(stored.uri);
    } catch {
      continue; // skip malformed entries
    }
    uris.set(stored.id, stored.uri);
    store.dispatch(
      addWalletEntry({
        id: stored.id,
        label: stored.label,
        walletPubkey: parsed.walletPubkey,
        relayUrl: parsed.relayUrl,
        status: "connecting",
        balanceMsat: null,
        lastError: null,
      }),
    );
    // Fire-and-forget per wallet so one slow/offline wallet doesn't block the rest.
    void connectAndVerify(stored.id, stored.uri).catch(() => {
      /* status was already updated to "error" */
    });
  }

  const desiredDefault =
    cfg.defaultWalletId && cfg.wallets.some((w) => w.id === cfg.defaultWalletId)
      ? cfg.defaultWalletId
      : cfg.wallets[0].id;
  store.dispatch(setDefaultWalletId(desiredDefault));
}

/** Connect a new wallet for the active account. Validates by attempting `get_balance`;
 *  rolls back the slice entry if the connect fails. */
export async function addWallet(uri: string, label?: string): Promise<void> {
  const mine = session;
  if (!mine) throw new Error("Log in before connecting a wallet.");
  const trimmed = uri.trim();
  const parsed = parseNwcUri(trimmed); // throws on malformed
  // Saving writes the whole list, so the one that is stored has to be known first. Where it
  // could not be read, that is tried again: the keychain may be unlocked by now.
  const read = loading;
  await read
    .catch(() => {
      // Of two that wait here, the first reads for both.
      if (session === mine && loading === read) loading = loadStoredWallets(mine);
      return loading;
    })
    .catch(() => {
      throw new Error("Your saved wallets can't be read. Unlock your keychain and try again.");
    });
  if (session !== mine) throw new Error(ACCOUNT_CHANGED);
  const id = nanoid(8);
  const finalLabel = (label?.trim() || hostFromRelay(parsed.relayUrl)).slice(0, 60);
  uris.set(id, trimmed);
  store.dispatch(
    addWalletEntry({
      id,
      label: finalLabel,
      walletPubkey: parsed.walletPubkey,
      relayUrl: parsed.relayUrl,
      status: "connecting",
      balanceMsat: null,
      lastError: null,
    }),
  );
  try {
    await connectAndVerify(id, trimmed);
    // Reset meanwhile: what is loaded now is another account's list.
    if (!clients.has(id)) throw new Error(ACCOUNT_CHANGED);
    // First wallet ever → become default automatically.
    if (!store.getState().wallet.defaultWalletId) {
      store.dispatch(setDefaultWalletId(id));
    }
    await persistConfig(mine.pubkey);
  } catch (e) {
    // Roll back so the failed add doesn't litter the list.
    dropWallet(id);
    throw e;
  }
}

/** Remove a wallet entirely (closes the client + drops the URI from storage). */
export async function removeWallet(id: string): Promise<void> {
  dropWallet(id);
  if (session) await persistConfig(session.pubkey);
}

/** Mark a wallet as the default ZapModal pick. Persists to the stored config. */
export async function setDefaultWallet(id: string): Promise<void> {
  if (!store.getState().wallet.wallets[id]) return;
  store.dispatch(setDefaultWalletId(id));
  if (session) await persistConfig(session.pubkey);
}

/** Retry connecting a specific wallet (e.g. after the relay came back). */
export async function reconnectWallet(id: string): Promise<void> {
  const uri = uris.get(id);
  if (!uri) throw new Error("Wallet not found.");
  await connectAndVerify(id, uri);
}

/** Pull the current balance for one wallet, connecting it first if it has to. An offline
 *  wallet that answers is online again. */
export async function refreshBalance(id: string): Promise<void> {
  const client = clients.get(id);
  if (client) await fetchBalance(id, client).catch(() => {}); // shown as the wallet's status
}

/** Said of an invoice that was paid before. */
const ALREADY_PAID = /already[ _]?(been )?(paid|settled)/i;
/** Said of a payment that has not ended. Then it is neither paid nor failed, whatever else
 *  is in the message: Electrum's is "Invoice already paid or payment in progress". */
const UNDER_WAY = /progress|pending|flight|transition/i;

/** Pay an invoice from a specific wallet. `told`: who was told to pay it before.
 *  Never rejects: see `PaymentResult`. */
export async function payInvoice(
  walletId: string,
  invoice: string,
  amountMsat: number,
  told: readonly Told[] = [],
): Promise<PaymentResult> {
  const last = told.find((t) => t.walletId === walletId);
  // That it did nothing this time does not tell what it did the last time.
  const refused = (reason: string): PaymentResult =>
    last ? { ...last, reason } : { state: "refused", reason };
  const client = clients.get(walletId);
  if (!client) return refused("Selected wallet isn't connected.");

  const mine: Told = { walletId, state: "unknown", reason: "", again: told.length > 0 };
  try {
    const answer = await client.payInvoice(invoice, amountMsat);
    if (answer === "proven") return paid(walletId);
    if (answer === "claimed") mine.said = "paid";
  } catch (e) {
    const { outcome, code, message, openUntil } =
      e instanceof NwcError ? e : new NwcError(messageOf(e), "unknown");
    if (outcome === "not-sent") {
      setOffline(walletId, client, message);
      return refused(message);
    }
    const ended = !UNDER_WAY.test(message);
    if (ended && mine.again && ALREADY_PAID.test(message)) {
      mine.said = "paid";
    } else if (outcome === "refused") {
      if (!last) return refused(message);
      // "Not enough balance" can also mean that the first try went through. Only when the
      // wallet's records do not say so is it about this request alone.
      const result = await checkPayment(mine, invoice, message);
      return result.state === "unknown" && !result.sending ? refused(message) : result;
    } else if (ended && code === "PAYMENT_FAILED" && last?.state !== "unknown") {
      // About this try. One before it that nobody has answered for stays open.
      mine.said = "failed";
    }
    mine.openUntil = openUntil;
    return checkPayment(mine, invoice, code && message);
  }
  return checkPayment(mine, invoice);
}

function paid(walletId: string): PaymentResult {
  void refreshBalance(walletId);
  return { state: "paid", reason: "" };
}

/**
 * Ask a wallet what became of a payment. Its records decide; where they say nothing, what
 * it `said` when it was told to pay does. `words`: the ones it said that in. Never rejects,
 * and is never `refused`.
 */
export async function checkPayment(
  last: Told,
  invoice: string,
  words?: string,
): Promise<PaymentResult> {
  const { walletId, said, again, openUntil } = last;
  const unheard = (reason: string, sending = last.sending): Told =>
    last.seen ? last : { ...last, state: "unknown", reason: words || reason, sending };
  // Right after a login the wallets are still being read. One that is missing afterwards was
  // removed, and has no say any more; where they could not be read, that is not known.
  const read = await loading.then(() => true, () => false);
  const client = clients.get(walletId);
  if (!client) {
    return unheard("This wallet isn't connected, so it can't be asked.", read ? false : undefined);
  }
  let found: InvoiceState;
  try {
    found = await client.lookupInvoice(invoice);
  } catch (e) {
    setOffline(walletId, client, messageOf(e));
    return unheard(messageOf(e));
  }
  if (found === "paid") return paid(walletId);
  if (found === "pending" || found === "unpaid") {
    // What it said before, it said too early: from now on that decides nothing.
    const reason =
      found === "pending"
        ? "Your wallet is still sending this payment."
        : "Your wallet says that this invoice is not paid yet.";
    const sending = found === "pending" || "perhaps";
    return { walletId, state: "unknown", reason, sending, again, openUntil };
  }
  if (last.state === "failed") return last;
  if (said === "paid" && (found === "silent" || found === "not-found")) return paid(walletId);
  // As long as the wallet may still take up a second request, "failed" can be its record of
  // the first. And one that contradicts what the wallet said settles nothing.
  const early = again && Date.now() < (openUntil ?? 0);
  if (
    (found === "failed" && said !== "paid" && !early) ||
    (found === "not-found" && said === "failed")
  ) {
    const reason = words || "Your wallet says that this payment failed.";
    return { walletId, state: "failed", reason, said: "failed" };
  }
  const reason =
    words ||
    (found === "not-found"
      ? "Your wallet has no record of this payment."
      : "Your wallet can't say what became of this payment.");
  return { walletId, state: "unknown", reason, said, again, openUntil, sending: false };
}

/** Close every client and forget the connection secrets: logout, account switch. */
export function resetWalletManager(): void {
  for (const client of clients.values()) client.close();
  clients.clear();
  uris.clear();
  session = null;
  store.dispatch(clearWallets());
}
