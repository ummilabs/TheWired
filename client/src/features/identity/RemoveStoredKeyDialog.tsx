import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { TauriSigner } from "@/lib/nostr/tauriSigner";
import { KeyRemovalWarning } from "./KeyRemovalWarning";
import { KeyNotRemovedError, removeStoredKey } from "./removeKeysOnLogout";

/** A key the list of stored keys offers, as its row names it. */
export interface StoredKey {
  pubkey: string;
  /** The short public name shown on the row. Never the key. */
  name: string;
}

interface RemoveStoredKeyDialogProps {
  open: boolean;
  onClose: () => void;
  stored: StoredKey | null;
  /** The keystore has confirmed that no copy of this account's key is left. */
  onRemoved: (pubkey: string) => void;
}

/**
 * Asked when a row of the stored-keys list is told to remove its key from
 * this computer: the second step, since the row's control removes nothing.
 *
 * The account is not signed in, so this is not a logout and ends no session.
 * It is the same act as Settings › Security › Delete Key, with the same
 * warning. For a key with no confirmed backup that act ends the account, so
 * the text says so, says where the key can be saved first, and wants a tick
 * before the button works. The backup state is read for this exact key when
 * the dialog opens; until the keystore has answered nothing can be removed,
 * and an answer that cannot be read counts as no backup.
 *
 * The key is never shown here, so nothing here records a backup.
 *
 * Pressing Remove is not the last word. Nobody has unlocked this key, so
 * the keystore has the operating system check who is at the computer (Touch
 * ID, the system password, Windows Hello) before it deletes anything. That
 * prompt belongs to the keystore, not to this dialog, which only waits for
 * the answer. On a computer with no such check at all (Linux, Windows
 * without Hello) the warning above is all there is, and the keystore goes
 * ahead; a check that could not be asked right now is refused, and its
 * reason says to try again.
 *
 * The key counts as removed only if the keystore says no copy is left
 * (`removeStoredKey`). Otherwise its reason is shown, the dialog stays, and
 * the list still offers the account.
 */
function Confirmation({ stored, onClose, onRemoved }: { stored: StoredKey; onClose: () => void; onRemoved: (pubkey: string) => void }) {
  const { pubkey, name } = stored;
  const [backup, setBackup] = useState<"reading" | "confirmed" | "none">("reading");
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ reason: string } | null>(null);

  // Where Enter lands when the dialog opens: the choice that removes nothing.
  // `autoFocus` alone does not hold once something else moves focus in the
  // same update (the loading placeholder this dialog replaces, a menu handing
  // focus back as it closes). This effect runs after those.
  const opensOn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    opensOn.current?.focus();
  }, []);

  useEffect(() => {
    let current = true;
    TauriSigner.backupStatus(pubkey).then(
      (status) => {
        if (current) setBackup(status.backedUp === true ? "confirmed" : "none");
      },
      () => {
        if (current) setBackup("none");
      },
    );
    return () => {
      current = false;
    };
  }, [pubkey]);

  const remove = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await removeStoredKey(pubkey);
    } catch (err) {
      // Anything thrown here means the keystore did not say the key is gone.
      setFailure({ reason: err instanceof KeyNotRemovedError ? err.reason : err instanceof Error ? err.message : "" });
      setBusy(false);
      return;
    }
    onRemoved(pubkey);
    onClose();
  };

  return (
    <Modal open onClose={busy ? () => {} : onClose}>
      <div className="w-full max-w-md rounded-2xl border-gradient card-glass p-6 text-left" data-testid="remove-stored-key-dialog">
        <div className="mb-3 flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-red-500/15 text-red-400">
            <Trash2 size={18} />
          </div>
          <ModalTitle className="text-lg font-bold text-heading">Remove this key from this computer?</ModalTitle>
        </div>

        <p className="mb-2 text-sm text-soft">
          The key for <span className="font-mono text-xs text-heading">{name}</span> will be removed from this computer.
          The account will no longer be offered here, and logging in to it again takes its secret key.
        </p>

        {backup === "reading" ? (
          <div className="flex items-center gap-2 text-xs text-muted">
            <Spinner size="sm" label="" className="shrink-0" />
            <p>Checking whether this key has a confirmed backup…</p>
          </div>
        ) : (
          <KeyRemovalWarning backedUp={backup === "confirmed"}>
            <p>To save it first, log in with this key, then open Settings → Security.</p>
          </KeyRemovalWarning>
        )}

        {backup === "none" && (
          <label className="mt-3 flex items-start gap-2 text-xs text-soft">
            <input
              type="checkbox"
              checked={understood}
              onChange={(e) => setUnderstood(e.target.checked)}
              disabled={busy}
              className="mt-0.5 accent-red-500"
            />
            <span>I understand this account can&apos;t be recovered without its key</span>
          </label>
        )}

        {failure && (
          <p className="mt-3 text-xs text-red-400" role="alert" data-testid="remove-stored-key-error">
            The key was not removed{failure.reason ? ` (${failure.reason})` : ""}. It is still on this computer.
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          {/* Focus lands here, not on the button that removes. */}
          <Button variant="secondary" onClick={onClose} disabled={busy} autoFocus ref={opensOn}>
            Cancel
          </Button>
          <Button
            onClick={() => void remove()}
            disabled={busy || backup === "reading" || (backup === "none" && !understood)}
            className="gap-1.5 bg-red-500 text-white hover:bg-red-600 hover:brightness-100"
          >
            {busy && <Spinner size="sm" label="Removing the key" />}
            Remove key
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function RemoveStoredKeyDialogInner({ open, onClose, stored, onRemoved }: RemoveStoredKeyDialogProps) {
  // Mounted per key, so each one reads its own backup state and starts unticked.
  if (!open || !stored) return null;
  return <Confirmation key={stored.pubkey} stored={stored} onClose={onClose} onRemoved={onRemoved} />;
}

export const RemoveStoredKeyDialog = withModalBoundary(RemoveStoredKeyDialogInner, "remove-stored-key");
