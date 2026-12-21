/**
 * `removeStoredKey`: taking the key of an account that is not signed in off
 * this computer, from the list of stored keys.
 *
 * It asks the keystore and nothing else. An account in the running session
 * is refused before the keystore hears of it: that key goes with a logout,
 * which this is not.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  removeAccount: vi.fn(async (_pubkey: string) => {}),
  forgetSignedOutAccount: vi.fn(async (_pubkey: string) => {}),
  endMedia: vi.fn(async () => {}),
  /** What happened, in order. */
  steps: [] as string[],
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@/lib/nostr/loginFlow", () => ({ removeAccount: h.removeAccount }));
vi.mock("../forgetSignedOutAccount", () => ({ forgetSignedOutAccount: h.forgetSignedOutAccount }));
vi.mock("@/features/calling/accountChangeMedia", async (original) => ({
  ...(await original<typeof import("@/features/calling/accountChangeMedia")>()),
  endMediaSessionsForAccountChange: h.endMedia,
}));

import { store, resetAll } from "@/store";
import { login, setAccounts } from "@/store/slices/identitySlice";
import { KeyNotRemovedError, removeStoredKey } from "../removeKeysOnLogout";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

beforeEach(() => {
  store.dispatch(resetAll());
  h.steps.length = 0;
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (cmd: string) => {
    h.steps.push(cmd);
  });
  h.removeAccount.mockClear();
  h.endMedia.mockClear();
  h.forgetSignedOutAccount.mockReset();
  h.forgetSignedOutAccount.mockImplementation(async () => {
    h.steps.push("forgetSignedOutAccount");
  });
});

describe("with nobody signed in (the login screen)", () => {
  it("asks the keystore to remove that key, by its pubkey", async () => {
    await removeStoredKey(B);

    expect(h.invoke.mock.calls).toEqual([["keystore_delete_key", { pubkey: B }]]);
    expect(h.removeAccount).not.toHaveBeenCalled();
    expect(h.endMedia).not.toHaveBeenCalled();
  });

  // A session that could not be restored at startup leaves its accounts in
  // the list while nobody is signed in. Their keys are what the login screen
  // offers, so they must be removable.
  it("removes a key whose account is still listed by a session that was not restored", async () => {
    store.dispatch(setAccounts([{ pubkey: B, signerType: "tauri_keystore", addedAt: 1 }]));
    expect(store.getState().identity.pubkey).toBeNull();

    await removeStoredKey(B);

    expect(h.invoke.mock.calls).toEqual([["keystore_delete_key", { pubkey: B }]]);
  });

  it("then has the saved session forget the account, once the key is gone", async () => {
    await removeStoredKey(B);

    expect(h.forgetSignedOutAccount).toHaveBeenCalledExactlyOnceWith(B);
    expect(h.steps).toEqual(["keystore_delete_key", "forgetSignedOutAccount"]);
  });

  it("a session that cannot be updated does not turn a removed key into a failure", async () => {
    h.forgetSignedOutAccount.mockRejectedValue(new Error("database unavailable"));

    await expect(removeStoredKey(B)).resolves.toBeUndefined();
  });
});

describe("a key the keystore does not remove", () => {
  it.each([
    ["a string, as keystore commands reject", "its key file could not be removed", "its key file could not be removed"],
    ["an Error", new Error("the system keychain could not be reached: locked"), "the system keychain could not be reached: locked"],
    ["nothing", undefined, ""],
  ])("fails with the keystore's reason (%s)", async (_name, rejection, reason) => {
    h.invoke.mockRejectedValue(rejection);

    const error = await removeStoredKey(B).then(
      () => null,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(KeyNotRemovedError);
    expect((error as KeyNotRemovedError).pubkey).toBe(B);
    expect((error as KeyNotRemovedError).reason).toBe(reason);
    expect((error as KeyNotRemovedError).removed).toEqual([]);
    // The key is still here: nothing about the account is forgotten.
    expect(h.forgetSignedOutAccount).not.toHaveBeenCalled();
    expect(h.removeAccount).not.toHaveBeenCalled();
  });
});

describe("an account in the running session", () => {
  beforeEach(() => {
    store.dispatch(login({ pubkey: A, signerType: "tauri_keystore" }));
    store.dispatch(
      setAccounts([
        { pubkey: A, signerType: "tauri_keystore", addedAt: 1 },
        { pubkey: C, signerType: "tauri_keystore", addedAt: 2 },
      ]),
    );
  });

  it.each([
    ["the active account", A],
    ["another signed-in account", C],
  ])("is refused before the keystore is asked: %s", async (_name, pubkey) => {
    const error = await removeStoredKey(pubkey).then(
      () => null,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(KeyNotRemovedError);
    expect((error as KeyNotRemovedError).reason).toMatch(/signed in/i);
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.forgetSignedOutAccount).not.toHaveBeenCalled();
    expect(store.getState().identity.pubkey).toBe(A);
  });

  it("a key of an account that is not in the session is removed, and the session is left as it was", async () => {
    const before = store.getState().identity;

    await removeStoredKey(B);

    expect(h.invoke.mock.calls).toEqual([["keystore_delete_key", { pubkey: B }]]);
    expect(store.getState().identity).toBe(before);
    expect(h.removeAccount).not.toHaveBeenCalled();
    expect(h.endMedia).not.toHaveBeenCalled();
  });
});
