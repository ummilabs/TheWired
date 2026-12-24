import { EyeOff, Eye, ShieldOff } from "lucide-react";
import { useRetainedState } from "@/hooks/useRetainedState";

interface BlockedMessageProps {
  /** "chat" renders compact inline, "note" renders card-style */
  variant: "chat" | "note" | "reply";
  /** What the line says. */
  label?: string;
  /** Under this key "Show" is kept while the row is scrolled out of its list. */
  stateKey?: string;
  className?: string;
  /** Called when user clicks "Unblock" — if provided, shows an unblock button */
  onUnblock?: () => void;
  children: React.ReactNode;
}

const FRAME = {
  chat: "px-5 py-1.5",
  note: "rounded-lg border border-border bg-card/50 px-4 py-3",
  reply: "border-l-2 border-border pl-4 py-2",
};

/**
 * Wraps content the person does not want to see. Shows a line in its place,
 * with an option to temporarily reveal it.
 */
export function BlockedMessage({
  variant,
  label = "Blocked message",
  stateKey,
  className = "",
  onUnblock,
  children,
}: BlockedMessageProps) {
  const [revealed, setRevealed] = useRetainedState(stateKey ?? null, false);

  if (revealed) {
    return (
      <div className="relative">
        <div className={`flex items-center gap-2 mb-1 ${variant === "chat" ? "px-5" : ""}`}>
          <button
            type="button"
            onClick={() => setRevealed(false)}
            className="flex items-center gap-1 text-[10px] text-muted hover:text-soft transition-colors"
          >
            <Eye size={10} aria-hidden="true" />
            Hide
          </button>
          {onUnblock && (
            <button
              type="button"
              onClick={onUnblock}
              className="flex items-center gap-1 text-[10px] text-muted hover:text-red-400 transition-colors"
            >
              <ShieldOff size={10} aria-hidden="true" />
              Unblock user
            </button>
          )}
        </div>
        <div className="opacity-50">{children}</div>
      </div>
    );
  }

  return (
    <div className={`group flex items-center gap-2 ${FRAME[variant]} ${className}`}>
      <div
        className={`flex items-center gap-1.5 text-xs text-muted ${
          variant === "chat" ? "rounded-md bg-surface-hover/50 px-3 py-1" : ""
        }`}
      >
        <EyeOff size={12} aria-hidden="true" />
        <span>{label}</span>
      </div>
      <button
        type="button"
        onClick={() => setRevealed(true)}
        className="text-[10px] text-muted opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-soft transition-all"
      >
        Show
      </button>
    </div>
  );
}
