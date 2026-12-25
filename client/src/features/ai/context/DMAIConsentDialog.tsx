import { ShieldAlert } from "lucide-react";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { ModalBoundary } from "@/components/ui/ModalBoundary";
import { useDMAIConsentRequest } from "./dmConsent";

/** Asks before decrypted direct messages go to a model on another computer. */
export function DMAIConsentDialog() {
  const req = useDMAIConsentRequest();
  if (!req) return null;
  return (
    <ModalBoundary label="dm-ai-consent" onClose={() => req.resolve(false)}>
      <Modal open onClose={() => req.resolve(false)}>
        <div className="w-full max-w-sm rounded-2xl card-glass border border-border p-5 shadow-2xl" data-testid="dm-ai-consent">
          <div className="flex items-center gap-2 text-amber-400">
            <ShieldAlert size={18} />
            <ModalTitle className="text-sm font-semibold text-heading">Send direct messages to another computer?</ModalTitle>
          </div>
          <p className="mt-3 text-xs leading-relaxed text-soft">
            This chat contains direct messages. They are end-to-end encrypted, but
            <span className="text-heading"> {req.model}</span> from
            <span className="text-heading"> {req.providerLabel}</span> runs on another computer and would get their
            text, decrypted. The other person has not agreed to that. With a model that runs on this computer, nothing
            leaves it.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => req.resolve(false)}
              className="rounded-lg px-3 py-1.5 text-xs text-soft hover:bg-surface hover:text-heading"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => req.resolve(true)}
              className="rounded-lg bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/25"
              data-testid="dm-ai-consent-accept"
            >
              Allow for this session
            </button>
          </div>
        </div>
      </Modal>
    </ModalBoundary>
  );
}
