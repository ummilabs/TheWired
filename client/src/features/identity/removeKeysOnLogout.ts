import { invoke } from "@tauri-apps/api/core";
import { removeAccount } from "@/lib/nostr/loginFlow";
import { endMediaSessionsForAccountChange } from "@/features/calling/accountChangeMedia";

/**
 * Logging out with the key taken off this computer too.
 *
 * Logging out keeps an account's key (see `removeAccount`). Removing it is the
 * person's own choice, made in the question asked at logout or with Settings ›
 * Security › Delete Key, and this is the one function that carries it out:
 * `keyDeletionCallers.test.ts` fails on any other caller of the keystore
 * command.
 *
 * The key goes first, and the logout happens only once the keystore has said
 * that no copy is left. If it says otherwise the account stays signed in and
 * the caller shows the reason: logging out anyway would look like the key was
 * gone when it is not.
 */

/** A key the keystore did not remove. Its account is still signed in. */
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
      const reason = err instanceof Error ? err.message : typeof err === "string" ? err : "";
      throw new KeyNotRemovedError(pubkey, reason, removed);
    }
    removed.push(pubkey);
  }
  await logOut();
}
