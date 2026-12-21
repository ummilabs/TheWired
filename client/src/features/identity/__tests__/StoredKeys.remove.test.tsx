/**
 * A key kept at logout, or left behind by a lost session, is offered on the
 * login screen and in Add Account. Each row can also remove that key from
 * this computer, without signing in to the account first.
 *
 * It is the person's own choice, behind a second step that says what it
 * costs, and it counts only when the keystore says no copy is left. No
 * session is involved: nothing here logs anyone in or out.
 *
 * Nobody has unlocked such a key, so the keystore has the operating system
 * check who is at the computer before it deletes anything. That happens
 * inside the one keystore call: the page sees the call wait, and then either
 * that the key is gone or why it is not.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { npubEncode } from "nostr-tools/nip19";

const h = vi.hoisted(() => ({
  /** What the stand-in keystore holds. `keystore_delete_key` takes from it. */
  stored: [] as string[],
  invoke: vi.fn(),
  backupStatus: vi.fn(),
  markBackedUp: vi.fn(),
  switchAccount: vi.fn(),
  logOut: vi.fn(),
  clearActive: vi.fn(),
  removeAccount: vi.fn(async (_pubkey: string) => {}),
  performLogout: vi.fn(async () => {}),
  forgetSignedOutAccount: vi.fn(async (_pubkey: string) => {}),
  addStoredAccount: vi.fn(async (_pubkey: string) => {}),
  endMedia: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@/lib/nostr/tauriSigner", () => ({
  TauriSigner: class {
    static listAccounts = async () => [...h.stored];
    static backupStatus = h.backupStatus;
    static markBackedUp = h.markBackedUp;
    static switchAccount = h.switchAccount;
    static logOut = h.logOut;
    static clearActive = h.clearActive;
  },
}));
vi.mock("@/lib/nostr/loginFlow", () => ({
  removeAccount: h.removeAccount,
  performLogout: h.performLogout,
  addStoredAccount: h.addStoredAccount,
  addAccountFromSecret: vi.fn(),
  addGeneratedAccount: vi.fn(),
  addBunkerAccount: vi.fn(),
}));
vi.mock("../forgetSignedOutAccount", () => ({ forgetSignedOutAccount: h.forgetSignedOutAccount }));
vi.mock("@/features/calling/accountChangeMedia", async (original) => ({
  ...(await original<typeof import("@/features/calling/accountChangeMedia")>()),
  endMediaSessionsForAccountChange: h.endMedia,
}));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { login, setAccounts } from "@/store/slices/identitySlice";
import { StoredKeys } from "../StoredKeys";
import { AddAccountModal } from "../AddAccountModal";

const A = "a".repeat(64);
const B = "b".repeat(64);
const win = window as unknown as Record<string, unknown>;

const short = (pubkey: string) => {
  const npub = npubEncode(pubkey);
  return `${npub.slice(0, 14)}…${npub.slice(-8)}`;
};

const status = (backedUp: boolean) => ({
  backedUp,
  fallbackPresent: !backedUp,
  signedRelease: true,
  keychainTier: "biometric",
  fallbackReason: backedUp ? null : "backup_not_confirmed",
});

const row = (pubkey: string) => screen.queryByRole("button", { name: new RegExp(`^${short(pubkey)}.*log in`, "i") });
const removeControl = (pubkey: string) =>
  screen.findByRole("button", { name: `Remove the key for ${short(pubkey)} from this computer` });
const dialog = () => screen.findByTestId("remove-stored-key-dialog");
const confirmRemove = () => screen.getByRole("button", { name: /^remove key$/i });
const deleteCalls = () => h.invoke.mock.calls.filter(([cmd]) => cmd === "keystore_delete_key");

/** Nothing that belongs to a session was touched. */
function expectNoSessionTouched() {
  expect(h.removeAccount).not.toHaveBeenCalled();
  expect(h.performLogout).not.toHaveBeenCalled();
  expect(h.logOut).not.toHaveBeenCalled();
  expect(h.clearActive).not.toHaveBeenCalled();
  expect(h.switchAccount).not.toHaveBeenCalled();
  expect(h.addStoredAccount).not.toHaveBeenCalled();
  expect(h.endMedia).not.toHaveBeenCalled();
}

