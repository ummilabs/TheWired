/**
 * Which logouts ask about a key. Only an account whose identity key is in
 * this computer's keystore is asked about, and only about its own key.
 * Everything else logs out as it always did.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen, fireEvent, act } from "@testing-library/react";

const h = vi.hoisted(() => ({
  invoke: vi.fn(async () => {}),
  backupStatus: vi.fn(async () => ({ backedUp: true })),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@/lib/nostr/tauriSigner", () => ({
  TauriSigner: class {
    static backupStatus = h.backupStatus;
  },
}));
vi.mock("@/lib/nostr/loginFlow", () => ({ removeAccount: vi.fn() }));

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
import type { SignerType } from "@/store/slices/identitySlice";
import { useLogoutPrompt } from "../useLogoutPrompt";

function Harness({ pubkey, run, endsCall }: { pubkey: string | null; run: () => void; endsCall?: boolean }) {
  const { askToLogOut, dialog } = useLogoutPrompt();
  return (
    <>
      <button onClick={() => askToLogOut(pubkey, run, endsCall === undefined ? undefined : { endsCall })}>
        log out
      </button>
      {dialog}
    </>
  );
}

interface Setup {
  /** [pubkey, signer] per account; the first is the active one. */
  accounts: Array<[string, SignerType]>;
  target: string | null;
  inCall?: boolean;
  endsCall?: boolean;
}

function setup({ accounts, target, inCall = false, endsCall }: Setup) {
  const run = vi.fn();
  const store = createTestStore();
  store.dispatch(login({ pubkey: accounts[0][0], signerType: accounts[0][1] }));
  store.dispatch(setAccounts(accounts.map(([pubkey, signerType], i) => ({ pubkey, signerType, addedAt: i }))));
  if (inCall) {
    store.dispatch(
      startOutgoingCall({ partnerPubkey: PEER, callType: "video", roomId: "r", roomSecretKey: "01".repeat(32), e2ee: true }),
    );
    store.dispatch(setCallState("active"));
  }
  renderWithProviders(<Harness pubkey={target} run={run} endsCall={endsCall} />, { store });
  return { run };
}

const desktop = window as unknown as Record<string, unknown>;

beforeEach(() => {
  desktop.__TAURI_INTERNALS__ = {};
  h.invoke.mockClear();
  h.backupStatus.mockClear();
});

afterEach(() => {
  delete desktop.__TAURI_INTERNALS__;
});

describe("accounts with no key on this computer", () => {
  it.each([["nip46"], ["nip07"]] as const)("a %s account logs out at once, with no question", async (signer) => {
    const { run } = setup({ accounts: [[A, signer]], target: A });
    fireEvent.click(screen.getByText("log out"));

    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => {});
    expect(screen.queryByTestId("logout-key-dialog")).toBeNull();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("outside the desktop app nothing is asked: there is no keystore", async () => {
    delete desktop.__TAURI_INTERNALS__;
    const { run } = setup({ accounts: [[A, "tauri_keystore"]], target: A });
    fireEvent.click(screen.getByText("log out"));

    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => {});
    expect(screen.queryByTestId("logout-key-dialog")).toBeNull();
  });

  // The keystore can hold the key of another account, signed in or not. It
  // must never be offered for removal under this account's name.
  it("a remote-signer account is not asked about another account's stored key", async () => {
    const { run } = setup({ accounts: [[A, "nip46"], [B, "tauri_keystore"]], target: A });
    fireEvent.click(screen.getByText("log out"));

    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => {});
    expect(screen.queryByTestId("logout-key-dialog")).toBeNull();
    expect(h.backupStatus).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("mid-call, it still asks about the call first, as before", () => {
    const { run } = setup({ accounts: [[A, "nip07"]], target: A, inCall: true });
    fireEvent.click(screen.getByText("log out"));

    expect(run).not.toHaveBeenCalled();
    expect(screen.getByTestId("end-call-confirm")).toBeInTheDocument();
    fireEvent.click(screen.getByText("End call & log out"));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("removing an account that is not in the call asks nothing", () => {
    const { run } = setup({ accounts: [[A, "nip07"], [B, "nip46"]], target: B, inCall: true, endsCall: false });
    fireEvent.click(screen.getByText("log out"));

    expect(run).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("end-call-confirm")).toBeNull();
  });
});

describe("accounts whose key is on this computer", () => {
  it("asks before anything happens", async () => {
    const { run } = setup({ accounts: [[A, "tauri_keystore"]], target: A });
    fireEvent.click(screen.getByText("log out"));

    expect(await screen.findByTestId("logout-key-dialog")).toHaveTextContent("Log out of Main?");
    expect(run).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("asks about the account being logged out, not the active one", async () => {
    const { run } = setup({ accounts: [[A, "nip46"], [B, "tauri_keystore"]], target: B, endsCall: false });
    fireEvent.click(screen.getByText("log out"));

    expect(await screen.findByTestId("logout-key-dialog")).toHaveTextContent("Log out of Second?");
    expect(h.backupStatus).toHaveBeenCalledWith(B);
    expect(run).not.toHaveBeenCalled();
  });

  it("logging out of everything lists only the accounts with a key here", async () => {
    setup({ accounts: [[A, "nip46"], [B, "tauri_keystore"]], target: null });
    fireEvent.click(screen.getByText("log out"));

    const dialog = await screen.findByTestId("logout-key-dialog");
    expect(dialog).toHaveTextContent("Log out of all accounts?");
    const listed = screen.getByTestId("logout-key-accounts");
    expect(listed).toHaveTextContent("Second");
    expect(listed).not.toHaveTextContent("Main");
  });

  it("mid-call there is one dialog, and it carries the call warning", async () => {
    const { run } = setup({ accounts: [[A, "tauri_keystore"]], target: A, inCall: true });
    fireEvent.click(screen.getByText("log out"));

    const dialog = await screen.findByTestId("logout-key-dialog");
    expect(dialog).toHaveTextContent(/Logging out ends the call/);
    expect(screen.queryByTestId("end-call-confirm")).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("cancelling closes the question and logs nobody out", async () => {
    const { run } = setup({ accounts: [[A, "tauri_keystore"]], target: A });
    fireEvent.click(screen.getByText("log out"));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(screen.queryByTestId("logout-key-dialog")).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
});
