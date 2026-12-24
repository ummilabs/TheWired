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

/** What the wallet answered when it was told to pay, where that proves nothing by itself. */
type Said = "paid" | "failed" | undefined;

/** What became of a payment, as far as the wallet could be made to say. */
export type PaymentResult =
  | { state: "paid" }
  /** The wallet says that the invoice was not paid. */
  | { state: "failed"; reason: string }
  /** The wallet did nothing with this request, or never got it. That says nothing about an
   *  earlier request to pay the same invoice. */
  | { state: "refused"; reason: string }
  | {
      state: "unknown";
      reason: string;
      /** Whether the wallet says that it is still sending. Undefined: it did not answer. */
      sending?: boolean;
      /** Hand it back to `checkPayment`. */
      said?: Said;
      /** Until then (ms) the wallet may still take up the request. */
      openUntil?: number;
    };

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

/** Said of an invoice that was paid before. Not "already being paid", "already pending". */
const ALREADY_PAID = /already[ _]?(been )?(paid|settled)/i;

/** Pay an invoice from a specific wallet. `again`: a wallet was told to pay it before.
 *  Never rejects: see `PaymentResult`. */
export async function payInvoice(
  walletId: string,
  invoice: string,
  amountMsat: number,
  again = false,
): Promise<PaymentResult> {
  const client = clients.get(walletId);
  if (!client) return { state: "refused", reason: "Selected wallet isn't connected." };
  try {
    if (await client.payInvoice(invoice, amountMsat)) return paid(walletId);
  } catch (e) {
    const { outcome, code, message, openUntil } =
      e instanceof NwcError ? e : new NwcError(messageOf(e), "unknown");
    const refused: PaymentResult = { state: "refused", reason: message };
    if (outcome === "not-sent") {
      setOffline(walletId, client, message);
      return refused;
    }
    if (again && ALREADY_PAID.test(message)) return paid(walletId);
    if (outcome === "refused" && !again) return refused;
    const said = code === "PAYMENT_FAILED" ? "failed" : undefined;
    const result = await checkPayment(walletId, invoice, said, code && message);
    if (result.state !== "unknown") return result;
    // "Not enough balance" can also mean that the first try went through. Only when the
    // wallet's records do not say so is it about this request alone.
    return outcome === "refused" && !result.sending ? refused : { ...result, openUntil };
  }
  return checkPayment(walletId, invoice, "paid");
}

function paid(walletId: string): PaymentResult {
  void refreshBalance(walletId);
  return { state: "paid" };
}

/**
 * Ask the wallet what became of a payment. Its records decide; where they say nothing,
 * what it `said` when it was told to pay does. `words`: the ones it said that in.
 * Never rejects.
 */
export async function checkPayment(
  walletId: string,
  invoice: string,
  said?: Said,
  words?: string,
): Promise<PaymentResult> {
  // Right after a login the wallets are still being read. One that is missing afterwards was
  // removed, and has no say any more; where they could not be read, that is not known.
  const sending = await loading.then(() => false, () => undefined);
  const client = clients.get(walletId);
  if (!client) {
    const reason = "This wallet isn't connected, so it can't be asked.";
    return { state: "unknown", reason, said, sending };
  }
  let found: InvoiceState;
  try {
    found = await client.lookupInvoice(invoice);
  } catch (e) {
    const reason = messageOf(e);
    setOffline(walletId, client, reason);
    return { state: "unknown", reason: words || reason, said };
  }
  if (found === "paid") return paid(walletId);
  if (said === "paid" && (found === "silent" || found === "not-found")) return paid(walletId);
  if (found === "failed" || (said === "failed" && found === "not-found")) {
    return { state: "failed", reason: words || "Your wallet says that this payment failed." };
  }
  if (found === "pending") {
    // What it said before, it said too early: from now on that decides nothing.
    return { state: "unknown", reason: "Your wallet is still sending this payment.", sending: true };
  }
  const reason =
    words ||
    (found === "not-found"
      ? "Your wallet has no record of this payment."
      : "Your wallet can't say what became of this payment.");
  return { state: "unknown", reason, said, sending: false };
}

/** Close every client and forget the connection secrets: logout, account switch. */
export function resetWalletManager(): void {
  for (const client of clients.values()) client.close();
  clients.clear();
  uris.clear();
  session = null;
  store.dispatch(clearWallets());
}
