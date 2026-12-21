import { useEffect, useState } from "react";
import { KeyRound } from "lucide-react";
import { npubEncode } from "nostr-tools/nip19";
import { TauriSigner } from "@/lib/nostr/tauriSigner";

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
 * using, each with a button to sign in with it.
 *
 * Logging out keeps an account's key on this computer unless the person
 * chose to remove it too, and a lost session
 * (cleared app data, a cancelled keychain prompt at startup) leaves it there
 * too. Without this list the only ways in were pasting the nsec or generating
 * a new identity, so an account with no backup looked gone while its key sat
 * in the keystore.
 *
 * Renders nothing outside the desktop app and when there is nothing to offer.
 */
export function StoredKeys({ exclude = [], disabled = false, onPick }: StoredKeysProps) {
  const [pubkeys, setPubkeys] = useState<string[]>([]);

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

  const offered = pubkeys.filter((pk) => !exclude.includes(pk));
  if (offered.length === 0) return null;

  return (
    <div className="space-y-3" data-testid="stored-keys">
      <div className="space-y-2">
        <p className="text-left text-xs text-muted">
          {offered.length === 1 ? "A key saved on this computer" : "Keys saved on this computer"}
        </p>
        {offered.map((pubkey) => (
          <button
            key={pubkey}
            type="button"
            disabled={disabled}
            onClick={() => onPick(pubkey)}
            className="flex w-full items-center gap-2 rounded-xl bg-field px-3 py-2 text-left ring-1 ring-border transition-colors hover:ring-primary/30 focus:outline-none focus-visible:ring-primary/50 disabled:opacity-50"
          >
            <KeyRound size={14} className="shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-heading">{shortNpub(pubkey)}</span>
            <span className="shrink-0 text-xs font-medium text-primary">Log in</span>
          </button>
        ))}
      </div>
      <div className="flex items-center gap-3">
        <div className="h-px flex-1 bg-border-light" />
        <span className="text-xs text-muted">or</span>
        <div className="h-px flex-1 bg-border-light" />
      </div>
    </div>
  );
}
