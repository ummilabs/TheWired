/**
 * A space link (`/space/<id>[/channel/<cid>]`, from thewired.app or soot.win)
 * opens inside the app: a member lands in the space, on the linked channel; a
 * non-member gets the Discover preview with its Join button; a space the
 * backend won't describe says so.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { SpaceLinkResolver } from "../SpaceLinkResolver";
import type { Space, SpaceChannel } from "@/types/space";

const calls = vi.hoisted(() => ({ selected: [] as string[], lastChannel: {} as Record<string, string> }));
const api = vi.hoisted(() => ({ getSpace: vi.fn(), fetchLayout: vi.fn() }));

vi.mock("../useSpace", () => ({
  useSpace: () => ({ selectSpace: (id: string) => calls.selected.push(id) }),
}));
vi.mock("@/lib/db/lastChannelCache", () => ({
  setLastChannel: (spaceId: string, channelId: string) => {
    calls.lastChannel[spaceId] = channelId;
  },
}));
vi.mock("@/lib/api/spaces", () => ({ getSpace: api.getSpace }));
vi.mock("@/lib/api/channels", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/channels")>()),
  fetchLayout: api.fetchLayout,
}));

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
const channel = (id: string) => ({ id, spaceId: "mine", type: "chat", label: id, position: 0 }) as unknown as SpaceChannel;
const CHANNEL = channel("ch1");
const layout = (...ids: string[]) => ({ channels: ids.map(channel), categories: [], revision: 2 });

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

function open(path: string, channels: Record<string, SpaceChannel[]> = { mine: [CHANNEL] }, space: Space = MINE) {
  const store = createTestStore({
    spaces: {
      ...createTestStore().getState().spaces,
      list: [space],
      channels,
    },
  });
  const { unmount } = render(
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
  return { store, unmount };
}

beforeEach(() => {
  calls.selected = [];
  calls.lastChannel = {};
  api.getSpace.mockReset();
  api.fetchLayout.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SpaceLinkResolver", () => {
  it("opens a space the reader is in, on the linked channel", async () => {
    const { store } = open("/space/mine/channel/ch1");
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
    expect(calls.lastChannel).toEqual({ mine: "ch1" });
    expect(calls.selected).toEqual(["mine"]);
    expect(store.getState().ui.sidebarMode).toBe("spaces");
    expect(api.getSpace).not.toHaveBeenCalled();
    expect(api.fetchLayout).not.toHaveBeenCalled();
  });

  it("finds a channel newer than the list loaded here, or one with no list loaded yet", async () => {
    const lists: Record<string, SpaceChannel[]>[] = [{ mine: [CHANNEL] }, {}];
    for (const cached of lists) {
      calls.selected = [];
      calls.lastChannel = {};
      api.fetchLayout.mockReset().mockResolvedValue(layout("ch1", "ch9"));
      const { store, unmount } = open("/space/mine/channel/ch9", cached);
      await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
      expect(calls.lastChannel).toEqual({ mine: "ch9" });
      expect(calls.selected).toEqual(["mine"]);
      expect(store.getState().spaces.channels.mine.map((c) => c.id)).toEqual(["ch1", "ch9"]);
      expect(api.fetchLayout).toHaveBeenCalledOnce();
      unmount();
    }
  });

  it("opens the space where the reader last was when it has no such channel, or can't say", async () => {
    for (const answer of [() => Promise.resolve(layout("ch1")), () => Promise.reject(new Error("offline"))]) {
      calls.selected = [];
      api.fetchLayout.mockReset().mockImplementation(answer);
      const { unmount } = open("/space/mine/channel/nope");
      await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
      expect(calls.lastChannel).toEqual({});
      expect(calls.selected).toEqual(["mine"]);
      expect(api.fetchLayout).toHaveBeenCalledOnce();
      unmount();
    }
  });

  it("doesn't wait long for the list", async () => {
    vi.useFakeTimers();
    api.fetchLayout.mockReturnValue(new Promise(() => {}));
    open("/space/mine/channel/ch9");
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(calls.selected).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(screen.getByTestId("where").textContent).toBe("/");
    expect(calls.lastChannel).toEqual({});
    expect(calls.selected).toEqual(["mine"]);
  });

  it("doesn't ask the backend for a relay-only space's channels", async () => {
    open("/space/mine/channel/ch9", {}, { ...MINE, spaceType: "nip29-native" });
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
    expect(api.fetchLayout).not.toHaveBeenCalled();
    expect(calls.lastChannel).toEqual({});
    expect(calls.selected).toEqual(["mine"]);
  });

  it("previews a space the reader is not in", async () => {
    api.getSpace.mockResolvedValue({
      data: { id: "other", name: "Other", hostRelay: "wss://relay.thewired.app", memberCount: 3, listed: true },
    });
    const { store } = open("/space/other");
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/discover"));
    expect(api.getSpace).toHaveBeenCalledWith("other");
    expect(store.getState().ui.discoverPreviewSpace).toMatchObject({ id: "other", name: "Other", memberCount: 3 });
    expect(calls.selected).toEqual([]);
  });

  it("says so when the space can't be found", async () => {
    api.getSpace.mockRejectedValue(new Error("404"));
    open("/space/gone");
    expect(await screen.findByText(/private or no longer exists/)).toBeTruthy();
  });
});
