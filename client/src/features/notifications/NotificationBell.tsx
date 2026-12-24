import { useRef, useState, useCallback } from "react";
import { Bell } from "lucide-react";
import { cn } from "@/lib/utils";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { PanelLoading } from "@/components/ui/LazyFallbacks";
import { lazyView } from "@/components/ui/lazyView";
import { preloadOnIntent } from "@/lib/lazyPreload";
import { useClickOutside } from "@/hooks/useClickOutside";
import { useAttention } from "./useNotifications";

// The list behind the bell is its own chunk: it starts loading when the
// pointer or focus reaches the bell, so opening it rarely has to wait.
const NotificationPanel = lazyView(
  () => import("./NotificationPanel").then((m) => ({ default: m.NotificationPanel })),
  <PanelLoading label="Loading notifications" className="py-12" />,
);

export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  // The same cue as the app icon: a count for what wants attention, a dot
  // when only quiet things (reactions, subscriptions) are waiting.
  const attention = useAttention();

  const handleClose = useCallback(() => setOpen(false), []);
  useClickOutside(dropdownRef, handleClose, open);

  const handleToggle = () => {
    setOpen((v) => !v);
  };

  return (
    <div className="relative" ref={dropdownRef}>
      {/* Bell button */}
      <button
        onClick={handleToggle}
        {...preloadOnIntent(NotificationPanel)}
        className={cn(
          "relative rounded-xl p-2 transition-colors",
          open
            ? "bg-surface-hover text-heading"
            : "text-soft hover:bg-surface hover:text-heading",
        )}
        title="Notifications"
      >
        <Bell size={15} />
        {attention.count > 0 ? (
          <span className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-[9px] font-bold text-white">
            {attention.count > 99 ? "99+" : attention.count}
          </span>
        ) : attention.quiet ? (
          <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-primary" aria-hidden />
        ) : null}
      </button>

      {/* Dropdown */}
      {open && (
        <div className="absolute right-0 top-full mt-2 z-50 w-80 max-h-[420px] rounded-xl shadow-[var(--shadow-elevated)] animate-fade-in-up flex flex-col overflow-hidden border border-border-light bg-panel backdrop-blur-xl">
          <ErrorBoundary variant="inline" label="notification-panel" noun="notifications">
            <NotificationPanel onClose={handleClose} />
          </ErrorBoundary>
        </div>
      )}
    </div>
  );
}
