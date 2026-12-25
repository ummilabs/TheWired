import { store } from "../../../store";
import { saveUserState, getUserState } from "../../db/userStateStore";
import {
  drainMusicLibrarySync,
} from "../../../features/music/librarySync";
import { resetAll } from "../../../store";
import {
  setAccounts,
  setSwitchingAccount,
} from "../../../store/slices/identitySlice";
import { setActivePubkey, clearAccountState } from "../../db/userStateStore";
import { TauriSigner } from "../tauriSigner";
import { deleteSecret, nip46SecretKey } from "../secretStore";
import { setLoginMethod } from "../../../features/onboarding/onboardingSlice";
import { endMediaSessionsForAccountChange } from "../../../features/calling/accountChangeMedia";
import { forgetDrafts } from "../../../features/drafts/messageDrafts";
import { forgetRetained } from "../../../hooks/useRetainedState";
import { performLogin } from "./performLogin";
import { performCleanup, performLogout, tidyCache } from "./cleanup";
import { loadNip46Connection, type Nip46Connection } from "./signerSession";
import { loginFinished } from "./state";
import type { MultiAccountSession } from "./sessionStore";

// Accounts: switching, adding (import / generate / bunker) and removing.

/** What an account has in memory and in `user_state` goes: messages, drafts,
 *  settings. Its AI chats, article drafts and unpublished releases stay. */
async function forgetAccount(pubkey: string): Promise<void> {
  // Unsent messages leave the memory first, or their next save would write them back.
  forgetDrafts(pubkey);
  forgetRetained(pubkey);
  await clearAccountState(pubkey).catch(() => {});
}

/** Switch to a different stored account */
export async function switchAccount(targetPubkey: string): Promise<void> {
  await loginFinished();
  const session = await getUserState<MultiAccountSession>("session");
  if (!session) throw new Error("No session found");
  const account = session.accounts.find((a) => a.pubkey === targetPubkey);
  if (!account) throw new Error("Account not found");

  // Prevent login screen flash during switch
  store.dispatch(setSwitchingAccount(true));

  try {
    // 0. End any call / voice channel while this account's signer is still
    //    the active one (hang up, clear presence; bounded). A call cannot
    //    move to another account — left running, it kept publishing as the
    //    old account with no UI to leave it.
    await endMediaSessionsForAccountChange();

    // 0b. Publish pending music library/folder edits while this account's
    //    signer is still the active one (bounded; cleanup can't do it).
    await drainMusicLibrarySync();

    // 1. Run cleanup (cancels timers, unsubs listeners, clears caches, disconnects relays)
    const leaving = store.getState().identity.pubkey;
    performCleanup();

    // 1b. That saved the account being left. If it has just been logged out,
    //    its decrypted messages must not stay on disk until the next account
    //    is signed in: that can take long, and the app can be closed meanwhile.
    if (leaving && !session.accounts.some((a) => a.pubkey === leaving)) await forgetAccount(leaving);

    // 2. Switch keystore if Tauri account
    if (account.signerType === "tauri_keystore") {
      await TauriSigner.switchAccount(targetPubkey);
    }

    // 3. Set new activePubkey BEFORE resetAll so any IndexedDB reads during
    //    reset use the correct account prefix (not null/stale)
    setActivePubkey(targetPubkey);

    // 4. Reset Redux store AFTER activePubkey is set
    store.dispatch(resetAll());

    // 5. Update session
    session.activePubkey = targetPubkey;
    await saveUserState("session", session);

    // 6. Login as the new account
    const factoryType: "nip07" | "tauri" | "nip46" =
      account.signerType === "nip07"
        ? "nip07"
        : account.signerType === "nip46"
          ? "nip46"
          : "tauri";
    let nip46Connect: Nip46Connection | undefined;
    if (factoryType === "nip46") {
      nip46Connect = (await loadNip46Connection(targetPubkey)) ?? undefined;
      if (!nip46Connect) throw new Error("No saved bunker connection for this account.");
    }
    await performLogin(factoryType, targetPubkey, nip46Connect);
  } finally {
    store.dispatch(setSwitchingAccount(false));
  }
}

// ─── Adding an account (Add Account modal, Settings › Security › Import) ───
//
// Each of these makes ANOTHER key the active signer, so the current
// account's call is ended first, while its own signer can still sign the
// hang-up. (`TauriSigner.importKey` / `generateKey` / `switchAccount` switch
// the Rust-side active key immediately.)

export type AddAccountResult = { status: "already_active" } | { status: "added"; pubkey: string };

/**
 * Import an nsec / hex secret and make it the active account. Re-importing
 * the account that is already active changes nothing: no re-login, and an
 * ongoing call keeps running. Before this, it reset the app under a live call:
 * the meeting kept going but the UI said "join".
 */
export async function addAccountFromSecret(nsecOrHex: string): Promise<AddAccountResult> {
  // Validates the input and names the target without touching the keystore.
  const pubkey = await TauriSigner.pubkeyForSecret(nsecOrHex);
  if (pubkey === store.getState().identity.pubkey) return { status: "already_active" };

  await changeToNewAccount(
    () => TauriSigner.importKey(nsecOrHex),
    () => logInAs("tauri", pubkey),
  );
  return { status: "added", pubkey };
}