beforeEach(() => {
  win.__TAURI_INTERNALS__ = {};
  h.stored = [A, B];
  for (const fn of [h.markBackedUp, h.switchAccount, h.logOut, h.clearActive, h.removeAccount, h.performLogout, h.forgetSignedOutAccount, h.addStoredAccount, h.endMedia]) {
    fn.mockClear();
  }
  h.invoke.mockReset();
  // The keystore: removing a key takes it off the list it answers with.
  h.invoke.mockImplementation(async (cmd: string, args?: { pubkey?: string }) => {
    if (cmd === "keystore_delete_key") h.stored = h.stored.filter((pk) => pk !== args?.pubkey);
  });
  h.backupStatus.mockReset();
  h.backupStatus.mockResolvedValue(status(true));
});
afterEach(() => {
  delete win.__TAURI_INTERNALS__;
});

describe("the control on each row", () => {
  it("every stored key has one, next to its Log in button", async () => {
    render(<StoredKeys onPick={vi.fn()} />);

    expect(await removeControl(A)).toBeInTheDocument();
    expect(await removeControl(B)).toBeInTheDocument();
    expect(row(A)).toBeInTheDocument();
    expect(row(B)).toBeInTheDocument();
  });

  it("the first click removes nothing: it opens a confirmation that names the key", async () => {
    const onPick = vi.fn();
    render(<StoredKeys onPick={onPick} />);

    await userEvent.click(await removeControl(B));

    const question = await dialog();
    expect(question).toHaveTextContent(short(B));
    expect(deleteCalls()).toEqual([]);
    expect(row(B)).toBeInTheDocument();
    // Removing is not signing in.
    expect(onPick).not.toHaveBeenCalled();
    // The key itself is never on screen, here or in the list.
    expect(document.body).not.toHaveTextContent(B);
  });

  it("focus starts on the safe choice, so Enter cancels", async () => {
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));
    await dialog();

    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus());
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(screen.queryByTestId("remove-stored-key-dialog")).toBeNull());
    expect(deleteCalls()).toEqual([]);
    expect(row(B)).toBeInTheDocument();
  });

  it("Escape cancels too", async () => {
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));
    await dialog();
    await userEvent.keyboard("{Escape}");

    await vi.waitFor(() => expect(screen.queryByTestId("remove-stored-key-dialog")).toBeNull());
    expect(deleteCalls()).toEqual([]);
    expect(row(B)).toBeInTheDocument();
  });

  it("can't be used while a sign-in is running", async () => {
    render(<StoredKeys disabled onPick={vi.fn()} />);

    const control = await removeControl(B);
    expect(control).toBeDisabled();
    await userEvent.click(control);
    expect(screen.queryByTestId("remove-stored-key-dialog")).toBeNull();
  });
});

describe("a key with a confirmed backup", () => {
  it("shows the Delete Key warning, read for that exact key", async () => {
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));

    const warning = await screen.findByTestId("key-removal-warning");
    expect(warning).toHaveAttribute("data-backed-up", "yes");
    expect(warning).toHaveTextContent(/irreversible/i);
    expect(h.backupStatus).toHaveBeenCalledExactlyOnceWith(B);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(confirmRemove()).toBeEnabled();
    expect(confirmRemove()).not.toHaveFocus();
  });

  it("removes that key through the keystore, and only that key", async () => {
    const onPick = vi.fn();
    render(<StoredKeys onPick={onPick} />);
    await userEvent.click(await removeControl(B));
    await screen.findByTestId("key-removal-warning");
    await userEvent.click(confirmRemove());

    await vi.waitFor(() => expect(row(B)).toBeNull());
    expect(h.invoke.mock.calls).toEqual([["keystore_delete_key", { pubkey: B }]]);
    expect(row(A)).toBeInTheDocument();
    expect(screen.queryByTestId("remove-stored-key-dialog")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(`The key for ${short(B)} was removed from this computer.`);
    expect(onPick).not.toHaveBeenCalled();
    expectNoSessionTouched();
    // The key was never shown here, so nothing records a backup.
    expect(h.markBackedUp).not.toHaveBeenCalled();
  });

  it("the list no longer offers the account after a reload", async () => {
    const first = render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));
    await screen.findByTestId("key-removal-warning");
    await userEvent.click(confirmRemove());
    await vi.waitFor(() => expect(row(B)).toBeNull());
    first.unmount();

    render(<StoredKeys onPick={vi.fn()} />);
    expect(await removeControl(A)).toBeInTheDocument();
    expect(row(B)).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("removing the last key leaves only the line that says so", async () => {
    h.stored = [B];
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));
    await screen.findByTestId("key-removal-warning");
    await userEvent.click(confirmRemove());

    const said = await screen.findByRole("status");
    expect(said).toHaveTextContent(/was removed from this computer/i);
    expect(screen.queryByRole("button", { name: /log in/i })).toBeNull();
    expect(screen.queryByText(/saved on this computer/i)).toBeNull();
    // The control that opened the dialog is gone: focus goes to what replaced it.
    await vi.waitFor(() => expect(said).toHaveFocus());
  });
});

