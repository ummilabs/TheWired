/** Opening a space reads its member list again. It may turn out to be closed to us. */
import type { ReactNode } from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { Provider } from "react-redux";
import "fake-indexeddb/auto";

vi.mock("@/lib/api/roles", () => ({ fetchAllMemberRoles: vi.fn() }));
vi.mock("@/lib/api/moderation", () => ({ fetchMyStanding: vi.fn() }));
vi.mock("@/lib/api/spaces", async (orig) => ({ ...(await orig<typeof import("@/lib/api/spaces")>()), getSpace: vi.fn() }));

import { store, resetAll } from "@/store";
import { addSpace } from "@/store/slices/spacesSlice";
import { ApiRequestError } from "@/lib/api/client";
import { fetchAllMemberRoles } from "@/lib/api/roles";
import { fetchMyStanding } from "@/lib/api/moderation";
import { getSpace } from "@/lib/api/spaces";
import { useSpace } from "../useSpace";

const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
const said = () => store.getState().notifications.notifications.map((n) => n.body);

async function open(answer: Error) {
  vi.mocked(fetchAllMemberRoles).mockRejectedValue(answer);
  const { result } = renderHook(() => useSpace(), { wrapper });
  await act(async () => {
    await result.current.syncMembers("sp");
  });
}

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(
    addSpace({
      id: "sp",
      name: "Night School",
      hostRelay: "wss://relay.test",
      mode: "read-write",
      isPrivate: true,
      adminPubkeys: [],
      memberPubkeys: ["a".repeat(64)],
      feedPubkeys: [],
      creatorPubkey: "b".repeat(64),
      createdAt: 1,
    }),
  );
  vi.mocked(fetchMyStanding).mockReset().mockResolvedValue({ member: false, ban: null });
  vi.mocked(getSpace).mockReset().mockResolvedValue({ data: {} } as Awaited<ReturnType<typeof getSpace>>);
});

describe("opening a space", () => {
  it("that is private and shut me out takes it away and says a ban did it", async () => {
    vi.mocked(fetchMyStanding).mockResolvedValue({ member: false, ban: {} });
    await open(new ApiRequestError(404, undefined as never, "Not Found"));
    expect(store.getState().spaces.list).toEqual([]);
    expect(said()).toEqual(["You are banned from Night School."]);
  });

  it("that hides its members from me takes it away, and is called deleted only when it is", async () => {
    await open(new ApiRequestError(404, undefined as never, "Not Found"));
    expect(store.getState().spaces.list).toEqual([]);
    expect(said()).toEqual(["You are no longer a member of Night School."]);
  });

  it("that was deleted takes it away and says so", async () => {
    vi.mocked(getSpace).mockRejectedValue(new ApiRequestError(404, "NOT_FOUND", "Space not found"));
    await open(new ApiRequestError(404, undefined as never, "Not Found"));
    expect(store.getState().spaces.list).toEqual([]);
    expect(said()).toEqual(["Night School no longer exists."]);
  });

  it("while the server is down keeps it", async () => {
    await open(new ApiRequestError(503, undefined as never, "Unavailable"));
    expect(store.getState().spaces.list).toHaveLength(1);
    expect(fetchMyStanding).not.toHaveBeenCalled();
  });
});
