import { store } from "@/store";
import { addNotification } from "@/store/slices/notificationSlice";
import { nip46ApprovalLabel, nip46NeedsApproval } from "./nip46Perms";

/**
 * NIP-46 requests the bunker asks the user about (nip46Perms.ts): which ones
 * they are, and the nudge that sends the user to their signer. publish.ts
 * routes these to the approval lane of the signing queue.
 */

/** Whether signing this kind may wait on the user at their NIP-46 bunker. */
export function needsBunkerApproval(kind: number): boolean {
  return store.getState().identity.signerType === "nip46" && nip46NeedsApproval(kind);
}

/** How long an approval request may sit before the user is told to look at their signer. */
export const BUNKER_APPROVAL_HINT_MS = 1_500;

/**
 * Tell the user to approve a request in their signer if it is still waiting
 * after a moment (a bunker that approves on its own answers before that).
 * Bunkers that send an auth_url get the URL opened as well (signerSession's
 * handleBunkerAuthUrl). Returns a function that cancels the hint.
 */
export function hintBunkerApproval(kind: number): () => void {
  const timer = setTimeout(() => {
    store.dispatch(
      addNotification({
        id: `bunker-approve-${Date.now()}`,
        type: "chat",
        title: "Approve in your signer",
        body: `Your remote signer is asking you to approve ${nip46ApprovalLabel(kind)}.`,
        timestamp: Date.now(),
      }),
    );
  }, BUNKER_APPROVAL_HINT_MS);
  return () => clearTimeout(timer);
}
