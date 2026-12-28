import { describe, it, expect, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { Ban, Mute, Space } from "@/types/space";

vi.mock("@/lib/api/moderation", () => ({
  fetchBans: vi.fn(),
  fetchMutes: vi.fn(),
  fetchAuditLog: vi.fn().mockResolvedValue([]),
  banMember: vi.fn(),
  unbanMember: vi.fn(),
  muteMember: vi.fn(),
  unmuteMember: vi.fn(),
  kickMember: vi.fn(),
}));
vi.mock("@/lib/api/roles", () => ({ fetchAllMemberRoles: vi.fn().mockResolvedValue([]) }));
vi.mock("../../usePermissions", () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock("../../../profile/useProfile", () => ({ useProfile: () => ({ profile: undefined }) }));
vi.mock("../../../wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));

import * as api from "@/lib/api/moderation";
import { ApiRequestError } from "@/lib/api/client";
import { MemberContextMenu } from "../MemberContextMenu";
import { ModerationTab } from "../ModerationTab";

const ME = "a".repeat(64);
const TARGET = "b".repeat(64);
const BAN: Ban = { id: "ban-1", spaceId: "s1", pubkey: TARGET, bannedBy: "c".repeat(64), createdAt: "2026-01-01T00:00:00Z" } as Ban;
const MUTE: Mute = { id: "mute-1", spaceId: "s1", pubkey: TARGET, mutedBy: "c".repeat(64), expiresAt: 4_000_000_000 } as Mute;
const refusal = new ApiRequestError(403, "DECIDED_ABOVE", "Someone above you made this ban, so you can't change or lift it");

const space = {
  id: "s1", name: "S", hostRelay: "wss://r", mode: "read-write", isPrivate: false,
  adminPubkeys: [ME], memberPubkeys: [ME, TARGET], feedPubkeys: [], creatorPubkey: ME, createdAt: 1,
} as unknown as Space;
const preloadedState = {
  spaces: {
    list: [space], activeSpaceId: null, activeChannelId: null, subscriptions: {}, channels: {}, channelsLoading: {},
    categories: {}, layoutRevision: {}, layoutSupported: {}, pendingInvites: [],
  },
  identity: { pubkey: ME } as never,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.fetchBans).mockResolvedValue([BAN]);
  vi.mocked(api.fetchMutes).mockResolvedValue([MUTE]);
  vi.mocked(api.fetchAuditLog).mockResolvedValue([]);
});

describe("lifting what someone above you decided", () => {
  it.each([
    ["Unban", () => vi.mocked(api.unbanMember)],
    ["Unmute", () => vi.mocked(api.unmuteMember)],
  ])("%s: the row stays and says why, and goes once it works", async (button, call) => {
    call().mockRejectedValueOnce(refusal).mockResolvedValueOnce(undefined);
    renderWithProviders(<ModerationTab spaceId="s1" />, { preloadedState });
    await userEvent.click(await screen.findByRole("button", { name: button }));
    expect((await screen.findByRole("alert")).textContent).toBe(refusal.message);

    await userEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(screen.queryByRole("button", { name: button })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("the member menu, when the server refuses", () => {
  const open = () => {
    const onClose = vi.fn();
    renderWithProviders(<MemberContextMenu open onClose={onClose} pubkey={TARGET} spaceId="s1" />, { preloadedState });
    return onClose;
  };

  it.each([
    ["Ban", () => vi.mocked(api.banMember)],
    ["Kick", () => vi.mocked(api.kickMember)],
  ])("%s: stays open with the reason, and closes once it works", async (action, call) => {
    call().mockRejectedValueOnce(refusal).mockResolvedValueOnce(BAN as never);
    const onClose = open();
    await userEvent.click(screen.getByRole("menuitem", { name: action }));
    await userEvent.click(screen.getByRole("button", { name: action }));
    expect((await screen.findByRole("alert")).textContent).toBe(refusal.message);
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("Mute: the same, and the reason is gone after going back", async () => {
    vi.mocked(api.muteMember).mockRejectedValueOnce(refusal);
    const onClose = open();
    await userEvent.click(screen.getByRole("menuitem", { name: "Mute" }));
    await userEvent.click(screen.getByText("1 hour"));
    expect((await screen.findByRole("alert")).textContent).toBe(refusal.message);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("says something when the server gave no reason", async () => {
    vi.mocked(api.kickMember).mockRejectedValueOnce(new Error(""));
    open();
    await userEvent.click(screen.getByRole("menuitem", { name: "Kick" }));
    await userEvent.click(screen.getByRole("button", { name: "Kick" }));
    expect((await screen.findByRole("alert")).textContent).toBe("That didn't work.");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
