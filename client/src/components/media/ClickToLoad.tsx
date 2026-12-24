import { useState, type ReactNode } from "react";
import { stripMediaGrant } from "@ishtarservices/core";
import { ImageDown } from "lucide-react";
import { useAppSetting } from "@/features/settings/useAppSetting";
import { peekRetained, retain, useActiveAccount } from "@/hooks/useRetainedState";
import { cn } from "@/lib/utils";

interface ClickToLoadProps {
  /** What the children load. A `blob:` URL is already here and never waits. */
  url: string;
  /** Everything else they may load: more pictures, a poster, fallback copies. */
  also?: readonly (string | undefined)[];
  /** Said on the button: "Load image from example.com". */
  what: string;
  className?: string;
  children: ReactNode;
}

/** Every host once, in order. */
function hostsOf(urls: string[]): string[] {
  const hosts = urls.map((url) => {
    try {
      return new URL(url, window.location.href).host;
    } catch {
      return "";
    }
  });
  return [...new Set(hosts.filter(Boolean))];
}

/**
 * Holds remote media back until a click when "Load media automatically" is
 * off (it is on by default). Until then the children are not mounted, so the
 * host never hears from this computer.
 *
 * The click is remembered for each URL it was for, and the children wait
 * until every URL they may load has had one: a post that repeats a picture
 * already loaded next to a new one asks again.
 */
export function ClickToLoad({ url, also = [], what, className, children }: ClickToLoadProps) {
  const autoLoad = useAppSetting("autoLoadMedia");
  const account = useActiveAccount();
  const urls = autoLoad ? [] : [url, ...also].filter((u): u is string => !!u && !/^(blob|data):/.test(u));
  const keys = urls.map((u) => `media-load:${stripMediaGrant(u)}`);
  const slot = `${account ?? ""}|${keys.join(" ")}`;
  const [loadedSlot, setLoadedSlot] = useState<string | null>(null);
  const loaded = loadedSlot === slot || keys.every((key) => peekRetained<boolean>(account, key));
  // Held here too: the remembered clicks are bounded, and shown media stays.
  if (loaded && loadedSlot !== slot) setLoadedSlot(slot);
  if (loaded) return <>{children}</>;

  const hosts = hostsOf(urls);
  const from = hosts.length > 2 ? `${hosts[0]} and ${hosts.length - 1} more` : hosts.join(" and ");
  return (
    <button
      type="button"
      title={hosts.length > 1 ? `Loads from ${hosts.join(", ")}` : undefined}
      onClick={(e) => {
        // Nor follow a link the image sits in.
        e.preventDefault();
        e.stopPropagation();
        keys.forEach((key) => retain(account, key, true));
        setLoadedSlot(slot);
      }}
      className={cn(
        "inline-flex max-w-full items-center gap-2 self-start rounded-lg border border-border bg-surface px-3 py-2 text-left text-xs text-soft transition-colors hover:border-primary/30 hover:text-heading",
        className,
      )}
    >
      <ImageDown size={14} className="shrink-0 text-muted" />
      {/* Wrapped, not cut off: a long first host must not hide the next one. */}
      <span className="min-w-0 wrap-anywhere">
        Load {what}
        {from && ` from ${from}`}
      </span>
    </button>
  );
}
