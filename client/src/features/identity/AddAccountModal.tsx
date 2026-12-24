import { useMemo, useState } from "react";
import { Download, Plus, X, Radio } from "lucide-react";
import { Modal, ModalTitle } from "../../components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { Button } from "../../components/ui/Button";
import { Spinner } from "../../components/ui/Spinner";
import {
  addAccountFromSecret,
  addBunkerAccount,
  addGeneratedAccount,
  addStoredAccount,
} from "../../lib/nostr/loginFlow";
import { StoredKeys } from "./StoredKeys";
import { setLoginMethod } from "../onboarding/onboardingSlice";
import { useAppDispatch, useAppSelector } from "../../store/hooks";
import { selectActiveMediaSession } from "../calling/accountChangeMedia";
import { CallDropNotice } from "../calling/EndCallConfirmDialog";

interface AddAccountModalProps {
  open: boolean;
  onClose: () => void;
}

function AddAccountModalInner({ open, onClose }: AddAccountModalProps) {
  const dispatch = useAppDispatch();
  const mediaSession = useAppSelector(selectActiveMediaSession);
  const accounts = useAppSelector((s) => s.identity.accounts);
  const activePubkey = useAppSelector((s) => s.identity.pubkey);
  const [nsecInput, setNsecInput] = useState("");
  const [bunkerInput, setBunkerInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The account list is filled at the end of a login; the active account is
  // known before that, and must not be offered either.
  const signedIn = useMemo(
    () => [...accounts.map((a) => a.pubkey), ...(activePubkey ? [activePubkey] : [])],
    [accounts, activePubkey],
  );

  // An account that was logged out of: its key is still in the keystore.
  const handleStored = async (pubkey: string) => {
    setLoading(true);
    setError(null);
    try {
      // Ends the current account's call (if any) before the key swap.
      await addStoredAccount(pubkey);
      dispatch(setLoginMethod("import"));
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't open this key");
    } finally {
      setLoading(false);
    }
  };

  const handleImport = async () => {
    const trimmed = nsecInput.trim();
    if (!trimmed) return;
    setLoading(true);
    setError(null);
    try {
      // Ends the current account's call (if any) before the key swap.
      const result = await addAccountFromSecret(trimmed);
      if (result.status === "already_active") {
        setError("You're already signed in with this key.");
        return;
      }
      dispatch(setLoginMethod("import"));
      setNsecInput("");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Import failed");
    } finally {
      setLoading(false);
    }
  };

  const handleBunker = async () => {
    const trimmed = bunkerInput.trim();
    if (!trimmed) return;
    setLoading(true);
    setError(null);
    try {
      dispatch(setLoginMethod("nip46"));
      const { generateSecretKey } = await import("nostr-tools/pure");
      const { bytesToHex } = await import("@noble/hashes/utils");
      const clientSecretHex = bytesToHex(generateSecretKey());
      await addBunkerAccount(trimmed, clientSecretHex);
      setBunkerInput("");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Bunker connection failed");
    } finally {
      setLoading(false);
    }
  };

  const handleGenerate = async () => {
    setLoading(true);
    setError(null);
    try {
      dispatch(setLoginMethod("generate"));
      // Explicitly generate a new key (don't reuse existing active key)
      await addGeneratedAccount();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Key generation failed");
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose}>
      <div className="w-full max-w-sm rounded-2xl border-gradient card-glass p-6">
        <div className="flex items-center justify-between mb-4">
          <ModalTitle className="text-lg font-bold text-heading">Add Account</ModalTitle>
          <button
            onClick={onClose}
            aria-label="Close"
            className="text-muted hover:text-heading transition-colors"
          >
            <X size={16} />
          </button>
        </div>

        <p className="text-xs text-muted mb-4">
          Import an existing key or generate a new identity.
        </p>

        {mediaSession && <CallDropNotice session={mediaSession} intent="add" className="mb-3" />}

        {error && (
          <div className="mb-3 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-400">
            {error}
          </div>
        )}

        <div className="space-y-3">
          <StoredKeys exclude={signedIn} disabled={loading} onPick={(pk) => void handleStored(pk)} />

          <div className="space-y-2">
            <div className="flex gap-2">
              <input
                type="password"
                value={nsecInput}
                onChange={(e) => setNsecInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleImport();
                }}
                placeholder="nsec1... or hex secret key"
                disabled={loading}
                className="flex-1 rounded-xl bg-field ring-1 ring-border px-3 py-2 text-sm text-heading placeholder-muted focus:ring-primary/30 focus:outline-none"
              />
              <Button
                onClick={handleImport}
                disabled={loading || !nsecInput.trim()}
                className="gap-1.5 whitespace-nowrap"
              >
                {loading ? <Spinner size="sm" /> : <Download size={14} />}
                Import
              </Button>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="h-px flex-1 bg-border-light" />
            <span className="text-xs text-muted">or</span>
            <div className="h-px flex-1 bg-border-light" />
          </div>

          <Button
            onClick={handleGenerate}
            disabled={loading}
            variant="secondary"
            className="w-full gap-2"
          >
            {loading ? <Spinner size="sm" /> : <Plus size={16} />}
            Generate New Identity
          </Button>

          <div className="flex items-center gap-3">
            <div className="h-px flex-1 bg-border-light" />
            <span className="text-xs text-muted">or</span>
            <div className="h-px flex-1 bg-border-light" />
          </div>

          <div className="flex gap-2">
            <input
              type="text"
              value={bunkerInput}
              onChange={(e) => setBunkerInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleBunker();
              }}
              placeholder="bunker://..."
              disabled={loading}
              className="flex-1 rounded-xl bg-field ring-1 ring-border px-3 py-2 text-sm text-heading placeholder-muted focus:ring-primary/30 focus:outline-none"
            />
            <Button
              onClick={handleBunker}
              disabled={loading || !bunkerInput.trim()}
              variant="secondary"
              className="gap-1.5 whitespace-nowrap"
            >
              <Radio size={14} />
              Connect
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

export const AddAccountModal = withModalBoundary(AddAccountModalInner, "add-account");