/** Generate a brand-new key and make it the active account. */
export async function addGeneratedAccount(): Promise<void> {
  await changeToNewAccount(
    () => TauriSigner.generateKey(),
    (pubkey) => logInAs("tauri", pubkey, true),
  );
}

/**
 * Sign in with a key the keystore already holds (an account that was logged
 * out of) and make it the active account. Fails, with the session untouched,
 * when the keystore has no such key. The active account is a no-op.
 */
export async function addStoredAccount(pubkey: string): Promise<void> {
  if (pubkey === store.getState().identity.pubkey) return;
  await changeToNewAccount(
    () => TauriSigner.switchAccount(pubkey),
    () => logInAs("tauri", pubkey),
  );
}

/** Connect a NIP-46 bunker and make it the active account. */
export async function addBunkerAccount(bunkerUri: string, clientSecretHex: string): Promise<void> {
  await changeToNewAccount(
    async () => undefined,
    async () => {
      performCleanup();
      store.dispatch(resetAll());
      await performLogin("nip46", undefined, { bunkerUri, clientSecretHex });
    },
  );
}

async function logInAs(type: "tauri", pubkey: string, isNewKey = false): Promise<void> {
  performCleanup();
  store.dispatch(resetAll());
  // After the reset, which clears it: the onboarding offers to back up a new key.
  if (isNewKey) store.dispatch(setLoginMethod("generate"));
  await performLogin(type, pubkey);
}

/**
 * Shared frame: the current account's call is ended while its signer is still
 * active, `takeKey` asks the keystore for the new key, then the loading screen
 * goes up for `login` (which swaps the signer).
 *
 * The loading screen replaces the whole tree, and with it the modal or form
 * that asked. So the keystore step runs before it: when the keystore refuses
 * (the key could not be saved, or is not there), the screen that asked is
 * still up to say why. It used to go up first, and the reason was never seen.
 */
async function changeToNewAccount<K>(takeKey: () => Promise<K>, login: (key: K) => Promise<void>): Promise<void> {
  await loginFinished();
  await endMediaSessionsForAccountChange();
  const key = await takeKey();
  store.dispatch(setSwitchingAccount(true));
  try {
    await login(key);
  } finally {
    store.dispatch(setSwitchingAccount(false));
  }
}

/**
 * Remove a specific account from this session. If it's the last one, full logout.
 *
 * A keystore account's key is NOT deleted here: it stays in the OS keystore,
 * and the login screen and Add Account offer it again (`StoredKeys`). Logging
 * out used to delete it, with no warning, which ended the account for anyone
 * without a backup. Removing a key is the person's own choice, made before
 * this runs: the question asked at logout (`useLogoutPrompt`) or Settings ›
 * Security › Delete Key (see `features/identity/removeKeysOnLogout.ts`).
 */
export async function removeAccount(pubkeyToRemove: string): Promise<void> {
  await loginFinished();
  const session = await getUserState<MultiAccountSession>("session");
  if (!session) return;

  const remaining = session.accounts.filter((a) => a.pubkey !== pubkeyToRemove);

  // Removing the active account: end its call while its signer is still the
  // active one; afterwards nothing could sign the hang-up.
  if (store.getState().identity.pubkey === pubkeyToRemove) {
    await endMediaSessionsForAccountChange();
  }

  // Clear the removed account's IndexedDB data
  await clearAccountState(pubkeyToRemove);

  const account = session.accounts.find((a) => a.pubkey === pubkeyToRemove);
  if (account?.signerType === "nip46") {
    // Ephemeral key is disposable — delete the stored bunker connection.
    await deleteSecret(nip46SecretKey(pubkeyToRemove)).catch(() => {});
  }

  if (remaining.length === 0) {
    // Last account — full logout (which also empties the keystore's memory)
    await performLogout();
    return;
  }

  // The key stays stored, but the keystore must not keep it in memory: signing
  // in again has to read the keystore (Touch ID where the key has it). Done
  // last, once the session has moved to another account.
  const forgetKey = async () => {
    if (account?.signerType !== "tauri_keystore") return;
    await TauriSigner.logOut(pubkeyToRemove).catch(() => {
      // Not the desktop app, or the keystore is unavailable.
    });
  };

  // Switch to another account
  session.accounts = remaining;
  if (session.activePubkey === pubkeyToRemove) {
    session.activePubkey = remaining[0].pubkey;
  }
  await saveUserState("session", session);

  // If we removed the active account, switch
  try {
    if (store.getState().identity.pubkey === pubkeyToRemove) {
      await switchAccount(remaining[0].pubkey);
    } else {
      // Just update the accounts list
      store.dispatch(setAccounts(remaining));
    }
  } finally {
    // Again: what finished while the keystore was asked was saved for it.
    await forgetAccount(pubkeyToRemove);
    await forgetKey();
    tidyCache();
  }
}
