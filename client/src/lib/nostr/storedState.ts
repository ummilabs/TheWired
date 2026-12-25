/**
 * Whether what this device stored for the account is in the store yet.
 *
 * A login shows the stored state first and asks the server alongside. The
 * stored notices and unread counts replace what is there, so whatever the
 * server says about a space we are no longer in is applied after them
 * (features/spaces/leaveRemovedSpace.ts). Put in earlier it was undone: nobody
 * was told, and a count stayed that nothing could clear.
 */
let loaded: Promise<void> = Promise.resolve();

/** A login begins. Call the returned function when the stored state is in, and
 *  when the login failed: nothing may wait for good. */
export function storedStateLoading(): () => void {
  let done = () => {};
  loaded = new Promise((resolve) => {
    done = resolve;
  });
  return done;
}

/** Settles once it is in; at once when no login is under way. */
export const storedStateLoaded = (): Promise<void> => loaded;