describe("a key with no confirmed backup", () => {
  beforeEach(() => {
    h.backupStatus.mockResolvedValue(status(false));
  });

  it("says the account cannot be recovered and how to save the key first", async () => {
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));

    const warning = await screen.findByTestId("key-removal-warning");
    expect(warning).toHaveAttribute("data-backed-up", "no");
    expect(warning).toHaveTextContent(/haven't confirmed a backup/i);
    expect(warning).toHaveTextContent(/no one can recover it/i);
    expect(warning).toHaveTextContent(/log in with this key/i);
    expect(warning).toHaveTextContent(/Settings → Security/);
    expect(h.backupStatus).toHaveBeenCalledExactlyOnceWith(B);
  });

  it("wants an explicit tick before the button that removes works", async () => {
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));
    await screen.findByTestId("key-removal-warning");

    expect(confirmRemove()).toBeDisabled();
    await userEvent.click(confirmRemove());
    expect(deleteCalls()).toEqual([]);

    await userEvent.click(screen.getByRole("checkbox", { name: /can't be recovered without its key/i }));
    expect(confirmRemove()).toBeEnabled();
    await userEvent.click(confirmRemove());

    await vi.waitFor(() => expect(row(B)).toBeNull());
    expect(deleteCalls()).toEqual([["keystore_delete_key", { pubkey: B }]]);
    // Ticking is not a backup: the key was never shown.
    expect(h.markBackedUp).not.toHaveBeenCalled();
  });

  it("treats a backup state it cannot read as no backup", async () => {
    h.backupStatus.mockRejectedValue(new Error("keystore unavailable"));
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));

    const warning = await screen.findByTestId("key-removal-warning");
    expect(warning).toHaveAttribute("data-backed-up", "no");
    expect(confirmRemove()).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /can't be recovered/i })).not.toBeChecked();
  });

  it("an answer that does not say `backedUp: true` is no backup either", async () => {
    h.backupStatus.mockResolvedValue({});
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));

    expect(await screen.findByTestId("key-removal-warning")).toHaveAttribute("data-backed-up", "no");
    expect(confirmRemove()).toBeDisabled();
  });
});

describe("while the backup state is being read", () => {
  it("nothing can be removed, and no claim is made either way", async () => {
    let answer: (value: unknown) => void = () => {};
    h.backupStatus.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));
    await dialog();

    expect(screen.queryByTestId("key-removal-warning")).toBeNull();
    expect(confirmRemove()).toBeDisabled();

    answer(status(true));
    expect(await screen.findByTestId("key-removal-warning")).toHaveAttribute("data-backed-up", "yes");
    expect(confirmRemove()).toBeEnabled();
  });

  // The spinner is a block element. Inside a paragraph the browser closes the
  // paragraph early and React reports the page as invalid.
  it("is markup the browser accepts as written", async () => {
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      h.backupStatus.mockReturnValue(new Promise(() => {}));
      render(<StoredKeys onPick={vi.fn()} />);
      await userEvent.click(await removeControl(B));
      const shown = await dialog();

      expect(within(shown).getByText(/Checking whether this key has a confirmed backup/)).toBeInTheDocument();
      const nesting = reported.mock.calls.filter((call) => /cannot (be a descendant|contain a nested)/.test(String(call[0])));
      expect(nesting).toEqual([]);
    } finally {
      reported.mockRestore();
    }
  });
});

