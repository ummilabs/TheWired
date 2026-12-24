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
import { NwcClient, NwcError, parseNwcUri } from "../../lib/lightning/nwcClient";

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
/** The read of the active account's saved wallets. */
let loading: Promise<void> = Promise.resolve();

const ACCOUNT_CHANGED = "The account changed. Connect the wallet again.";

/** How a payment ended, as far as the wallet could be made to say. Paying again is safe
 *  after `failed`, and only then. */
export type PaymentResult =
  | { state: "paid" }
  | { state: "failed"; reason: string }
  /** `refusal`: the wallet's own words, when it did answer, but in a way that leaves open
   *  whether it paid. Hand it back to `checkPayment`.
   *  `openUntil`: until then (ms) the wallet may still carry the payment out. */
  | { state: "unknown"; reason: string; refusal?: string; openUntil?: number };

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
  // Saving writes the whole list, so the one that is stored has to be known first.
  await loading;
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

/** Pay an invoice from a specific wallet. Never rejects: see `PaymentResult`. */
export async function payInvoice(
  walletId: string,
  invoice: string,
  amountMsat: number,
): Promise<PaymentResult> {
  const client = clients.get(walletId);
  if (!client) return { state: "failed", reason: "Selected wallet isn't connected." };
  try {
    await client.payInvoice(invoice, amountMsat);
    void refreshBalance(walletId);
    return { state: "paid" };
  } catch (e) {
    const reason = messageOf(e);
    const { outcome, code, openUntil } =
      e instanceof NwcError ? e : new NwcError(reason, "unknown");
    if (outcome === "unknown") {
      const result = await checkPayment(walletId, invoice, code && reason);
      return result.state === "unknown" ? { ...result, openUntil } : result;
    }
    if (outcome === "not-sent") setOffline(walletId, client, reason);
    return { state: "failed", reason };
  }
}

/** Ask the wallet what became of a payment whose end is not known. Never rejects. */
export async function checkPayment(
  walletId: string,
  invoice: string,
  refusal?: string,
): Promise<PaymentResult> {
  const client = clients.get(walletId);
  let reason = "This wallet isn't connected, so it can't be asked.";
  if (client) {
    try {
      const found = await client.lookupInvoice(invoice);
      if (found === "paid") {
        void refreshBalance(walletId);
        return { state: "paid" };
      }
      // A wallet that answered with an error and has no record of the invoice did not pay
      // it. Without an answer, "no record" proves nothing.
      if (found === "failed" || (found === "not-found" && refusal)) {
        return { state: "failed", reason: refusal || "Your wallet says that this payment failed." };
      }
      reason =
        found === "pending"
          ? "Your wallet is still sending this payment."
          : "Your wallet has no record of this payment.";
    } catch (e) {
      reason = refusal || messageOf(e);
      if (!(e instanceof NwcError && e.code)) setOffline(walletId, client, messageOf(e));
    }
  }
  return { state: "unknown", reason, refusal };
}

/** Close every client and forget the connection secrets: logout, account switch. */
export function resetWalletManager(): void {
  for (const client of clients.values()) client.close();
  clients.clear();
  uris.clear();
  session = null;
  store.dispatch(clearWallets());
}
