import { describe, it, expect, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";
import { renderHook, act } from "@testing-library/react";
import { Provider } from "react-redux";
import { createElement, type ReactNode } from "react";
import { createTestStore, type TestStore } from "@/__tests__/helpers/createTestStore";
import { setActivePubkey } from "@/lib/db/userStateStore";
import { getDB } from "@/lib/db/database";
import { loadMembers } from "@/lib/db/spaceMembersStore";
import type { Space, SpaceMember } from "@/types/space";

vi.mock("@/lib/api/moderation", () => ({
  fetchBans: vi.fn().mockResolvedValue([]),
  fetchMutes: vi.fn().mockResolvedValue([]),
  banMember: vi.fn(),
  unbanMember: vi.fn(),
  muteMember: vi.fn(),
  unmuteMember: vi.fn(),
  kickMember: vi.fn(),
}));

vi.mock("@/lib/api/roles", () => ({
  fetchAllMemberRoles: vi.fn().mockResolvedValue([]),
}));

const mockPublishToHost = vi.fn();
vi.mock("../../publishToHost", () => ({
  publishToHost: (...a: unknown[]) => mockPublishToHost(...a),
}));
const mockReconcileKeys = vi.fn();
vi.mock("../../e2ee/keyReconcile", () => ({
  reconcileSpaceKeys: (...a: unknown[]) => mockReconcileKeys(...a),
}));

vi.mock("@/lib/nostr/groupSubscriptions", () => ({ switchSpaceChannel: vi.fn() }));

import * as moderationApi from "@/lib/api/moderation";
import { switchSpaceChannel } from "@/lib/nostr/groupSubscriptions";
import { useModeration } from "../useModeration";
import { login } from "@/store/slices/identitySlice";
import { _resetInFlight } from "@/store/thunks/spaceMembers";

const mockKick = moderationApi.kickMember as ReturnType<typeof vi.fn>;
const mockBan = moderationApi.banMember as ReturnType<typeof vi.fn>;

function makeMember(overrides: Partial<SpaceMember> = {}): SpaceMember {
  return { pubkey: "pk-1", roles: [], joinedAt: 1_000_000, ...overrides };
}

function makeSpace(overrides: Partial<Space> = {}): Space {
  return {
    id: "space-1",
    name: "Test Space",
    hostRelay: "wss://relay.test.com",
    mode: "read-write",
    isPrivate: false,
    adminPubkeys: [],
    memberPubkeys: [],
    feedPubkeys: [],
    creatorPubkey: "a".repeat(64),
    createdAt: 1_000_000,
    ...overrides,
  };
}

function wrapper(store: TestStore) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ProviderAny = Provider as any;
  return ({ children }: { children: ReactNode }) =>
    createElement(ProviderAny, { store }, children);
}

beforeEach(async () => {
  const db = await getDB();
  await db.clear("user_state");
  setActivePubkey(null);
  _resetInFlight();
  vi.clearAllMocks();
  mockKick.mockResolvedValue(undefined);
  mockBan.mockResolvedValue({
    id: "ban-1",
    spaceId: "space-1",
    pubkey: "pk-victim",
    bannedBy: "pk-admin",
    createdAt: new Date().toISOString(),
  });
});

