import { AlertTriangle, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/Button";
import type { KeyBackupStatus } from "@/lib/nostr/tauriSigner";

interface KeyBackupNoticeProps {
  status: KeyBackupStatus;
  /** True once the secret has been revealed in this session (the confirm is only offered then). */
  canConfirm: boolean;
  onConfirm: () => void;
}

/**
 * Asks the user to back up the identity key and confirm it. The key exists only
 * on this computer, so without a backup a lost disk is a lost identity. Where
 * the key is stored, and why a plaintext copy exists, is `KeyStorageNotice`'s
 * job. Confirming here is what lets a signed build delete that copy.
 */
export function KeyBackupNotice({ status, canConfirm, onConfirm }: KeyBackupNoticeProps) {
  if (status.backedUp) {
    return (
      <p className="flex items-start gap-2 text-xs text-muted" data-testid="key-backup-ok">
        <ShieldCheck size={14} className="mt-0.5 shrink-0 text-green-400" />
        <span>Backup confirmed.</span>
      </p>
    );
  }

  return (
    <div
      className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3"
      data-testid="key-backup-notice"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-400" />
        <div className="space-y-1">
          <p className="text-xs font-medium text-amber-200">Back up your secret key</p>
          <p className="text-xs text-amber-200/80 light:text-amber-400">
            Your key exists only on this computer, and no one can recover your account if it is
            lost. Reveal it below, save it somewhere safe, then confirm.
          </p>
        </div>
      </div>
      <Button variant="secondary" size="sm" onClick={onConfirm} disabled={!canConfirm}>
        I&apos;ve saved my key
      </Button>
      {!canConfirm && (
        <p className="text-[11px] text-muted">Reveal the key first to enable this.</p>
      )}
    </div>
  );
}
