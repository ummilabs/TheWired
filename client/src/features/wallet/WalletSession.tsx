import { useEffect } from "react";
import { loadWalletsForAccount, resetWalletManager } from "./walletManager";

/**
 * Keeps an account's wallets connected for as long as it is mounted, and closes the
 * connections and forgets their secrets when it goes. Renders nothing.
 *
 * Loaded as its own chunk by `WalletProvider`: the wallet client is not part of startup.
 */
export function WalletSession({ pubkey }: { pubkey: string }) {
  useEffect(() => {
    // A keychain that can't be read is said when a wallet is added: see `addWallet`.
    loadWalletsForAccount(pubkey).catch(() => {});
    return resetWalletManager;
  }, [pubkey]);
  return null;
}
