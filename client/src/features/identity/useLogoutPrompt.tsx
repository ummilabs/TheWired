import { useCallback, useState } from "react";
import { useStore } from "react-redux";
import type { RootState } from "@/store";
import { lazyModal } from "@/components/ui/lazyView";
import { useEndCallConfirm } from "@/features/calling/EndCallConfirmDialog";
import type { LogoutKeyRequest } from "./LogoutKeyDialog";

const LogoutKeyDialog = lazyModal(
  () => import("./LogoutKeyDialog").then((m) => ({ default: m.LogoutKeyDialog })),
  "logout-key",
);

/**
 * Every control that logs an account out goes through `askToLogOut`.
 *
 * An account whose identity key is in this computer's keystore is asked about
 * that key first (`LogoutKeyDialog`: keep it here, or remove it too). The
 * question is about the accounts being logged out and no others: the keystore
 * can hold other keys, and a remote-signer or extension account has none here,
 * so those log out as before, with the call warning when a call is running.
 *
 * `pubkey` is the account, or null for every account. `logOut` is the logout
 * itself. `endsCall: false` is for removing an account that is not the active
 * one. Render `dialog` once; `confirmIfInCall` is the same one
 * `useEndCallConfirm` gives.
 */
export function useLogoutPrompt() {
  const store = useStore();
  const { confirmIfInCall, dialog: endCallDialog } = useEndCallConfirm();
  const [request, setRequest] = useState<LogoutKeyRequest | null>(null);

  const askToLogOut = useCallback(
    (pubkey: string | null, logOut: () => void | Promise<void>, { endsCall = true } = {}) => {
      const { accounts, pubkey: active, signerType } = (store.getState() as RootState).identity;
      // The account list is filled at the end of a login; the active account is known before that.
      const known = active && !accounts.some((a) => a.pubkey === active) ? [...accounts, { pubkey: active, signerType }] : accounts;
      const pubkeys =
        "__TAURI_INTERNALS__" in window
          ? known.filter((a) => a.signerType === "tauri_keystore" && (!pubkey || a.pubkey === pubkey)).map((a) => a.pubkey)
          : [];
      if (pubkeys.length > 0) setRequest({ pubkeys, all: !pubkey, endsCall, logOut });
      else if (endsCall) confirmIfInCall("logout", logOut);
      else void logOut();
    },
    [store, confirmIfInCall],
  );
  const close = useCallback(() => setRequest(null), []);

  const dialog = (
    <>
      {endCallDialog}
      <LogoutKeyDialog open={request !== null} onClose={close} request={request} />
    </>
  );

  return { askToLogOut, confirmIfInCall, dialog };
}
