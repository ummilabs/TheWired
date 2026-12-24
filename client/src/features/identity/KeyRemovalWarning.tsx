import type { ReactNode } from "react";
import { AlertTriangle } from "lucide-react";

interface KeyRemovalWarningProps {
  /** Every key about to go has a confirmed backup. Unknown counts as no. */
  backedUp: boolean;
  /** More than one key is about to go. */
  many?: boolean;
  /**
   * The sentence for keys with no confirmed backup, when it has to name
   * accounts. Without it the warning speaks of "this key".
   */
  unbacked?: ReactNode;
  /** How to save the key first, where that can be done. Shown only without a backup. */
  children?: ReactNode;
  testId?: string;
}

/**
 * What removing an identity key from this computer costs, shown before the
 * step that does it: the logout question and Settings › Security › Delete Key
 * both use it. A key with no confirmed backup gets the stronger wording, since
 * removing it ends the account.
 */
export function KeyRemovalWarning({
  backedUp,
  many = false,
  unbacked,
  children,
  testId = "key-removal-warning",
}: KeyRemovalWarningProps) {
  return (
    <div
      className="flex items-start gap-2 rounded-md bg-red-500/10 p-2"
      data-testid={testId}
      data-backed-up={backedUp ? "yes" : "no"}
    >
      <AlertTriangle size={14} className="mt-0.5 shrink-0 text-red-400" />
      <div className="space-y-2 text-xs text-red-400">
        {backedUp ? (
          <p>
            {many
              ? "This is irreversible. After it, the only way back into these accounts is the secret keys you saved."
              : "This is irreversible. After it, the only way back into this account is the secret key you saved."}
          </p>
        ) : (
          <>
            <p>
              {unbacked ??
                "You haven't confirmed a backup of this key. Removing it from this computer now ends this account for good: no one can recover it."}
            </p>
            {children}
          </>
        )}
      </div>
    </div>
  );
}
