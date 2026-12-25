import { AlertTriangle, KeyRound, ShieldCheck } from "lucide-react";
import type { KeyBackupStatus, KeychainTier, KeyFallbackReason } from "@/lib/nostr/tauriSigner";

interface TierCopy {
  label: string;
  detail: string;
  /** The key landed in a weaker place than the app asked for. */
  downgraded: boolean;
}

const TIER_COPY: Record<KeychainTier, TierCopy> = {
  biometric: {
    label: "macOS keychain, Touch ID",
    detail: "The keychain asks for Touch ID or your Mac password before The Wired can read it.",
    downgraded: false,
  },
  data_protection: {
    label: "macOS keychain, without Touch ID",
    detail:
      "Touch ID couldn't be turned on for this key, so the keychain hands it to The Wired without asking you. Revealing it still needs Touch ID or your Mac password.",
    downgraded: true,
  },
  legacy: {
    label: "macOS login keychain, without Touch ID",
    detail:
      "The newer keychain refused this key, so it is in the older login keychain. Revealing it still needs Touch ID or your Mac password.",
    downgraded: true,
  },
  os_store: {
    label: "OS credential store",
    detail: "Windows Credential Manager or the Linux Secret Service holds it.",
    downgraded: false,
  },
  file_only: {
    label: "a file on this computer",
    detail: "No keychain accepted this key.",
    downgraded: true,
  },
};

const FALLBACK_COPY: Record<KeyFallbackReason, string> = {
  unsigned_build:
    "This is not a signed release build, so The Wired also keeps a copy of your key in a file on this computer: rebuilding the app can lock it out of the keychain copy. Other programs running as you can read that file.",
  keychain_write_failed:
    "The OS keychain refused your key, so The Wired saved it in a file on this computer instead. Other programs running as you, and backups of this computer, can read that file. The Wired tries the keychain again each time it starts and deletes the file once that works.",
  keychain_unverified:
    "Your key is in the OS keychain, but it couldn't be read back to check it (a cancelled Touch ID prompt does this), so a copy is also kept in a file on this computer. Other programs running as you can read that file. The Wired checks again next time it starts and deletes the file once the keychain copy reads back.",
  backup_not_confirmed:
    "You haven't confirmed a backup yet, so The Wired also keeps a copy of your key in a file on this computer: if the keychain copy were ever lost, that file is what keeps your account. Other programs running as you can read it. It is deleted once you confirm a backup.",
};

/** A file that is there by design, not because something went wrong. */
const EXPECTED_FILE: ReadonlySet<KeyFallbackReason> = new Set(["unsigned_build", "backup_not_confirmed"]);

/**
 * Where the identity key lives (Settings → Security). A key that lost Touch
 * ID, or the keychain altogether, says so here instead of only in a log, and a
 * plaintext copy on disk is always explained.
 */
export function KeyStorageNotice({ status }: { status: KeyBackupStatus }) {
  const tier = status.keychainTier ? TIER_COPY[status.keychainTier] : null;
  const reason = status.fallbackReason;
  const fileIsAProblem = reason !== null && !EXPECTED_FILE.has(reason);
  const warn = (tier?.downgraded ?? false) || fileIsAProblem;
  if (!tier && !reason) return null;

  return (
    <div
      className={
        warn
          ? "space-y-1.5 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3"
          : "space-y-1.5"
      }
      data-testid="key-storage"
      data-tier={status.keychainTier ?? "unknown"}
    >
      {tier && (
        <p className="flex items-start gap-2 text-xs">
          {warn ? (
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-400" />
          ) : status.keychainTier === "biometric" ? (
            <ShieldCheck size={14} className="mt-0.5 shrink-0 text-green-400" />
          ) : (
            <KeyRound size={14} className="mt-0.5 shrink-0 text-muted" />
          )}
          <span className={warn ? "text-amber-200/90 light:text-amber-400" : "text-muted"}>
            <span className={warn ? "font-medium text-amber-200" : "font-medium text-soft"}>
              Stored in {tier.label}.
            </span>{" "}
            {tier.detail}
          </span>
        </p>
      )}
      {reason && (
        <p
          className={fileIsAProblem ? "text-xs text-amber-200/90 light:text-amber-400" : "text-xs text-muted"}
          data-testid="key-storage-file"
          data-reason={reason}
        >
          {FALLBACK_COPY[reason]}
        </p>
      )}
    </div>
  );
}
