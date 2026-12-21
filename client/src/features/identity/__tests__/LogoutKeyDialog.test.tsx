/**
 * Logging out of an account whose key is on this computer asks what happens
 * to the key. Keeping it is the default. Removing it is the person's choice,
 * behind a second step, and never said to have happened unless it did.
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router-dom";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  backupStatus: vi.fn(),
  markBackedUp: vi.fn(),
  removeAccount: vi.fn(async (_pubkey: string) => {}),
  endMedia: vi.fn(async () => {}),
  /** What happened, in order. */
  steps: [] as string[],
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@/lib/nostr/tauriSigner", () => ({
  TauriSigner: class {
    static backupStatus = h.backupStatus;
    static markBackedUp = h.markBackedUp;
  },
}));
vi.mock("@/lib/nostr/loginFlow", () => ({ removeAccount: h.removeAccount }));
vi.mock("@/features/calling/accountChangeMedia", async (original) => ({
  ...(await original<typeof import("@/features/calling/accountChangeMedia")>()),
  endMediaSessionsForAccountChange: h.endMedia,
}));

const A = "a".repeat(64);
const B = "b".repeat(64);
const PEER = "c".repeat(64);
const NAMES: Record<string, string> = { [A]: "Main", [B]: "Second", [PEER]: "Alice" };

vi.mock("@/features/profile/useProfile", () => ({
  useProfile: (pk: string | null) => ({ profile: pk ? { name: NAMES[pk] ?? "?" } : null }),
}));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { login, setAccounts } from "@/store/slices/identitySlice";
import { startOutgoingCall, setCallState } from "@/store/slices/callSlice";
import { LogoutKeyDialog, type LogoutKeyRequest } from "../LogoutKeyDialog";

function Where() {
  const location = useLocation();
  return <p data-testid="where">{location.pathname + location.search}</p>;
}

const status = (backedUp: boolean) => ({
  backedUp,
  fallbackPresent: !backedUp,
  signedRelease: true,
  keychainTier: "biometric",
  fallbackReason: backedUp ? null : "backup_not_confirmed",
});

function open(request: Partial<LogoutKeyRequest> = {}, inCall = false) {
  const onClose = vi.fn();
  const logOut = vi.fn(async () => {
    h.steps.push("logOut");
  });
  const store = createTestStore();
  store.dispatch(login({ pubkey: A, signerType: "tauri_keystore" }));
  store.dispatch(
    setAccounts([
      { pubkey: A, signerType: "tauri_keystore", addedAt: 1 },
      { pubkey: B, signerType: "tauri_keystore", addedAt: 2 },
    ]),
  );
  if (inCall) {
    store.dispatch(
      startOutgoingCall({ partnerPubkey: PEER, callType: "video", roomId: "r", roomSecretKey: "01".repeat(32), e2ee: true }),
    );
    store.dispatch(setCallState("active"));
  }
  renderWithProviders(
    <>
      <LogoutKeyDialog
        open
        onClose={onClose}
        request={{ pubkeys: [A], all: false, endsCall: true, logOut, ...request }}
      />
      <Where />
    </>,
    { store, route: "/" },
  );
  return { onClose, logOut };
}

const keep = () => screen.getByRole("button", { name: /^log out, keep key/i });
const alsoRemove = () => screen.getByRole("button", { name: /also remove the keys?/i });
const confirmRemove = () => screen.getByRole("button", { name: /^remove keys? & log out$/i });
const deleteCalls = () => h.invoke.mock.calls.filter(([cmd]) => cmd === "keystore_delete_key");

beforeEach(() => {
  h.steps.length = 0;
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (cmd: string, args?: { pubkey?: string }) => {
    h.steps.push(`${cmd}:${NAMES[args?.pubkey ?? ""] ?? ""}`);
  });
  h.backupStatus.mockReset();
  h.backupStatus.mockResolvedValue(status(true));
  h.markBackedUp.mockReset();
  h.removeAccount.mockClear();
  h.endMedia.mockReset();
  h.endMedia.mockImplementation(async () => {
    h.steps.push("endCall");
  });
});

