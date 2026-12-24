import { store } from "@/store";
import { setAccounts } from "@/store/slices/identitySlice";
import { clearAccountState, deleteUserState, getUserState, saveUserState } from "@/lib/db/userStateStore";
import type { MultiAccountSession } from "@/lib/nostr/loginFlow";

/**
 * Forget an account that is not signed in: its entry in the saved session and
 * its cached state. Called once its key has been removed from this computer
 * through the list of stored keys (`removeKeysOnLogout.ts`).
 *
 * Usually there is nothing to forget, because logging out already removed
 * both. The case this is for is a session that could not be restored at
 * startup (the keychain prompt was dismissed, say): the login screen is up,
 * nobody is signed in, and the saved session still lists its accounts. An
 * account left there with no key is what the next start would try to open,
 * and it would sit in the account menu as an entry nothing can open.
 *
 * Only an entry that signs with the keystore goes. The same person can be in
 * the session through a remote signer, which never needed the stored key.
 *
 * Does nothing while anyone is signed in: an account in a running session is
 * logged out with `removeAccount`, which ends its call and switches away.
 *
 * This reads and writes the session the login code owns (`login/accounts.ts`
 * does the same for a logout). It lives here, with the one feature that needs
 * it, because the login code is in the startup bundle and this is not: it
 * loads with the dialog that removes a stored key.
 */
export async function forgetSignedOutAccount(pubkey: string): Promise<void> {
  if (store.getState().identity.pubkey !== null) return;

  const session = await getUserState<MultiAccountSession>("session");
  // The session is read back from disk: act only on the shape this needs.
  if (!session || !Array.isArray(session.accounts)) return;
  const isIt = (a: MultiAccountSession["accounts"][number]) => a.pubkey === pubkey && a.signerType === "tauri_keystore";
  if (!session.accounts.some(isIt)) return;

  const remaining = session.accounts.filter((a) => !isIt(a));
  await clearAccountState(pubkey);
  if (remaining.length === 0) {
    await deleteUserState("session");
  } else {
    const activePubkey = remaining.some((a) => a.pubkey === session.activePubkey) ? session.activePubkey : remaining[0].pubkey;
    await saveUserState("session", { accounts: remaining, activePubkey } satisfies MultiAccountSession);
  }
  store.dispatch(setAccounts(remaining));
}
