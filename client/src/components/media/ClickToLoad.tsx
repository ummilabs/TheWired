import type { ReactNode } from "react";
import { stripMediaGrant } from "@ishtarservices/core";
import { ImageDown } from "lucide-react";
import { useAppSetting } from "@/features/settings/useAppSetting";
import { useRetainedState } from "@/hooks/useRetainedState";
import { cn } from "@/lib/utils";

interface ClickToLoadProps {
  /** What the children load. A `blob:` URL is already here and never waits. */
  url: string;
  /** Said on the button: "Load image from example.com". */
  what: string;
  className?: string;
  children: ReactNode;
}

/**
 * Holds remote media back until a click when "Load media automatically" is
 * off (it is on by default). Until then the children are not mounted, so the
 * host never hears from this computer.
 */
export function ClickToLoad({ url, what, className, children }: ClickToLoadProps) {
  const auto = useAppSetting("autoLoadMedia") || url.startsWith("blob:");
  const [loaded, setLoaded] = useRetainedState(auto ? null : `media-load:${stripMediaGrant(url)}`, false);
  if (auto || loaded) return <>{children}</>;

  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    // No host to name.
  }
  return (
    <button
      type="button"
      onClick={(e) => {
        // Nor follow a link the image sits in.
        e.preventDefault();
        e.stopPropagation();
        setLoaded(true);
      }}
      className={cn(
        "inline-flex max-w-full items-center gap-2 self-start rounded-lg border border-border bg-surface px-3 py-2 text-xs text-soft transition-colors hover:border-primary/30 hover:text-heading",
        className,
      )}
    >
      <ImageDown size={14} className="shrink-0 text-muted" />
      <span className="truncate">
        Load {what}
        {host && ` from ${host}`}
      </span>
    </button>
  );
}
