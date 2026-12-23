import { cn } from "@/lib/utils";
import { splitNip05, withNip05Domain } from "@/lib/nip05Utils";

/**
 * Which of the app's domains the Nostr address is shown on. One claimed name
 * is valid on every served domain, so this only rewrites the part after the
 * "@" in the address field; the name in front stays. Renders nothing when the
 * server serves a single domain.
 */
export function Nip05DomainChoice({
  value,
  domains,
  fallbackName = "",
  onChange,
}: {
  /** The address field's current text. */
  value: string;
  /** Served domains, in the order to offer them. */
  domains: readonly string[];
  /** The name to use when the field is empty (the sanitized username). */
  fallbackName?: string;
  onChange: (next: string) => void;
}) {
  if (domains.length < 2) return null;
  const current = splitNip05(value.trim())?.domain ?? null;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      <div role="radiogroup" aria-label="Address domain" className="flex gap-1">
        {domains.map((domain) => {
          const selected = current === domain;
          const next = withNip05Domain(value, domain, fallbackName);
          return (
            <button
              key={domain}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={!next}
              onClick={() => onChange(next)}
              className={cn(
                "rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors disabled:opacity-40",
                selected
                  ? "border-primary/60 bg-primary/10 text-heading"
                  : "border-border text-soft hover:border-primary/40 hover:text-heading",
              )}
            >
              @{domain}
            </button>
          );
        })}
      </div>
      <span className="text-[11px] text-muted">One name, valid on each. Pick the one your profile shows.</span>
    </div>
  );
}
