import { useEffect, useRef, useState } from "react";
import { KeyRound, Trash2 } from "lucide-react";
import { npubEncode } from "nostr-tools/nip19";
import { lazyModal } from "@/components/ui/lazyView";
import { TauriSigner } from "@/lib/nostr/tauriSigner";
import type { StoredKey } from "./RemoveStoredKeyDialog";

// Asked for by few people, and never before a row's control is reached. Not
// preloaded on hover: every startup helper a lazy chunk uses is one more name
// the startup bundle has to export, and the dialog is small and local.
const RemoveStoredKeyDialog = lazyModal(
  () => import("./RemoveStoredKeyDialog").then((m) => ({ default: m.RemoveStoredKeyDialog })),
  "remove-stored-key",
);

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

function shortNpub(pubkey: string): string {
  const npub = npubEncode(pubkey);
  return `${npub.slice(0, 14)}…${npub.slice(-8)}`;
}

interface StoredKeysProps {
  /** Accounts already signed in here: they are not offered again. */
  exclude?: readonly string[];
  disabled?: boolean;
  /** Sign in with this stored key. The caller shows progress and any error. */
  onPick: (pubkey: string) => void;
}

/**
 * The keys the OS keystore holds for this app that no signed-in account is
 * using, each with a button to sign in with it and one to remove it from this
 * computer.
 *
 * Logging out keeps an account's key on this computer unless the person
 * chose to remove it too, and a lost session
 * (cleared app data, a cancelled keychain prompt at startup) leaves it there
 * too. Without this list the only ways in were pasting the nsec or generating
 * a new identity, so an account with no backup looked gone while its key sat
 * in the keystore.
 *
 * A key left here can be used by whoever sits down at the computer next, so
 * it can also be removed from here, without signing in first. The row's
 * control removes nothing by itself: it opens `RemoveStoredKeyDialog`, which
 * warns, asks, and does it. A row goes away only once the keystore has
 * confirmed the key is gone.
 *
 * Renders nothing outside the desktop app and when there is nothing to offer.
 */
export function StoredKeys({ exclude = [], disabled = false, onPick }: StoredKeysProps) {
  const [pubkeys, setPubkeys] = useState<string[]>([]);
  const [asking, setAsking] = useState<StoredKey | null>(null);
  // Keys removed while this list was up, oldest first.
  const [removed, setRemoved] = useState<string[]>([]);

  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let current = true;
    TauriSigner.listAccounts()
      .then((list) => {
        // The list is a file on disk: take only what is a pubkey.
        if (current) setPubkeys(list.filter((pk) => typeof pk === "string" && HEX_PUBKEY.test(pk)));
      })
      .catch(() => {
        // No list: nothing to offer. Import and Generate are still there.
      });
    return () => {
      current = false;
    };
  }, []);

  // The control that opened the dialog went away with its row. Focus goes to
  // the line that says what happened instead of falling out of the list.
  const said = useRef<HTMLParagraphElement>(null);
  const lastRemoved = removed[removed.length - 1];
  useEffect(() => {
    if (lastRemoved) said.current?.focus();
  }, [lastRemoved]);

  const offered = pubkeys.filter((pk) => !exclude.includes(pk) && !removed.includes(pk));
  if (offered.length === 0 && !lastRemoved) return null;

  return (
    <div className="space-y-3" data-testid="stored-keys">
      {offered.length > 0 && (
        <div className="space-y-2">
          <p className="text-left text-xs text-muted">
            {offered.length === 1 ? "A key saved on this computer" : "Keys saved on this computer"}
          </p>
          {offered.map((pubkey) => {
            const name = shortNpub(pubkey);
            return (
              <div key={pubkey} className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onPick(pubkey)}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-xl bg-field px-3 py-2 text-left ring-1 ring-border transition-colors hover:ring-primary/30 focus:outline-none focus-visible:ring-primary/50 disabled:opacity-50"
                >
                  <KeyRound size={14} className="shrink-0 text-muted" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-heading">{name}</span>
                  <span className="shrink-0 text-xs font-medium text-primary">Log in</span>
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => setAsking({ pubkey, name })}
                  aria-label={`Remove the key for ${name} from this computer`}
                  title="Remove from this computer"
                  className="shrink-0 rounded-lg p-2 text-muted transition-colors hover:bg-red-500/10 hover:text-red-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            );
          })}
        </div>
      )}
      {lastRemoved && (
        <p ref={said} tabIndex={-1} role="status" className="text-left text-xs text-muted focus:outline-none">
          The key for <span className="font-mono">{shortNpub(lastRemoved)}</span> was removed from this computer.
        </p>
      )}
      {offered.length > 0 && (
        <div className="flex items-center gap-3">
          <div className="h-px flex-1 bg-border-light" />
          <span className="text-xs text-muted">or</span>
          <div className="h-px flex-1 bg-border-light" />
        </div>
      )}
      <RemoveStoredKeyDialog
        open={asking !== null}
        onClose={() => setAsking(null)}
        stored={asking}
        onRemoved={(pubkey) => setRemoved((gone) => [...gone, pubkey])}
      />
    </div>
  );
}
