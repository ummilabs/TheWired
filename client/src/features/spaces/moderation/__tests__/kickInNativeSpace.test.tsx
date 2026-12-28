import { beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { Space } from "@/types/space";

const mockPublishToHost = vi.fn();
vi.mock("../../publishToHost", () => ({ publishToHost: (...a: unknown[]) => mockPublishToHost(...a) }));
vi.mock("../../../wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));

import { MemberContextMenu } from "../MemberContextMenu";

const ME = "a".repeat(64);
const TARGET = "b".repeat(64);
const space = {
  id: "g1", name: "G", hostRelay: "wss://host.example", spaceType: "nip29-native", mode: "read-write", isPrivate: false,
  adminPubkeys: [ME], memberPubkeys: [ME, TARGET], feedPubkeys: [], creatorPubkey: ME, createdAt: 1,
} as unknown as Space;

function openMenu() {
  const onClose = vi.fn();
  const { store } = renderWithProviders(<MemberContextMenu open onClose={onClose} pubkey={TARGET} spaceId="g1" />, {
    preloadedState: {
      spaces: {
        list: [space], activeSpaceId: null, activeChannelId: null, subscriptions: {}, channels: {}, channelsLoading: {},
        categories: {}, layoutRevision: {}, layoutSupported: {}, pendingInvites: [],
      },
      identity: { pubkey: ME } as never,
    },
  });
  return { onClose, members: () => store.getState().spaces.list[0].memberPubkeys };
}

beforeEach(() => mockPublishToHost.mockReset());

describe("kicking someone from a space that only its relay manages", () => {
  it("says why when the relay refuses, keeps the person on the list, and can be tried again", async () => {
    mockPublishToHost
      .mockRejectedValueOnce(new Error("The space's relay didn't answer. Try again."))
      .mockResolvedValueOnce({});
    const { onClose, members } = openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Kick" }));
    await userEvent.click(screen.getByRole("button", { name: "Kick" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The space's relay didn't answer. Try again.");
    expect(onClose).not.toHaveBeenCalled();
    expect(members()).toEqual([ME, TARGET]);

    await userEvent.click(screen.getByRole("button", { name: "Kick" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(members()).toEqual([ME]);
  });
});
