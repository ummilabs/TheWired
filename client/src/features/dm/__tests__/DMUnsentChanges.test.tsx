import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { lunaVega, riverChen } from "@/__tests__/fixtures/testUsers";
import { login } from "@/store/slices/identitySlice";
import type { DMMessage as DMMessageType } from "@/store/slices/dmSlice";

vi.mock("../../profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("../../profile/UserPopoverContext", () => ({ useUserPopover: () => ({ open: vi.fn() }) }));
vi.mock("../DMMessageContextMenu", () => ({ DMMessageContextMenu: () => null }));

import { DMMessage } from "../DMMessage";

const ME = lunaVega.pubkey;
const PEER = riverChen.pubkey;

const base: DMMessageType = {
  id: "m1", senderPubkey: ME, content: "hello", createdAt: 1_700_000_000, wrapId: "w1", rumorId: "r".repeat(64),
};

/** The row, always grouped: a grouped row of the other person has no line of
 *  its own under it, so a failure must bring one. */
function renderRow(message: DMMessageType) {
  const store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
  const onRetryChange = vi.fn();
  render(
    <MemoryRouter>
      <Provider store={store}>
        <DMMessage message={message} partnerPubkey={PEER} isGrouped onRetryChange={onRetryChange} />
      </Provider>
    </MemoryRouter>,
  );
  return onRetryChange;
}
const retryButtons = () => screen.queryAllByRole("button", { name: /^Try again/ });

describe("a change to a message that did not go out", () => {
  it.each([
    ["an edit", { ...base, editedContent: "fixed" }, { type: "edit" }, "Edit not sent"],
    ["a delete, on the placeholder", { ...base, content: "", isDeleted: true }, { type: "delete" }, "Delete not sent"],
    ["a reaction to their message", { ...base, senderPubkey: PEER, reactions: { "🔥": [ME] } }, { type: "react", emoji: "🔥" }, "Reaction not sent"],
    ["a removed reaction", { ...base, senderPubkey: PEER }, { type: "unreact", emoji: "🔥" }, "Reaction not removed"],
  ] as const)("%s: says so, and hands the change back to be sent again", (_name, message, change, text) => {
    const failed = { ...change, failed: true };
    const row: DMMessageType = { ...message, unsent: [failed] } as DMMessageType;
    const onRetryChange = renderRow(row);
    expect(screen.getByText(text)).toBeInTheDocument();
    fireEvent.click(retryButtons()[0]);
    expect(onRetryChange).toHaveBeenCalledExactlyOnceWith(row, failed);
  });

  it("one that still waits for an answer shows nothing", () => {
    renderRow({ ...base, editedContent: "fixed", unsent: [{ type: "edit", wrapId: "w9" }] });
    expect(screen.queryByText("Edit not sent")).toBeNull();
    expect(retryButtons()).toHaveLength(0);
  });

  it("a message that failed itself offers only its own Resend, which sends what the row shows", () => {
    renderRow({ ...base, status: "failed", editedContent: "fixed", unsent: [{ type: "edit", failed: true }] });
    expect(screen.getByTestId("dm-failed")).toBeInTheDocument();
    expect(retryButtons()).toHaveLength(0);
  });
});
