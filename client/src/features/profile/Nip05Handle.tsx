import type { ReactNode } from "react";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { lazyView } from "@/components/ui/lazyView";
import { retryFailedLazyImports } from "@/lib/lazyWithRetry";
import { cn } from "@/lib/utils";
import type { Nip05HandleViewProps } from "./Nip05HandleView";

const View = lazyView(() => import("./Nip05HandleView").then((m) => ({ default: m.Nip05HandleView })), null);

export interface Nip05HandleProps extends Nip05HandleViewProps {
  /** With no address to show, the start of the key instead. */
  orKey?: boolean;
}

/**
 * A person's NIP-05 address: the only way to print one. A profile's `nip05` is
 * its sender's own claim, so it is plain muted text until the server has
 * confirmed it, and is not shown when its domain names somebody else.
 *
 * Loaded on demand, because some of the places are in the startup bundle. If
 * it cannot be loaded, nothing is said about the address, and the next one
 * that is drawn loads it again.
 */
export function Nip05Handle({ orKey, fallback, ...props }: Nip05HandleProps) {
  const { pubkey, className } = props;
  const key: ReactNode = orKey ? (
    <span className={cn("block truncate text-muted", className)}>{pubkey.slice(0, 12)}...</span>
  ) : null;
  return (
    <ErrorBoundary
      variant="inline"
      scope="item"
      label="nip05"
      resetKeys={[pubkey]}
      fallback={key}
      onError={retryFailedLazyImports}
    >
      <View {...props} fallback={key ?? fallback} />
    </ErrorBoundary>
  );
}
