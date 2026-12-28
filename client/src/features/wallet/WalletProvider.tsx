import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useAppSelector } from "../../store/hooks";
import { ErrorBoundary } from "../../components/ui/ErrorBoundary";
import { lazyModal, lazyView } from "../../components/ui/lazyView";
import type { NostrEvent } from "../../types/nostr";

// The zap dialog (invoice, LNURL and wallet flows) loads the first time
// someone zaps; the provider itself only has to be able to open it.
const ZapModal = lazyModal(
  () => import("./ZapModal").then((m) => ({ default: m.ZapModal })),
  "zap",
);
const WalletSession = lazyView(
  () => import("./WalletSession").then((m) => ({ default: m.WalletSession })),
  null,
);

export interface ZapTarget {
  recipientPubkey: string;
  /** The event being zapped (note/article/video/chat). Omit for a profile zap. */
  event?: NostrEvent;
  /** Optional display name override (avoids a flash before the profile loads). */
  displayName?: string;
}

interface ZapContextValue {
  openZap: (target: ZapTarget) => void;
}

const ZapContext = createContext<ZapContextValue | null>(null);

/**
 * Mounts once at the app root: keeps the active account's wallets connected and hosts
 * the single shared ZapModal. Surfaces call `useZap().openZap(...)` to launch it.
 */
export function WalletProvider({ children }: { children: ReactNode }) {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const [target, setTarget] = useState<ZapTarget | null>(null);

  const openZap = useCallback((t: ZapTarget) => setTarget(t), []);
  const closeZap = useCallback(() => setTarget(null), []);
  const value = useMemo(() => ({ openZap }), [openZap]);

  return (
    <ZapContext.Provider value={value}>
      {children}
      {pubkey && (
        <ErrorBoundary variant="inline" scope="overlay" label="wallet" fallback={null}>
          <WalletSession pubkey={pubkey} />
        </ErrorBoundary>
      )}
      {target && <ZapModal target={target} onClose={closeZap} />}
    </ZapContext.Provider>
  );
}

export function useZap(): ZapContextValue {
  const ctx = useContext(ZapContext);
  if (!ctx) throw new Error("useZap must be used within WalletProvider");
  return ctx;
}
