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

/** A login shows the app as soon as it knows the account, and reads what is
 *  stored for it behind that. */
interface Login {
  /** It has to stop. */
  isLeft: boolean;
  done: Promise<void>;
}
const logins = new Set<Login>();

/** How long leaving an account waits for its login. */
const LOGIN_WAIT_MS = 5_000;

/** Run the steps of a login. They ask `isLeft` after a step that can take long,
 *  and stop when it says so. */
export async function runLogin(steps: (isLeft: () => boolean) => Promise<void>): Promise<void> {
  const login: Login = { isLeft: false, done: Promise.resolve() };
  logins.add(login);
  login.done = steps(() => login.isLeft);
  try {
    await login.done;
  } finally {
    logins.delete(login);
  }
}

/** Every way to leave an account waits for this first. A login that is still
 *  going on would start its listeners again after the clean-up, and save the
 *  account as signed in. It gets a moment to finish, because only then the
 *  account is on the list of the saved session. */
export async function loginFinished(): Promise<void> {
  const running = [...logins];
  if (running.length === 0) return;
  const finished = Promise.allSettled(running.map((login) => login.done));
  await Promise.race([finished, new Promise((next) => setTimeout(next, LOGIN_WAIT_MS))]);
  for (const login of running) login.isLeft = true;
}
