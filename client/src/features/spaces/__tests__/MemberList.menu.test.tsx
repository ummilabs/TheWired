// The "…" on a member: loaded and mounted for the one person it is opened for,
// not once for everybody in the space.
import { beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { Space, SpaceMember } from "@/types/space";

vi.mock("@/lib/api/moderation", async (original) => ({
  ...(await original<typeof import("@/lib/api/moderation")>()),
  fetchBans: vi.fn().mockResolvedValue([]),
  fetchMutes: vi.fn().mockResolvedValue([]),
  banMember: vi.fn(),
}));
vi.mock("@/lib/api/roles", async (original) => ({
  ...(await original<typeof import("@/lib/api/roles")>()),
  fetchRoles: vi.fn().mockResolvedValue([]),
  fetchAllMemberRoles: vi.fn(),
}));
vi.mock("@/lib/nostr/groupSubscriptions", async (original) => ({
  ...(await original<typeof import("@/lib/nostr/groupSubscriptions")>()),
  switchSpaceChannel: vi.fn(),
}));
vi.mock("../../profile/useProfile", () => ({
  useProfile: (pubkey: string) => ({ profile: { name: { a: "ash", b: "moss", c: "wren" }[pubkey[0]] } }),
}));
vi.mock("../../profile/UserPopoverContext", () => ({ useUserPopover: () => ({ openUserPopover: vi.fn() }) }));
vi.mock("../../wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));

import * as api from "@/lib/api/moderation";
import { fetchAllMemberRoles } from "@/lib/api/roles";
import { MemberList } from "../MemberList";

const [ASH, MOSS, WREN] = ["a", "b", "c"].map((c) => c.repeat(64));
const member = (pubkey: string): SpaceMember => ({ pubkey, roles: [], joinedAt: "2026-01-01T00:00:00Z" }) as unknown as SpaceMember;
const space = {
  id: "s1", name: "cellar", hostRelay: "wss://r", mode: "read-write", isPrivate: false,
  adminPubkeys: [ASH], memberPubkeys: [ASH, MOSS, WREN], feedPubkeys: [], creatorPubkey: ASH, createdAt: 1,
} as unknown as Space;

const show = () =>
  renderWithProviders(<MemberList />, {
    preloadedState: {
      spaces: {
        list: [space], activeSpaceId: "s1", activeChannelId: null, subscriptions: {}, channels: {}, channelsLoading: {},
        categories: {}, layoutRevision: {}, layoutSupported: {}, pendingInvites: [],
      },
      spaceConfig: {
        roles: {}, members: { s1: [ASH, MOSS, WREN].map(member) }, bans: {}, mutes: {}, loading: {},
        myPermissions: { s1: ["BAN_MEMBERS", "MUTE_MEMBERS", "MANAGE_MEMBERS"] }, myChannelOverrides: {},
      } as never,
      identity: { pubkey: ASH } as never,
    },
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchAllMemberRoles).mockResolvedValue([ASH, WREN].map(member) as never);
});

describe("the menu of a member", () => {
  it("isn't there for anybody until it is opened, and then for that one person", async () => {
    show();
    expect(screen.getAllByRole("button", { name: /^Actions for/ })).toHaveLength(2); // none for oneself
    expect(screen.queryAllByRole("menu", { hidden: true })).toHaveLength(0);

    await userEvent.click(screen.getByRole("button", { name: "Actions for moss" }));
    expect(await screen.findByRole("menuitem", { name: "Ban" })).toBeTruthy();
    expect(screen.queryAllByRole("menu", { hidden: true })).toHaveLength(1);
  });

  it("bans the person it was opened for, without asking for the lists of the settings", async () => {
    vi.mocked(api.banMember).mockResolvedValue({ id: "ban-1", spaceId: "s1", pubkey: MOSS } as never);
    const { store } = show();
    await userEvent.click(screen.getByRole("button", { name: "Actions for moss" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Ban" }));
    await userEvent.click(screen.getByRole("button", { name: "Ban" }));

    await waitFor(() => expect(screen.queryByText("moss")).toBeNull());
    expect(vi.mocked(api.banMember).mock.calls.map(([id, body]) => [id, body.pubkey])).toEqual([["s1", MOSS]]);
    expect(screen.getByText("wren")).toBeTruthy();
    expect(store.getState().spaces.list[0].memberPubkeys).toEqual([ASH, WREN]);
    expect(api.fetchBans).not.toHaveBeenCalled();
    expect(api.fetchMutes).not.toHaveBeenCalled();
  });

  it("closes with Escape and gives the focus back to its button", async () => {
    show();
    const button = screen.getByRole("button", { name: "Actions for wren" });
    await userEvent.click(button);
    await screen.findByRole("menuitem", { name: "Ban" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Ban" })).toBeNull());
    expect(document.activeElement).toBe(button);
  });
});
