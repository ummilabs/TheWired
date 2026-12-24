import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { isOwnNip05Domain } from "@/lib/nip05Utils";
import { useNip05Handle } from "@/lib/nip05State";

export interface Nip05HandleViewProps {
  pubkey: string;
  /** The profile's `nip05` as it came: only its sender's claim. */
  nip05: string | null | undefined;
  /** Size and place. The colour is the same everywhere. */
  className?: string;
  /** Leave out the app's own domains, in a list where most rows have one. */
  short?: boolean;
  /** Print a very long address whole too, where there is room for it. */
  whole?: boolean;
  /** With no address to show, this instead. */
  fallback?: ReactNode;
}

/** Use it through `Nip05Handle`, which loads it. */
export function Nip05HandleView({ pubkey, nip05, className, short, whole, fallback }: Nip05HandleViewProps) {
  const handle = useNip05Handle(pubkey, nip05);
  if (!handle) return fallback;
  const { address, confirmed } = handle;
  const text = whole ? address : handle.shown;
  const at = Math.max(text.indexOf("@"), 0);
  const domain = text.slice(at);
  return (
    <span
      className={cn("flex min-w-0 items-center gap-1 whitespace-normal text-muted", className)}
      title={confirmed ? `${address}, confirmed by its domain` : `${address}, not confirmed`}
    >
      {/* Too long for its place, it takes a second line, with the domain in one
          piece where that fits: "evil-" above "bank.com" reads as the bank.
          Never `truncate`, which cuts off the end of the domain. */}
      <span className="min-w-0 wrap-anywhere">
        {text.slice(0, at)}
        {!(short && isOwnNip05Domain(domain.slice(1))) && <span className="inline-block max-w-full">{domain}</span>}
      </span>
      {confirmed && (
        <>
          <Check size={12} aria-hidden="true" className="shrink-0 text-primary" />
          <span className="sr-only">, confirmed</span>
        </>
      )}
    </span>
  );
}