describe("a removal the keystore refuses", () => {
  beforeEach(() => {
    h.invoke.mockRejectedValue("the system keychain still holds it");
  });

  it("shows the keystore's reason, keeps the row, and never says removed", async () => {
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));
    await screen.findByTestId("key-removal-warning");
    await userEvent.click(confirmRemove());

    const error = await screen.findByTestId("remove-stored-key-error");
    expect(error).toHaveAttribute("role", "alert");
    expect(error).toHaveTextContent(/was not removed/i);
    expect(error).toHaveTextContent("the system keychain still holds it");
    expect(error).toHaveTextContent(/still on this computer/i);

    // The dialog is still up to say so, and the account is still offered.
    expect(screen.getByTestId("remove-stored-key-dialog")).toBeInTheDocument();
    expect(row(B)).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.body).not.toHaveTextContent(/was removed/i);
    expect(h.forgetSignedOutAccount).not.toHaveBeenCalled();
    expectNoSessionTouched();
  });

  it("the row is still there after the dialog is closed, and can be tried again", async () => {
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));
    await screen.findByTestId("key-removal-warning");
    await userEvent.click(confirmRemove());
    await screen.findByTestId("remove-stored-key-error");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByTestId("remove-stored-key-dialog")).toBeNull();
    expect(row(B)).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();

    // A second try starts clean: no old error, and it can succeed.
    h.invoke.mockImplementation(async (cmd: string, args?: { pubkey?: string }) => {
      if (cmd === "keystore_delete_key") h.stored = h.stored.filter((pk) => pk !== args?.pubkey);
    });
    await userEvent.click(await removeControl(B));
    await screen.findByTestId("key-removal-warning");
    expect(screen.queryByTestId("remove-stored-key-error")).toBeNull();
    await userEvent.click(confirmRemove());
    await vi.waitFor(() => expect(row(B)).toBeNull());
  });

  it("a refusal with no reason still says the key is here", async () => {
    h.invoke.mockRejectedValue(undefined);
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));
    await screen.findByTestId("key-removal-warning");
    await userEvent.click(confirmRemove());

    const error = await screen.findByTestId("remove-stored-key-error");
    expect(error).toHaveTextContent("The key was not removed. It is still on this computer.");
    expect(row(B)).toBeInTheDocument();
  });
});

// The keystore's own check, made after Remove is pressed and before anything
// is deleted (`removal_gate` in keystore.rs; the texts below are the ones it
// sends). The page takes no part in it and cannot skip it.
describe("the system check the keystore makes before it removes the key", () => {
  const CANCELLED = "the system check was cancelled";
  const FAILED = "the system could not confirm it's you: Authentication failed";
  const NO_WAY_TO_CHECK =
    "this computer has no way to confirm it's you: log in to this account first, then remove its key when you log out";

  /** The keystore holds its answer back, as it does while the system prompt is up. */
  function keystoreThatWaits() {
    const answer: { removed: () => void; refused: (reason: string) => void } = { removed: () => {}, refused: () => {} };
    h.invoke.mockImplementation((cmd: string, args?: { pubkey?: string }) => {
      if (cmd !== "keystore_delete_key") return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        answer.removed = () => {
          h.stored = h.stored.filter((pk) => pk !== args?.pubkey);
          resolve();
        };
        answer.refused = reject;
      });
    });
    return answer;
  }

  async function pressRemoveFor(pubkey: string) {
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(pubkey));
    await screen.findByTestId("key-removal-warning");
    await userEvent.click(confirmRemove());
  }

  it("comes after the warning and the tick, in the one call that removes", async () => {
    h.backupStatus.mockResolvedValue(status(false));
    const answer = keystoreThatWaits();
    render(<StoredKeys onPick={vi.fn()} />);
    await userEvent.click(await removeControl(B));
    await screen.findByTestId("key-removal-warning");

    // Nothing has reached the keystore: no prompt can be up yet.
    expect(deleteCalls()).toHaveLength(0);
    await userEvent.click(screen.getByRole("checkbox"));
    expect(deleteCalls()).toHaveLength(0);
    await userEvent.click(confirmRemove());

    // One call, for that key, with nothing that could tell the keystore to skip its check.
    expect(deleteCalls()).toEqual([["keystore_delete_key", { pubkey: B }]]);
    await act(async () => answer.removed());
    await vi.waitFor(() => expect(row(B)).toBeNull());
  });

  it("while the computer is asking, nothing is removed and the dialog stays as it is", async () => {
    const answer = keystoreThatWaits();
    await pressRemoveFor(B);

    const box = within(await dialog());
    expect(box.getByRole("button", { name: /remove key$/i })).toBeDisabled();
    expect(box.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    expect(screen.getByTestId("remove-stored-key-dialog")).toBeInTheDocument();
    expect(deleteCalls()).toHaveLength(1);
    expect(row(B)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/was removed/i);
    expect(h.forgetSignedOutAccount).not.toHaveBeenCalled();

    await act(async () => answer.refused(CANCELLED));
    expect(await screen.findByTestId("remove-stored-key-error")).toBeInTheDocument();
  });

  it("a cancelled check says so, keeps the key, and can be tried again from the same dialog", async () => {
    const answer = keystoreThatWaits();
    await pressRemoveFor(B);
    await act(async () => answer.refused(CANCELLED));

    const error = await screen.findByTestId("remove-stored-key-error");
    expect(error).toHaveAttribute("role", "alert");
    expect(error).toHaveTextContent(`The key was not removed (${CANCELLED}). It is still on this computer.`);
    expect(row(B)).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.body).not.toHaveTextContent(/was removed/i);
    expect(h.forgetSignedOutAccount).not.toHaveBeenCalled();
    expectNoSessionTouched();

    // The buttons work again. A second try asks the keystore again, and so the system.
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await userEvent.click(confirmRemove());
    expect(screen.queryByTestId("remove-stored-key-error")).toBeNull();
    expect(deleteCalls()).toHaveLength(2);
    await act(async () => answer.removed());

    await vi.waitFor(() => expect(row(B)).toBeNull());
    expect(await screen.findByRole("status")).toHaveTextContent(`The key for ${short(B)} was removed from this computer.`);
    expect(row(A)).toBeInTheDocument();
  });

  it("a check that failed says what the system said", async () => {
    h.invoke.mockRejectedValue(FAILED);
    await pressRemoveFor(B);

    const error = await screen.findByTestId("remove-stored-key-error");
    expect(error).toHaveTextContent(`The key was not removed (${FAILED}). It is still on this computer.`);
    expect(row(B)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/was removed/i);
  });

  it("a computer with no way to check refuses, and says how the key can be removed instead", async () => {
    h.invoke.mockRejectedValue(NO_WAY_TO_CHECK);
    await pressRemoveFor(B);

    const error = await screen.findByTestId("remove-stored-key-error");
    expect(error).toHaveTextContent(/was not removed/i);
    expect(error).toHaveTextContent("this computer has no way to confirm it's you");
    expect(error).toHaveTextContent("log in to this account first, then remove its key when you log out");
    expect(error).toHaveTextContent(/still on this computer/i);

    // Still offered, so that way is open: its row logs in to it.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(row(B)).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    expect(h.forgetSignedOutAccount).not.toHaveBeenCalled();
    expectNoSessionTouched();
  });
});

