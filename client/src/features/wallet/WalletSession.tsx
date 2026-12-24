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
    void loadWalletsForAccount(pubkey);
    return resetWalletManager;
  }, [pubkey]);
  return null;
}
