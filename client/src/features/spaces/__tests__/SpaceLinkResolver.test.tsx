/**
 * A space link (`/space/<id>[/channel/<cid>]`, from thewired.app or soot.win)
 * opens inside the app: a member lands in the space, on the linked channel; a
 * non-member gets the Discover preview with its Join button; a space the
 * backend won't describe says so.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { SpaceLinkResolver } from "../SpaceLinkResolver";
import type { Space, SpaceChannel } from "@/types/space";

const calls = vi.hoisted(() => ({ selected: [] as string[], lastChannel: {} as Record<string, string> }));
const api = vi.hoisted(() => ({ getSpace: vi.fn() }));

vi.mock("../useSpace", () => ({
  useSpace: () => ({ selectSpace: (id: string) => calls.selected.push(id) }),
}));
vi.mock("@/lib/db/lastChannelCache", () => ({
  setLastChannel: (spaceId: string, channelId: string) => {
    calls.lastChannel[spaceId] = channelId;
  },
}));
vi.mock("@/lib/api/spaces", () => ({ getSpace: api.getSpace }));

const MINE: Space = {
  id: "mine",
  hostRelay: "wss://relay.thewired.app",
  name: "Mine",
  isPrivate: false,
  adminPubkeys: [],
  memberPubkeys: [],
  feedPubkeys: [],
  mode: "read-write",
  creatorPubkey: "a".repeat(64),
  createdAt: 1,
};
const CHANNEL = { id: "ch1", spaceId: "mine", type: "chat", label: "general", position: 0 } as unknown as SpaceChannel;

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

function renderAt(path: string, channels: Record<string, SpaceChannel[]> = { mine: [CHANNEL] }) {
  const store = createTestStore({
    spaces: {
      ...createTestStore().getState().spaces,
      list: [MINE],
      channels,
    },
  });
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="space/:spaceId" element={<SpaceLinkResolver />} />
          <Route path="space/:spaceId/channel/:channelId" element={<SpaceLinkResolver />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </Provider>,
  );
  return store;
}

beforeEach(() => {
  calls.selected = [];
  calls.lastChannel = {};
  api.getSpace.mockReset();
});

describe("SpaceLinkResolver", () => {
  it("opens a space the reader is in, on the linked channel", async () => {
    const store = renderAt("/space/mine/channel/ch1");
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
    expect(calls.lastChannel).toEqual({ mine: "ch1" });
    expect(calls.selected).toEqual(["mine"]);
    expect(store.getState().ui.sidebarMode).toBe("spaces");
    expect(api.getSpace).not.toHaveBeenCalled();
  });

  it("ignores a channel the space doesn't have", async () => {
    renderAt("/space/mine/channel/nope");
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
    expect(calls.lastChannel).toEqual({});
    expect(calls.selected).toEqual(["mine"]);
  });

  it("keeps the linked channel for when the space's channels load", async () => {
    renderAt("/space/mine/channel/ch9", {});
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
    expect(calls.lastChannel).toEqual({ mine: "ch9" });
    expect(calls.selected).toEqual(["mine"]);
  });

  it("previews a space the reader is not in", async () => {
    api.getSpace.mockResolvedValue({
      data: { id: "other", name: "Other", hostRelay: "wss://relay.thewired.app", memberCount: 3, listed: true },
    });
    const store = renderAt("/space/other");
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/discover"));
    expect(api.getSpace).toHaveBeenCalledWith("other");
    expect(store.getState().ui.discoverPreviewSpace).toMatchObject({ id: "other", name: "Other", memberCount: 3 });
    expect(calls.selected).toEqual([]);
  });

  it("says so when the space can't be found", async () => {
    api.getSpace.mockRejectedValue(new Error("404"));
    renderAt("/space/gone");
    expect(await screen.findByText(/private or no longer exists/)).toBeTruthy();
  });
});