describe("useModeration kick/ban dual-write", () => {
  it("kickMember removes from BOTH spaces.memberPubkeys AND spaceConfig.members AND IDB", async () => {
    const store = createTestStore({
      spaces: {
        list: [makeSpace({ memberPubkeys: ["pk-admin", "pk-victim"] })],
        activeSpaceId: null,
        activeChannelId: null,
        subscriptions: {},
        channels: {},
        channelsLoading: {},
        categories: {},
        layoutRevision: {},
        layoutSupported: {},
        pendingInvites: [],
      },
      spaceConfig: {
        roles: {},
        members: {
          "space-1": [
            makeMember({ pubkey: "pk-admin" }),
            makeMember({ pubkey: "pk-victim" }),
          ],
        },
        overrides: {},
        myPermissions: {},
        myAdmin: {},
        myChannelOverrides: {},
        bans: {},
        mutes: {},
        onboardingPending: {},
        loading: {},
      },
    });

    const { result } = renderHook(() => useModeration("space-1", false), {
      wrapper: wrapper(store),
    });

    await act(async () => {
      await result.current.kickMember("pk-victim");
    });

    const state = store.getState();
    expect(state.spaces.list[0].memberPubkeys).toEqual(["pk-admin"]);
    expect(state.spaceConfig.members["space-1"].map((m) => m.pubkey)).toEqual(["pk-admin"]);
  });

  it("banMember also dual-writes (kicked + banned in same flow)", async () => {
    const store = createTestStore({
      spaces: {
        list: [makeSpace({ memberPubkeys: ["pk-admin", "pk-victim"] })],
        activeSpaceId: null,
        activeChannelId: null,
        subscriptions: {},
        channels: {},
        channelsLoading: {},
        categories: {},
        layoutRevision: {},
        layoutSupported: {},
        pendingInvites: [],
      },
      spaceConfig: {
        roles: {},
        members: {
          "space-1": [
            makeMember({ pubkey: "pk-admin" }),
            makeMember({ pubkey: "pk-victim" }),
          ],
        },
        overrides: {},
        myPermissions: {},
        myAdmin: {},
        myChannelOverrides: {},
        bans: {},
        mutes: {},
        onboardingPending: {},
        loading: {},
      },
    });

    const { result } = renderHook(() => useModeration("space-1", false), {
      wrapper: wrapper(store),
    });

    await act(async () => {
      await result.current.banMember("pk-victim", "spam");
    });

    const state = store.getState();
    expect(state.spaces.list[0].memberPubkeys).toEqual(["pk-admin"]);
    expect(state.spaceConfig.members["space-1"].map((m) => m.pubkey)).toEqual(["pk-admin"]);
    expect(state.spaceConfig.bans["space-1"]).toHaveLength(1);
  });

  // The list is filtered here before the server's copy comes back unchanged, so
  // nothing later would notice that the open feed still asks for the old one.
  it("banMember has the open feed ask again, without them", async () => {
    const notes = { id: "c-notes", spaceId: "space-1", type: "notes", label: "wall", position: 0 };
    const store = createTestStore({
      spaces: {
        list: [makeSpace({ memberPubkeys: ["pk-admin", "pk-victim"] })],
        activeSpaceId: "space-1",
        activeChannelId: "space-1:c-notes",
        subscriptions: {},
        channels: { "space-1": [notes] as never },
        channelsLoading: {},
        categories: {},
        layoutRevision: {},
        layoutSupported: {},
        pendingInvites: [],
      },
    });
    const { result } = renderHook(() => useModeration("space-1", false), { wrapper: wrapper(store) });
    await act(async () => {
      await result.current.banMember("pk-victim", "spam");
    });
    expect(vi.mocked(switchSpaceChannel).mock.calls.map(([space, ...rest]) => [space.memberPubkeys, ...rest])).toEqual([
      [["pk-admin"], "notes", "c-notes"],
    ]);
  });

  it("kickMember persists the filtered roster to IndexedDB (write-through)", async () => {
    const store = createTestStore({
      spaces: {
        list: [makeSpace({ memberPubkeys: ["pk-admin", "pk-victim"] })],
        activeSpaceId: null,
        activeChannelId: null,
        subscriptions: {},
        channels: {},
        channelsLoading: {},
        categories: {},
        layoutRevision: {},
        layoutSupported: {},
        pendingInvites: [],
      },
      spaceConfig: {
        roles: {},
        members: {
          "space-1": [
            makeMember({ pubkey: "pk-admin" }),
            makeMember({ pubkey: "pk-victim" }),
          ],
        },
        overrides: {},
        myPermissions: {},
        myAdmin: {},
        myChannelOverrides: {},
        bans: {},
        mutes: {},
        onboardingPending: {},
        loading: {},
      },
    });

    const { result } = renderHook(() => useModeration("space-1", false), {
      wrapper: wrapper(store),
    });

    await act(async () => {
      await result.current.kickMember("pk-victim");
    });

    // Wait a tick for the best-effort IDB write to flush
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const persisted = await loadMembers("space-1");
    expect(persisted?.map((m) => m.pubkey)).toEqual(["pk-admin"]);
  });

  describe("in a nip29-native space (#40)", () => {
    const ENCRYPTED = `e2e1-${"0".repeat(32)}`;

    function nativeSpace(id: string) {
      const store = createTestStore({
        spaces: {
          list: [makeSpace({
            id,
            memberPubkeys: ["pk-admin", "pk-victim"],
            spaceType: "nip29-native",
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            groupRef: { host: "wss://relay.test.com", groupId: id } as any,
          })],
          activeSpaceId: null, activeChannelId: null, subscriptions: {},
          channels: {}, categories: {}, layoutRevision: {}, layoutSupported: {}, channelsLoading: {}, pendingInvites: [],
        },
        spaceConfig: {
          roles: {}, members: { [id]: [makeMember({ pubkey: "pk-admin" }), makeMember({ pubkey: "pk-victim" })] },
          overrides: {}, myPermissions: {}, myAdmin: {}, myChannelOverrides: {}, bans: {}, mutes: {}, onboardingPending: {}, loading: {},
        },
      });
      store.dispatch(login({ pubkey: "pk-admin", signerType: "nip07" }));
      const { result } = renderHook(() => useModeration(id, false), { wrapper: wrapper(store) });
      return { store, kick: () => act(() => result.current.kickMember("pk-victim")) };
    }

    it("kicks with a kind:9001 the space's relay accepts, not a backend call", async () => {
      mockPublishToHost.mockResolvedValue({});
      const { store, kick } = nativeSpace(ENCRYPTED);
      await kick();

      expect(mockKick).not.toHaveBeenCalled();
      expect(mockPublishToHost).toHaveBeenCalledTimes(1);
      const [unsigned, space] = mockPublishToHost.mock.calls[0];
      expect(unsigned.kind).toBe(9001);
      expect(unsigned.tags).toEqual([["h", ENCRYPTED], ["p", "pk-victim"]]);
      expect(space.id).toBe(ENCRYPTED);
      expect(store.getState().spaces.list[0].memberPubkeys).toEqual(["pk-admin"]);
      await vi.waitFor(() => expect(mockReconcileKeys).toHaveBeenCalledWith(ENCRYPTED, { exclude: ["pk-victim"] }));
    });

    it("changes nothing when that relay refuses: members and keys stay as they are", async () => {
      mockPublishToHost.mockRejectedValue(new Error("The space's relay refused: no"));
      const { store, kick } = nativeSpace(ENCRYPTED);
      await expect(kick()).rejects.toThrow("The space's relay refused: no");

      expect(store.getState().spaces.list[0].memberPubkeys).toEqual(["pk-admin", "pk-victim"]);
      expect(store.getState().spaceConfig.members[ENCRYPTED]).toHaveLength(2);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockReconcileKeys).not.toHaveBeenCalled();
    });
  });
});
