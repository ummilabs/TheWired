import { invoke } from "@tauri-apps/api/core";
import { store } from "@/store";
import { removeAccount } from "@/lib/nostr/loginFlow";
import { forgetSignedOutAccount } from "./forgetSignedOutAccount";
import { endMediaSessionsForAccountChange } from "@/features/calling/accountChangeMedia";

/**
 * Taking an identity key off this computer.
 *
 * Logging out keeps an account's key (see `removeAccount`). Removing it is the
 * person's own choice, made in one of three places, and the two functions here
 * are the only code that carries it out: `keyDeletionCallers.test.ts` fails on
 * any other caller of the keystore command.
 *
 *  - `logOutRemovingKeys`: the question asked at logout, and Settings ›
 *    Security › Delete Key. The account is signed in, so the key goes first
 *    and the logout follows.
 *  - `removeStoredKey`: the list of stored keys on the login screen and in
 *    Add Account. The account is not signed in, so there is no logout.
 *
 * Either way the key counts as removed only once the keystore has said that
 * no copy is left. If it says otherwise nothing else happens and the caller
 * shows the reason: carrying on would look like the key was gone when it is
 * not.
 *
 * The keystore also decides who may ask. A key that has not been unlocked
 * since the app started (every key the list offers) goes only after the
 * operating system has checked who is at the computer: the keystore puts up
 * that prompt itself, inside the call made here, and nothing sent from this
 * file can skip it. A check that is cancelled, fails or could not be asked
 * right now is one more reason the key was not removed, and reaches the
 * caller like any other. A computer with no such check at all is the
 * keystore's to know: there it removes the key with no prompt.
 */

/** A key the keystore did not remove. Its account is as it was: still signed in, or still offered. */
export class KeyNotRemovedError extends Error {
  constructor(
    /** The account whose key is still on this computer. */
    readonly pubkey: string,
    /** The keystore's own reason; empty when it gave none. */
    readonly reason: string,
    /** Accounts whose keys were removed before this one. They have been signed out. */
    readonly removed: readonly string[],
  ) {
    super(reason || "The key could not be removed");
    this.name = "KeyNotRemovedError";
  }
}

/** What a keystore command rejected with: a plain string, as a rule. */
function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : typeof err === "string" ? err : "";
}

interface RemoveKeysOptions {
  /** The keystore accounts whose keys go. */
  pubkeys: readonly string[];
  activePubkey: string | null;
  /** The logout itself, run once every key is gone. */
  logOut: () => void | Promise<void>;
}

export async function logOutRemovingKeys({ pubkeys, activePubkey, logOut }: RemoveKeysOptions): Promise<void> {
  // The active account goes last. If an earlier key will not go, the session
  // is still on an account whose key is here, and the screen that asked is
  // still up to say so.
  const ordered = [...pubkeys.filter((pk) => pk !== activePubkey), ...pubkeys.filter((pk) => pk === activePubkey)];
  const removed: string[] = [];
  for (const pubkey of ordered) {
    try {
      // Its key is deleted next: end the call while it can still sign the hang-up.
      if (pubkey === activePubkey) await endMediaSessionsForAccountChange();
      await invoke("keystore_delete_key", { pubkey });
    } catch (err) {
      // An account whose key is gone cannot stay signed in.
      for (const gone of removed) await removeAccount(gone).catch(() => {});
      throw new KeyNotRemovedError(pubkey, reasonOf(err), removed);
    }
    removed.push(pubkey);
  }
  await logOut();
}

/**
 * Remove the key of an account that is not signed in: one offered by the list
 * of stored keys, on the login screen or in Add Account.
 *
 * There is no session to end here, so this asks the keystore and nothing
 * else: no logout, no account switch, no call ended. Add Account is open
 * while another account is signed in, and that account and its key are not
 * this function's business. An account that is in the running session is
 * refused before the keystore hears of it: its key goes with a logout
 * (`logOutRemovingKeys`), which ends its call and signs it out first.
 *
 * Resolves only when the keystore said no copy is left. Otherwise throws
 * `KeyNotRemovedError` with its reason, and the key is still offered. The
 * call can stay open for as long as the system prompt does: the keystore asks
 * for it before deleting a key nobody has unlocked.
 */
export async function removeStoredKey(pubkey: string): Promise<void> {
  const { pubkey: active, accounts } = store.getState().identity;
  // With nobody signed in (the login screen) the account list can still hold
  // the accounts of a session that was not restored at startup. Those are
  // exactly the keys the login screen offers, so the list alone refuses nothing.
  if (active !== null && (active === pubkey || accounts.some((a) => a.pubkey === pubkey))) {
    throw new KeyNotRemovedError(pubkey, "this account is signed in: log out of it to remove its key", []);
  }
  try {
    await invoke("keystore_delete_key", { pubkey });
  } catch (err) {
    throw new KeyNotRemovedError(pubkey, reasonOf(err), []);
  }
  // The key is gone whatever happens next. A session that was not restored
  // may still list the account: without its key it could never be opened.
  await forgetSignedOutAccount(pubkey).catch(() => {});
}
