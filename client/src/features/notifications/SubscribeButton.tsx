import { Bell, BellRing } from "lucide-react";
import { cn } from "@/lib/utils";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { MAX_WATCHED, unwatchPubkey, watchPubkey } from "@/store/slices/notificationSlice";

/**
 * Subscribe to someone: a notification when they post a note or release
 * music. Edits the list in Redux only; the list sync (lazy, started at
 * sign-in) shares it with the account's other devices and the push server.
 */
export function SubscribeButton({ pubkey }: { pubkey: string }) {
  const dispatch = useAppDispatch();
  const subscribed = useAppSelector((s) => Object.prototype.hasOwnProperty.call(s.notifications.watched, pubkey));
  const full = useAppSelector((s) => Object.keys(s.notifications.watched).length >= MAX_WATCHED);
  const disabled = !subscribed && full;

  const label = subscribed
    ? "Subscribed: you get a notification when they post or release music. Click to stop."
    : disabled
      ? `You can subscribe to at most ${MAX_WATCHED} people`
      : "Subscribe: get a notification when they post or release music";

  const toggle = () => {
    const at = Math.floor(Date.now() / 1000);
    dispatch(subscribed ? unwatchPubkey({ pubkey, at }) : watchPubkey({ pubkey, at }));
  };

  const Icon = subscribed ? BellRing : Bell;
  return (
    <button
      type="button"
      onClick={toggle}
      disabled={disabled}
      aria-pressed={subscribed}
      aria-label={subscribed ? "Unsubscribe" : "Subscribe"}
      title={label}
      className={cn(
        "flex items-center justify-center rounded-lg p-2 transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        subscribed ? "bg-primary/20 text-primary hover:bg-primary/30" : "bg-surface-hover text-heading hover:text-primary",
      )}
    >
      <Icon size={16} />
    </button>
  );
}
