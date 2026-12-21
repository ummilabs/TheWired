import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({ listAccounts: vi.fn() }));

vi.mock("@/lib/nostr/tauriSigner", () => ({
  TauriSigner: class {
    static listAccounts = h.listAccounts;
  },
}));

import { StoredKeys } from "../StoredKeys";

const A = "a".repeat(64);
const B = "b".repeat(64);
const win = window as unknown as Record<string, unknown>;

describe("StoredKeys", () => {
  beforeEach(() => {
    h.listAccounts.mockReset();
    win.__TAURI_INTERNALS__ = {};
  });
  afterEach(() => {
    delete win.__TAURI_INTERNALS__;
  });

  it("offers each key the keystore holds, and signs in with the one picked", async () => {
    h.listAccounts.mockResolvedValue([A, B]);
    const onPick = vi.fn();
    render(<StoredKeys onPick={onPick} />);

    const buttons = await screen.findAllByRole("button", { name: /npub1.*log in/i });
    expect(buttons).toHaveLength(2);
    expect(screen.getByText(/keys saved on this computer/i)).toBeInTheDocument();
    // The key itself is never on screen, only its public name.
    expect(screen.getByTestId("stored-keys")).not.toHaveTextContent(A);

    await userEvent.click(buttons[1]);
    expect(onPick).toHaveBeenCalledExactlyOnceWith(B);
  });

  it("leaves out accounts that are already signed in", async () => {
    h.listAccounts.mockResolvedValue([A, B]);
    render(<StoredKeys exclude={[A]} onPick={vi.fn()} />);

    expect(await screen.findAllByRole("button", { name: /log in/i })).toHaveLength(1);
    expect(screen.getByText(/a key saved on this computer/i)).toBeInTheDocument();
  });

  it("renders nothing when every stored key is signed in, or there are none", async () => {
    h.listAccounts.mockResolvedValue([A]);
    const { container, unmount } = render(<StoredKeys exclude={[A]} onPick={vi.fn()} />);
    await waitFor(() => expect(h.listAccounts).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    unmount();

    h.listAccounts.mockResolvedValue([]);
    const empty = render(<StoredKeys onPick={vi.fn()} />);
    await waitFor(() => expect(h.listAccounts).toHaveBeenCalledTimes(2));
    expect(empty.container).toBeEmptyDOMElement();
  });

  it("ignores anything in the list that is not a pubkey", async () => {
    h.listAccounts.mockResolvedValue(["", "nope", "A".repeat(64), `${A}0`, 7, null, B]);
    render(<StoredKeys onPick={vi.fn()} />);

    expect(await screen.findAllByRole("button", { name: /log in/i })).toHaveLength(1);
  });

  it("renders nothing when the keystore can't be read", async () => {
    h.listAccounts.mockRejectedValue(new Error("keystore unavailable"));
    const { container } = render(<StoredKeys onPick={vi.fn()} />);
    await waitFor(() => expect(h.listAccounts).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("does not ask the keystore outside the desktop app", () => {
    delete win.__TAURI_INTERNALS__;
    const { container } = render(<StoredKeys onPick={vi.fn()} />);
    expect(h.listAccounts).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it("can't be used while another sign-in is running", async () => {
    h.listAccounts.mockResolvedValue([A]);
    const onPick = vi.fn();
    render(<StoredKeys disabled onPick={onPick} />);

    const button = await screen.findByRole("button", { name: /log in/i });
    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(onPick).not.toHaveBeenCalled();
  });
});
