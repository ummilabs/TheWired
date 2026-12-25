import type { NostrSigner } from "../signer";

/**
 * Module-level state of the login path. There is exactly one: every file in
 * `login/` reads and writes this object, the way `loginFlow.ts` read and
 * wrote its own top-level variables before it was split.
 */
export const loginState = {
  /** Set at the start of performLogin so subscribeUserData can report own-profile latency. */
  loginStartedAt: 0,

  currentSigner: null as NostrSigner | null,
};

/** What a login leaves running, by name: how to stop it. */
const listeners = new Map<string, () => void>();

/** Every listener that outlives `performLogin` is started through here, so
 *  there is never more than one of each: a login can run again with no cleanup
 *  before it, for example after one that failed half-way. */
export function startListener(name: string, start: () => () => void): void {
  listeners.get(name)?.();
  listeners.set(name, start());
}

/** Leaving an account stops all of them. */
export function stopListeners(): void {
  for (const stop of listeners.values()) stop();
  listeners.clear();
}