describe("the question", () => {
  it("names the account and offers to keep the key, to remove it too, or to cancel", async () => {
    open();
    const dialog = await screen.findByTestId("logout-key-dialog");
    expect(dialog).toHaveTextContent("Log out of Main?");
    expect(dialog).toHaveTextContent(/key is saved on this computer/i);
    expect(keep()).toBeInTheDocument();
    expect(alsoRemove()).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("keeping the key is the default: Enter logs out and deletes nothing", async () => {
    const { logOut, onClose } = open();
    await screen.findByTestId("logout-key-dialog");
    await vi.waitFor(() => expect(keep()).toHaveFocus());

    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(logOut).toHaveBeenCalledTimes(1));
    expect(deleteCalls()).toEqual([]);
    expect(onClose).toHaveBeenCalled();
  });

  it("Cancel leaves the person logged in, with the key where it was", async () => {
    const { logOut, onClose } = open();
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(logOut).not.toHaveBeenCalled();
    expect(deleteCalls()).toEqual([]);
  });

  it("Escape cancels too", async () => {
    const { logOut, onClose } = open();
    await screen.findByTestId("logout-key-dialog");
    await userEvent.keyboard("{Escape}");

    expect(onClose).toHaveBeenCalled();
    expect(logOut).not.toHaveBeenCalled();
    expect(deleteCalls()).toEqual([]);
  });
});

// The account menu is where most people log out from. As it closes it hands
// focus back to its own button, in the same update that opens this dialog, and
// the dialog then recovers focus to its first control: the one that leads to
// removing the key. Enter must still mean "keep".
describe("opened from a menu that takes focus back as it closes", () => {
  function Menu({ trigger, onPick }: { trigger: RefObject<HTMLButtonElement | null>; onPick: () => void }) {
    useEffect(() => {
      const opener = trigger.current;
      return () => opener?.focus();
    }, [trigger]);
    return <button onClick={onPick}>Logout</button>;
  }

  function AccountMenu({ request }: { request: LogoutKeyRequest }) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [asking, setAsking] = useState(false);
    return (
      <>
        <button ref={trigger}>account</button>
        {!asking && <Menu trigger={trigger} onPick={() => setAsking(true)} />}
        <LogoutKeyDialog open={asking} onClose={() => setAsking(false)} request={request} />
      </>
    );
  }

  function openFromMenu(inCall = false) {
    const logOut = vi.fn(async () => {});
    const store = createTestStore();
    store.dispatch(login({ pubkey: A, signerType: "tauri_keystore" }));
    store.dispatch(setAccounts([{ pubkey: A, signerType: "tauri_keystore", addedAt: 1 }]));
    if (inCall) {
      store.dispatch(
        startOutgoingCall({ partnerPubkey: PEER, callType: "video", roomId: "r", roomSecretKey: "01".repeat(32), e2ee: true }),
      );
      store.dispatch(setCallState("active"));
    }
    renderWithProviders(<AccountMenu request={{ pubkeys: [A], all: false, endsCall: true, logOut }} />, {
      store,
      route: "/",
    });
    return { logOut };
  }

  it("Enter still keeps the key", async () => {
    const { logOut } = openFromMenu();
    await userEvent.click(screen.getByRole("button", { name: "Logout" }));
    await screen.findByTestId("logout-key-dialog");

    expect(keep()).toHaveFocus();
    await userEvent.keyboard("{Enter}");

    expect(logOut).toHaveBeenCalledOnce();
    expect(deleteCalls()).toHaveLength(0);
  });

  it("in a call, focus is on Cancel", async () => {
    const { logOut } = openFromMenu(true);
    await userEvent.click(screen.getByRole("button", { name: "Logout" }));
    await screen.findByTestId("logout-key-dialog");

    expect(screen.getByRole("button", { name: /^cancel$/i })).toHaveFocus();
    expect(logOut).not.toHaveBeenCalled();
  });
});

