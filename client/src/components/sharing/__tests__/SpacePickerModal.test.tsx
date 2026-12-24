import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import type { MyRights } from "@/features/spaces/postingLimits";
import type { Space, SpaceChannel } from "@/types/space";

const t = vi.hoisted(() => ({ rights: null as MyRights | null }));
vi.mock("@/features/spaces/usePermissions", () => ({
  usePermissions: () => ({ can: () => false, permissions: [], rights: t.rights }),
}));

import { SpacePickerModal } from "../SpacePickerModal";

const ME = "aa".repeat(32);
const channel = (id: string, over: Partial<SpaceChannel> = {}) =>
  ({ id, spaceId: "s1", type: "chat", label: id, isDefault: false, adminOnly: false, slowModeSeconds: 0, ...over }) as SpaceChannel;

function renderPicker(channels: SpaceChannel[], onSelect: () => Promise<void> = async () => {}, adminPubkeys: string[] = []) {
  const base = createTestStore().getState();
  const onClose = vi.fn();
  const store = createTestStore({
    ...base,
    identity: { ...base.identity, pubkey: ME },
    spaces: {
      ...base.spaces,
      list: [{ id: "s1", name: "Night School", hostRelay: "wss://r", mode: "read-write", memberPubkeys: [], adminPubkeys } as unknown as Space],
      channels: { s1: channels },
    },
  });
  renderWithProviders(<SpacePickerModal open onClose={onClose} onSelect={onSelect} channelTypes={["chat"]} />, { store });
  fireEvent.click(screen.getByText("Night School"));
  return { onClose };
}

beforeEach(() => {
  t.rights = { isAdmin: false, space: ["SEND_MESSAGES"], channels: { quiet: { allow: [], deny: ["SEND_MESSAGES"] } } };
});

describe("SpacePickerModal", () => {
  it("offers only the channels I can post in", () => {
    renderPicker([channel("general"), channel("news", { adminOnly: true }), channel("quiet")]);
    expect(screen.getByText("general")).toBeInTheDocument();
    expect(screen.queryByText("news")).toBeNull();
    expect(screen.queryByText("quiet")).toBeNull();
  });

  it("offers an admin every channel, also while only the relay's list says who is one", () => {
    t.rights = null;
    renderPicker([channel("news", { adminOnly: true })], undefined, [ME]);
    expect(screen.getByText("news")).toBeInTheDocument();
  });

  it("tells a space without such a channel from one where I can't post", () => {
    renderPicker([channel("news", { adminOnly: true })]);
    expect(screen.getByText("You can't post in the matching channels of this space.")).toBeInTheDocument();
  });

  it("stays open with the reason when the share is refused", async () => {
    const { onClose } = renderPicker([channel("general")], async () => {
      throw new Error("Only admins can post in this channel.");
    });
    fireEvent.click(screen.getByText("general"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Only admins can post in this channel.");
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("general")).toBeInTheDocument();
  });

  it("closes once it is shared", async () => {
    const { onClose } = renderPicker([channel("general")]);
    fireEvent.click(screen.getByText("general"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
