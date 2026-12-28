import { store } from "../../../store";
import { getActivePubkey } from "../../db/userStateStore";
import { loginState } from "./state";

/** What `work` answers, or null if the account has been left meanwhile. For
 *  everything that is shown, saved or dialed after a wait.
 *
 *  Leaving an account lets go of its signer and hangs up its relays first. The
 *  store names it until some waits later, and during a switch the storage does
 *  too: the keystore may ask for a finger in between. A relay that is dialed in
 *  that time stays connected for the next account. */
export async function unlessLeft<T>(pubkey: string, work: Promise<T>): Promise<T | null> {
  const signer = loginState.currentSigner;
  const answer = await work;
  const isStillHere =
    loginState.currentSigner === signer && getActivePubkey() === pubkey && store.getState().identity.pubkey === pubkey;
  return isStillHere ? answer : null;
}
