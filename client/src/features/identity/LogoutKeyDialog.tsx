import { Fragment, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { KeyRound } from "lucide-react";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { useAppSelector } from "@/store/hooks";
import { useProfile } from "@/features/profile/useProfile";
import { TauriSigner } from "@/lib/nostr/tauriSigner";
import { selectActiveMediaSession } from "@/features/calling/accountChangeMedia";
import { CallDropNotice } from "@/features/calling/EndCallConfirmDialog";
import { KeyRemovalWarning } from "./KeyRemovalWarning";
import { KeyNotRemovedError, logOutRemovingKeys } from "./removeKeysOnLogout";

/** A logout that has to ask about keys first (built by `useLogoutPrompt`). */
export interface LogoutKeyRequest {
  /** The accounts being logged out whose identity key is in this computer's keystore. */
  pubkeys: string[];
  /** Every account is being logged out, not one. */
  all: boolean;
  /** The logout takes the active account with it, and so any call it is in. */
  endsCall: boolean;
  /** The logout itself. It keeps the keys. */
  logOut: () => void | Promise<void>;
}

interface LogoutKeyDialogProps {
  open: boolean;
  onClose: () => void;
  request: LogoutKeyRequest | null;
}

function AccountName({ pubkey }: { pubkey: string }) {
  const { profile } = useProfile(pubkey);
  return <>{profile?.display_name || profile?.name || `${pubkey.slice(0, 8)}…`}</>;
}

/** "Ada", "Ada and Bo", "Ada, Bo and Cy". */
function AccountNames({ pubkeys }: { pubkeys: readonly string[] }) {
  return (
    <>
      {pubkeys.map((pubkey, i) => (
        <Fragment key={pubkey}>
          {i > 0 && (i === pubkeys.length - 1 ? " and " : ", ")}
          <AccountName pubkey={pubkey} />
        </Fragment>
      ))}
    </>
  );
}

/**
 * Asked when an account whose key is on this computer is logged out: does the
 * key stay here, or go too?
 *
 * Keeping it is the default, and what Enter does. Then the account can be
 * opened again from the login screen, by this person or by anyone else who
 * uses the computer, which is why removing it is offered here at all.
 *
 * Removing it takes a second step that says what it costs. For a key with no
 * confirmed backup that is the account itself, so that step also points at
 * the place the key can be saved first and wants a tick before it goes on.
 * The key is never shown here, so nothing here records a backup.
 *
 * The key is removed before the logout, and the logout happens only if the
 * keystore says no copy is left (`logOutRemovingKeys`). Otherwise the reason
 * is shown and the account stays signed in.
 */
function Question({ request, onClose }: { request: LogoutKeyRequest; onClose: () => void }) {
  const { pubkeys, all, endsCall, logOut } = request;
  const navigate = useNavigate();
  const activePubkey = useAppSelector((s) => s.identity.pubkey);
  const mediaSession = useAppSelector(selectActiveMediaSession);
  const callThatEnds = endsCall ? mediaSession : null;

  const [step, setStep] = useState<"ask" | "remove">("ask");
  const [confirmedBackups, setConfirmedBackups] = useState<readonly string[]>([]);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<KeyNotRemovedError | null>(null);

  // Where Enter lands when the question opens. `autoFocus` alone does not hold:
  // a menu that opened this dialog hands focus back to its own button as it
  // closes, the dialog then recovers focus to its first control, and that one
  // leads to removing the key. This effect runs after both.
  const opensOn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    opensOn.current?.focus();
  }, []);

  // Read when the question opens, so a backup confirmed a moment ago counts.
  // A state that cannot be read counts as no backup.
  const asked = pubkeys.join(",");
  useEffect(() => {
    let current = true;
    for (const pubkey of asked.split(",")) {
      TauriSigner.backupStatus(pubkey).then(
        (status) => {
          if (current && status.backedUp === true) setConfirmedBackups((known) => [...known, pubkey]);
        },
        () => {},
      );
    }
    return () => {
      current = false;
    };
  }, [asked]);

  const many = pubkeys.length > 1;
  const keyWord = many ? "keys" : "key";
  const unbacked = pubkeys.filter((pubkey) => !confirmedBackups.includes(pubkey));
  const activeUnbacked = activePubkey !== null && unbacked.includes(activePubkey);
  const othersUnbacked = unbacked.filter((pubkey) => pubkey !== activePubkey);
  // Some keys went and one did not: the request no longer describes what is
  // signed in, so the only thing left to do here is read what happened.
  const partlyDone = failure !== null && failure.removed.length > 0;

  const keepKeys = () => {
    onClose();
    void logOut();
  };

  const removeKeys = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await logOutRemovingKeys({ pubkeys, activePubkey, logOut });
      onClose();
    } catch (err) {
      if (!(err instanceof KeyNotRemovedError)) {
        // The keys are gone and the logout itself failed: nothing to say here.
        onClose();
        throw err;
      }
      setFailure(err);
    } finally {
      setBusy(false);
    }
  };

  const backUpFirst = () => {
    onClose();
    navigate("/settings?tab=security");
  };

  return (
    <Modal open onClose={busy ? () => {} : onClose}>
      <div className="w-full max-w-md rounded-2xl border-gradient card-glass p-6" data-testid="logout-key-dialog">
        <div className="mb-3 flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
            <KeyRound size={18} />
          </div>
          <ModalTitle className="text-lg font-bold text-heading">
            {all ? (
              "Log out of all accounts?"
            ) : (
              <>
                Log out of <AccountName pubkey={pubkeys[0]} />?
              </>
            )}
          </ModalTitle>
        </div>

        {callThatEnds && <CallDropNotice session={callThatEnds} intent="logout" className="mb-3" />}

        {step === "ask" ? (
          <>
            {all ? (
              <>
                <p className="text-sm text-soft">
                  {many
                    ? "The keys for these accounts are saved on this computer:"
                    : "The key for this account is saved on this computer:"}
                </p>
                <ul className="mt-2 space-y-1" data-testid="logout-key-accounts">
                  {pubkeys.map((pubkey) => (
                    <li key={pubkey} className="flex items-center gap-2 text-sm text-heading">
                      <KeyRound size={12} className="shrink-0 text-muted" />
                      <AccountName pubkey={pubkey} />
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-sm text-soft">This account&apos;s key is saved on this computer.</p>
            )}
            <p className="mt-2 text-sm text-muted">
              {many
                ? "Keep them here and you can log back in from the login screen, as can anyone else who uses this computer. Remove them too and each account needs its secret key to get back in."
                : "Keep it here and you can log back in from the login screen, as can anyone else who uses this computer. Remove it too and the account needs its secret key to get back in."}
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="ghost"
                onClick={() => setStep("remove")}
                className="mr-auto text-red-400 hover:text-red-300"
              >
                Also remove the {keyWord}…
              </Button>
              {/* In a call, Enter must not be what ends it. */}
              <Button
                variant="secondary"
                onClick={onClose}
                autoFocus={callThatEnds !== null}
                ref={callThatEnds ? opensOn : undefined}
              >
                Cancel
              </Button>
              <Button onClick={keepKeys} autoFocus={callThatEnds === null} ref={callThatEnds ? undefined : opensOn}>
                Log out, keep {keyWord}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="mb-2 text-sm text-soft">
              {many
                ? "The keys will be removed from this computer, then the accounts logged out."
                : "The key will be removed from this computer, then the account logged out."}
            </p>
            <KeyRemovalWarning
              backedUp={unbacked.length === 0}
              many={many}
              unbacked={
                all ? (
                  <>
                    You haven&apos;t confirmed a backup of the {unbacked.length > 1 ? "keys" : "key"} for{" "}
                    <span className="font-semibold">
                      <AccountNames pubkeys={unbacked} />
                    </span>
                    .{" "}
                    {unbacked.length > 1
                      ? "Removing them from this computer now ends those accounts for good: no one can recover them."
                      : "Removing it from this computer now ends that account for good: no one can recover it."}
                  </>
                ) : undefined
              }
            >
              <p>
                {othersUnbacked.length === 0
                  ? "Save it first: Settings → Security shows the key."
                  : !activeUnbacked && othersUnbacked.length === 1
                    ? "To save it first, switch to that account and open Settings → Security."
                    : "To save them first, switch to each account and open Settings → Security."}
              </p>
              {activeUnbacked && !partlyDone && (
                <Button variant="secondary" size="sm" onClick={backUpFirst} disabled={busy}>
                  Back up the key first
                </Button>
              )}
            </KeyRemovalWarning>

            {unbacked.length > 0 && !partlyDone && (
              <label className="mt-3 flex items-start gap-2 text-xs text-soft">
                <input
                  type="checkbox"
                  checked={understood}
                  onChange={(e) => setUnderstood(e.target.checked)}
                  disabled={busy}
                  className="mt-0.5 accent-red-500"
                />
                <span>
                  {unbacked.length > 1
                    ? "I understand these accounts can't be recovered without their keys"
                    : "I understand this account can't be recovered without its key"}
                </span>
              </label>
            )}

            {failure && (
              <p className="mt-3 text-xs text-red-400" role="alert" data-testid="logout-key-error">
                {failure.removed.length > 0 && (
                  <>
                    <AccountNames pubkeys={failure.removed} /> {failure.removed.length > 1 ? "were" : "was"} removed
                    from this computer and logged out.{" "}
                  </>
                )}
                {many ? (
                  <>
                    The key for <AccountName pubkey={failure.pubkey} /> was not removed
                  </>
                ) : (
                  "The key was not removed"
                )}
                {failure.reason ? ` (${failure.reason})` : ""}. It is still on this computer, and you are still
                logged in{many ? " to that account" : ""}.
              </p>
            )}

            <div className="mt-5 flex justify-end gap-2">
              {partlyDone ? (
                <Button variant="secondary" onClick={onClose} autoFocus>
                  Close
                </Button>
              ) : (
                <>
                  {/* Focus lands here, not on the button that removes. */}
                  <Button variant="secondary" onClick={() => setStep("ask")} disabled={busy} autoFocus>
                    Back
                  </Button>
                  <Button
                    onClick={() => void removeKeys()}
                    disabled={busy || (unbacked.length > 0 && !understood)}
                    className="bg-red-500 text-white hover:bg-red-600 hover:brightness-100"
                  >
                    {busy && <Spinner size="sm" />}
                    Remove {keyWord} &amp; log out
                  </Button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

function LogoutKeyDialogInner({ open, onClose, request }: LogoutKeyDialogProps) {
  // Mounted per question, so each one starts on the first step.
  if (!open || !request) return null;
  return <Question request={request} onClose={onClose} />;
}

export const LogoutKeyDialog = withModalBoundary(LogoutKeyDialogInner, "logout-key");