// Add Account is shown while another account is signed in. Removing a stored
// key there must leave that account, and its key, exactly as they were.
describe("in Add Account, with another account signed in", () => {
  function openAddAccount() {
    const store = createTestStore();
    store.dispatch(login({ pubkey: A, signerType: "tauri_keystore" }));
    store.dispatch(setAccounts([{ pubkey: A, signerType: "tauri_keystore", addedAt: 1 }]));
    const onClose = vi.fn();
    renderWithProviders(<AddAccountModal open onClose={onClose} />, { store });
    return { store, onClose };
  }

  it("the signed-in account has no row, so no control to remove its key", async () => {
    openAddAccount();

    expect(await removeControl(B)).toBeInTheDocument();
    expect(row(A)).toBeNull();
    expect(screen.queryByRole("button", { name: `Remove the key for ${short(A)} from this computer` })).toBeNull();
  });

  it("removes the other key only: the session and its key are untouched, and Add Account stays open", async () => {
    const { store, onClose } = openAddAccount();
    const before = store.getState().identity;

    await userEvent.click(await removeControl(B));
    await screen.findByTestId("key-removal-warning");
    await userEvent.click(confirmRemove());

    await vi.waitFor(() => expect(row(B)).toBeNull());
    expect(h.invoke.mock.calls).toEqual([["keystore_delete_key", { pubkey: B }]]);
    expect(h.stored).toEqual([A]);
    expect(store.getState().identity).toBe(before);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Add Account" })).toBeInTheDocument();
    expectNoSessionTouched();
  });

  it("Escape closes the confirmation, not Add Account", async () => {
    const { onClose } = openAddAccount();
    await userEvent.click(await removeControl(B));
    const question = await dialog();
    expect(within(question).getByRole("button", { name: "Cancel" })).toBeInTheDocument();

    await userEvent.keyboard("{Escape}");

    await vi.waitFor(() => expect(screen.queryByTestId("remove-stored-key-dialog")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Add Account" })).toBeInTheDocument();
    expect(deleteCalls()).toEqual([]);
  });
});
