/** The part of an account's "…" menu that the popover card and the profile page share. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { npubEncode } from "nostr-tools/nip19";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";

const calls = vi.hoisted(() => ({ setMuted: vi.fn(), blockAccount: vi.fn(), report: vi.fn(), persist: vi.fn() }));
vi.mock("@/features/mutes/setMuted", () => ({ setMuted: calls.setMuted, blockAccount: calls.blockAccount }));
vi.mock("@/features/reports/ReportProvider", () => ({ useReport: () => calls.report }));
vi.mock("@/features/friends/feedPrefsPersistence", () => ({ persistCurrentFeedPrefs: calls.persist }));

import { AccountMenuItems } from "../AccountMenuItems";
import { setMuteList } from "@/store/slices/identitySlice";

const ADA = "ab".repeat(32);

function open({ muted = false } = {}) {
  const store = createTestStore();
  if (muted) store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: ADA }], createdAt: 1 }));
  const onClose = vi.fn();
  const onLeave = vi.fn();
  renderWithProviders(<AccountMenuItems pubkey={ADA} onClose={onClose} onLeave={onLeave} />, { store });
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  return { store, onClose, onLeave, click };
}

beforeEach(() => {
  Object.values(calls).forEach((fn) => fn.mockReset());
});

describe("AccountMenuItems", () => {
  it("mutes and closes the menu, blocks and leaves the account", () => {
    const { click, onClose, onLeave } = open();
    click("Mute");
    expect(calls.setMuted).toHaveBeenCalledWith("pubkey", ADA, true);
    expect([onClose.mock.calls.length, onLeave.mock.calls.length]).toEqual([1, 0]);
    click("Block");
    expect(calls.blockAccount).toHaveBeenCalledWith(ADA);
    expect([onClose.mock.calls.length, onLeave.mock.calls.length]).toEqual([1, 1]);
  });

  it("offers a muted account the way back, by either name", () => {
    const { click } = open({ muted: true });
    click("Unmute");
    click("Unblock");
    expect(calls.setMuted.mock.calls).toEqual([["pubkey", ADA, false], ["pubkey", ADA, false]]);
    expect(calls.blockAccount).not.toHaveBeenCalled();
  });

  it("hides from the feed on this device, and shows again", () => {
    const { click, store } = open();
    click("Hide from feed");
    expect(store.getState().feedPrefs.hiddenPubkeys).toEqual([ADA]);
    click("Show in feed");
    expect(store.getState().feedPrefs.hiddenPubkeys).toEqual([]);
    expect(calls.persist).toHaveBeenCalledTimes(2);
    expect(calls.setMuted).not.toHaveBeenCalled();
  });

  it("reports the account and leaves it", () => {
    const { click, onLeave } = open();
    click("Report User");
    expect(calls.report).toHaveBeenCalledWith({ pubkey: ADA });
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it("copies the key, and says so once it is copied", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("not allowed")).mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { click, onClose } = open();
    click("Copy Public Key");
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Copied!" })).toBeNull();
    click("Copy Public Key");
    expect(await screen.findByRole("button", { name: "Copied!" })).toBeTruthy();
    expect(writeText).toHaveBeenLastCalledWith(npubEncode(ADA));
    expect(onClose).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