describe("removing the key too", () => {
  it("takes a second step, and nothing is deleted on the first", async () => {
    open();
    await userEvent.click(await screen.findByRole("button", { name: /also remove the key/i }));

    expect(deleteCalls()).toEqual([]);
    const warning = await screen.findByTestId("key-removal-warning");
    await vi.waitFor(() => expect(warning).toHaveAttribute("data-backed-up", "yes"));
    expect(warning).toHaveTextContent(/irreversible/i);
    // The destructive button is not where Enter lands.
    expect(confirmRemove()).not.toHaveFocus();
  });

  it("deletes the key first, and logs out only once that worked", async () => {
    const { logOut, onClose } = open();
    await userEvent.click(await screen.findByRole("button", { name: /also remove the key/i }));
    await vi.waitFor(() => expect(confirmRemove()).toBeEnabled());
    await userEvent.click(confirmRemove());

    await vi.waitFor(() => expect(logOut).toHaveBeenCalledTimes(1));
    // The call ends while the key can still sign the hang-up.
    expect(h.steps).toEqual(["endCall", "keystore_delete_key:Main", "logOut"]);
    expect(h.invoke).toHaveBeenCalledWith("keystore_delete_key", { pubkey: A });
    expect(onClose).toHaveBeenCalled();
  });

  it("Back returns to the question without deleting anything", async () => {
    const { logOut } = open();
    await userEvent.click(await screen.findByRole("button", { name: /also remove the key/i }));
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(keep()).toBeInTheDocument();
    expect(deleteCalls()).toEqual([]);
    expect(logOut).not.toHaveBeenCalled();
  });

  it("shows the keystore's reason and stays logged in when the key could not be removed", async () => {
    h.invoke.mockRejectedValue("the system keychain still holds it");
    const { logOut, onClose } = open();
    await userEvent.click(await screen.findByRole("button", { name: /also remove the key/i }));
    await vi.waitFor(() => expect(confirmRemove()).toBeEnabled());
    await userEvent.click(confirmRemove());

    const error = await screen.findByTestId("logout-key-error");
    expect(error).toHaveAttribute("role", "alert");
    expect(error).toHaveTextContent(/was not removed/i);
    expect(error).toHaveTextContent("the system keychain still holds it");
    expect(error).toHaveTextContent(/still on this computer/i);
    expect(error).toHaveTextContent(/still logged in/i);
    expect(logOut).not.toHaveBeenCalled();
    expect(h.removeAccount).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("a key with no confirmed backup", () => {
  beforeEach(() => {
    h.backupStatus.mockResolvedValue(status(false));
  });

  it("says the account cannot be recovered, and asks for an explicit confirmation", async () => {
    open();
    await userEvent.click(await screen.findByRole("button", { name: /also remove the key/i }));

    const warning = await screen.findByTestId("key-removal-warning");
    expect(warning).toHaveAttribute("data-backed-up", "no");
    expect(warning).toHaveTextContent(/haven't confirmed a backup/i);
    expect(warning).toHaveTextContent(/no one can recover it/i);
    expect(h.backupStatus).toHaveBeenCalledWith(A);

    expect(confirmRemove()).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: /can't be recovered/i }));
    expect(confirmRemove()).toBeEnabled();
  });

  it("offers to save the key first: that goes to Settings › Security and logs nobody out", async () => {
    const { logOut, onClose } = open();
    await userEvent.click(await screen.findByRole("button", { name: /also remove the key/i }));
    await userEvent.click(await screen.findByRole("button", { name: /back up the key first/i }));

    expect(onClose).toHaveBeenCalled();
    expect(screen.getByTestId("where")).toHaveTextContent("/settings?tab=security");
    expect(logOut).not.toHaveBeenCalled();
    expect(deleteCalls()).toEqual([]);
  });

  // The dialog never shows the key, so it has no business saying it was saved.
  it("never records a backup", async () => {
    const { logOut } = open();
    await userEvent.click(await screen.findByRole("button", { name: /also remove the key/i }));
    await userEvent.click(await screen.findByRole("checkbox", { name: /can't be recovered/i }));
    await userEvent.click(confirmRemove());

    await vi.waitFor(() => expect(logOut).toHaveBeenCalled());
    expect(h.markBackedUp).not.toHaveBeenCalled();
  });

  it("treats a backup state it cannot read as no backup", async () => {
    h.backupStatus.mockRejectedValue(new Error("keystore unavailable"));
    open();
    await userEvent.click(await screen.findByRole("button", { name: /also remove the key/i }));

    expect(await screen.findByTestId("key-removal-warning")).toHaveAttribute("data-backed-up", "no");
    expect(confirmRemove()).toBeDisabled();
  });

  it("for an account that is not the active one, says to switch to it first", async () => {
    open({ pubkeys: [B], endsCall: false });
    expect(await screen.findByTestId("logout-key-dialog")).toHaveTextContent("Log out of Second?");
    await userEvent.click(alsoRemove());

    const warning = await screen.findByTestId("key-removal-warning");
    expect(warning).toHaveTextContent(/switch to that account/i);
    expect(h.backupStatus).toHaveBeenCalledWith(B);
    // Settings › Security shows the active account's key, which is another one.
    expect(screen.queryByRole("button", { name: /back up the key first/i })).toBeNull();
  });
});

describe("logging out of every account", () => {
  const everyone: Partial<LogoutKeyRequest> = { pubkeys: [A, B], all: true };

  it("lists the accounts whose keys are here, and one choice covers them", async () => {
    const { logOut } = open(everyone);
    const dialog = await screen.findByTestId("logout-key-dialog");
    expect(dialog).toHaveTextContent("Log out of all accounts?");
    const listed = screen.getByTestId("logout-key-accounts");
    expect(listed).toHaveTextContent("Main");
    expect(listed).toHaveTextContent("Second");

    await userEvent.click(screen.getByRole("button", { name: /^log out, keep keys$/i }));
    await vi.waitFor(() => expect(logOut).toHaveBeenCalledTimes(1));
    expect(deleteCalls()).toEqual([]);
  });

  it("names the accounts with no confirmed backup in the warning", async () => {
    h.backupStatus.mockImplementation(async (pubkey: string) => status(pubkey === A));
    open(everyone);
    await userEvent.click(await screen.findByRole("button", { name: /also remove the keys/i }));

    const warning = await screen.findByTestId("key-removal-warning");
    await vi.waitFor(() => expect(warning).toHaveTextContent("Second"));
    expect(warning).toHaveAttribute("data-backed-up", "no");
    expect(warning).toHaveTextContent(/haven't confirmed a backup/i);
    expect(warning).not.toHaveTextContent("Main");
    expect(confirmRemove()).toBeDisabled();
  });

  it("removes the other accounts' keys first and the active one last, then logs out", async () => {
    const { logOut } = open(everyone);
    await userEvent.click(await screen.findByRole("button", { name: /also remove the keys/i }));
    await vi.waitFor(() => expect(confirmRemove()).toBeEnabled());
    await userEvent.click(confirmRemove());

    await vi.waitFor(() => expect(logOut).toHaveBeenCalledTimes(1));
    expect(h.steps).toEqual(["keystore_delete_key:Second", "endCall", "keystore_delete_key:Main", "logOut"]);
    expect(h.removeAccount).not.toHaveBeenCalled();
  });

  // An account whose key is gone cannot stay signed in, and one whose key is
  // still here must not be logged out as if it were gone.
  it("when one key will not go: signs out the accounts that were removed, and says which one was not", async () => {
    h.invoke.mockImplementation(async (cmd: string, args?: { pubkey?: string }) => {
      h.steps.push(`${cmd}:${NAMES[args?.pubkey ?? ""] ?? ""}`);
      if (args?.pubkey === A) throw "its key file could not be removed";
    });
    const { logOut, onClose } = open(everyone);
    await userEvent.click(await screen.findByRole("button", { name: /also remove the keys/i }));
    await vi.waitFor(() => expect(confirmRemove()).toBeEnabled());
    await userEvent.click(confirmRemove());

    const error = await screen.findByTestId("logout-key-error");
    expect(error).toHaveTextContent(/key for Main was not removed/i);
    expect(error).toHaveTextContent("its key file could not be removed");
    expect(error).toHaveTextContent(/still logged in/i);
    expect(error).toHaveTextContent(/Second.*removed/i);
    expect(h.removeAccount).toHaveBeenCalledExactlyOnceWith(B);
    expect(logOut).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("during a call", () => {
  it("says the call ends, in the same dialog, and Enter does not land on logging out", async () => {
    const { logOut } = open({}, true);
    const dialog = await screen.findByTestId("logout-key-dialog");
    expect(dialog).toHaveTextContent("You're in a video call with Alice. Logging out ends the call.");
    expect(screen.queryByTestId("end-call-confirm")).toBeNull();

    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus());
    expect(logOut).not.toHaveBeenCalled();
  });

  it("says nothing about the call when the account logged out is not the one in it", async () => {
    open({ pubkeys: [B], endsCall: false }, true);
    const dialog = await screen.findByTestId("logout-key-dialog");
    expect(dialog).not.toHaveTextContent(/ends the call/i);
    await act(async () => {});
  });
});
