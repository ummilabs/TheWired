import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { BellRing } from "lucide-react";
import { Avatar } from "@/components/ui/Avatar";
import { ItemBoundary } from "@/components/ui/ErrorBoundary";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { MAX_WATCHED, unwatchPubkey } from "@/store/slices/notificationSlice";
import { useProfile } from "@/features/profile/useProfile";
import { nameOrKey } from "@/features/notifications/notificationText";

/** The people the account subscribes to, newest first, each with a way out. */
export function SubscriptionsList() {
  const watched = useAppSelector((s) => s.notifications.watched);
  const people = useMemo(
    () => Object.entries(watched).sort(([, a], [, b]) => b.since - a.since).map(([pubkey]) => pubkey),
    [watched],
  );

  if (people.length === 0) {
    return (
      <p className="py-2 text-xs text-muted">
        You do not subscribe to anyone yet. Use the bell on someone's profile to hear when they post or release music.
      </p>
    );
  }

  return (
    <div>
      <p className="py-2 text-xs text-muted">
        {people.length} of {MAX_WATCHED}. Shared with your other devices.
      </p>
      <ul className="divide-y divide-border">
        {people.map((pubkey) => (
          <li key={pubkey}>
            <ItemBoundary id={pubkey} label="subscription" noun="subscription">
              <SubscriptionRow pubkey={pubkey} />
            </ItemBoundary>
          </li>
        ))}
      </ul>
    </div>
  );
}

function SubscriptionRow({ pubkey }: { pubkey: string }) {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const { profile } = useProfile(pubkey);
  const name = nameOrKey(profile?.display_name || profile?.name, pubkey);

  return (
    <div className="flex items-center gap-3 py-2">
      <button
        type="button"
        onClick={() => navigate(`/profile/${pubkey}`)}
        className="flex min-w-0 flex-1 items-center gap-3 text-left"
      >
        <Avatar src={profile?.picture ?? null} alt={name} size="sm" />
        <span className="truncate text-sm text-heading">{name}</span>
      </button>
      <button
        type="button"
        onClick={() => dispatch(unwatchPubkey({ pubkey, at: Math.floor(Date.now() / 1000) }))}
        className="flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs text-soft transition-colors hover:bg-surface-hover hover:text-heading"
        aria-label={`Unsubscribe from ${name}`}
      >
        <BellRing size={12} />
        Unsubscribe
      </button>
    </div>
  );
}
