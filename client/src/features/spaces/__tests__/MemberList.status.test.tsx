/**
 * Whom the member list asks the relays about, for the status next to a name.
 * The real list, line and store of statuses; the relays only write down what
 * they are asked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { TestStore } from "@/__tests__/helpers/createTestStore";
import type { NostrFilter } from "@/types/nostr";
import type { Space, SpaceMember } from "@/types/space";

const h = vi.hoisted(() => ({ requests: [] as NostrFilter[] }));

vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("@/lib/nostr/relayManager", () => ({
  INDEXER_URL_SET: new Set<string>(),
  isIndexerSafe: () => false,
  relayManager: {
    isSessionDropped: () => false,
    isConnected: () => true,
    closeSubscription: () => {},
    subscribe: (opts: { filters: NostrFilter[]; relayUrls: string[]; onEOSE: (id: string, url: string) => void }) => {
      h.requests.push(...opts.filters);
      queueMicrotask(() => opts.relayUrls.forEach((url) => opts.onEOSE("sub", url)));
      return "sub";
    },
  },
}));
vi.mock("@/lib/nostr/publish", () => ({}));
vi.mock("@/lib/nostr/groupSubscriptions", () => ({}));
vi.mock("../useSpace", async () => {
  const { store } = await import("@/store");
  return {
    useSpace: () => {
      const { list, activeSpaceId } = store.getState().spaces;
      return {
        activeSpaceId,
        activeSpace: list.find((s) => s.id === activeSpaceId),
        getActiveChannelType: () => "chat",
        getActiveChannelIdPart: () => undefined,
      };
    },
  };
});
vi.mock("../useRoles", () => ({ useRoles: () => ({ roles: [] }) }));
vi.mock("../usePermissions", () => ({ usePermissions: () => ({ can: () => false }) }));
vi.mock("../lazyModals", () => ({ InviteGenerateModal: () => null }));
vi.mock("../moderation/MemberContextMenu", () => ({ MemberContextMenu: () => null }));
vi.mock("@/features/search/useUserSearch", () => ({ useUserSearch: () => ({ results: [] }) }));
vi.mock("@/features/profile/UserPopoverContext", () => ({ useUserPopover: () => ({ openUserPopover: () => {} }) }));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));

import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { setMembers } from "@/store/slices/spaceConfigSlice";
import { setActiveSpace, setSpaces } from "@/store/slices/spacesSlice";
import { forgetStatuses } from "@/features/status/statusStore";
import { MemberList } from "../MemberList";

const PLAIN = "plain";
const ENCRYPTED = `e2e1-${"0".repeat(32)}`;
const ME = "a".repeat(64);
const ANA = "b".repeat(64);
const BEN = "c".repeat(64);
const CEM = "d".repeat(64);

function space(id: string, people: string[]) {
  store.dispatch(setMembers({ spaceId: id, members: people.map((pubkey) => ({ pubkey, roles: [] }) as unknown as SpaceMember) }));
  return {
    id, name: id, hostRelay: "wss://host.test", mode: "read-write", creatorPubkey: ME,
    adminPubkeys: [], memberPubkeys: people, feedPubkeys: [], channels: [],
  } as unknown as Space;
}
const open = (id: string) => act(async () => void store.dispatch(setActiveSpace(id)));
/** Let time pass, and what is loaded late arrive. */
async function wait(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
  await act(() => vi.dynamicImportSettled());
}
const askedAbout = () => h.requests.filter((f) => f.kinds?.includes(30315)).map((f) => [...(f.authors ?? [])].sort());

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
  store.dispatch(setSpaces([space(PLAIN, [ANA, BEN]), space(ENCRYPTED, [ANA, CEM])]));
  forgetStatuses();
  h.requests = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("statuses in the member list", () => {
  it("are asked for in a plain space, for everybody at once and again after a while", async () => {
    await open(PLAIN);
    renderWithProviders(<MemberList />, { store: store as unknown as TestStore });
    await wait(11_000);
    await wait(100);
    expect(askedAbout()).toEqual([[ANA, BEN]]);
    await wait(6 * 60_000);
    expect(askedAbout()).toEqual([[ANA, BEN], [ANA, BEN]]);
  });

  it("are not asked for in an encrypted space: other relays would learn who belongs together", async () => {
    await open(ENCRYPTED);
    renderWithProviders(<MemberList />, { store: store as unknown as TestStore });
    await wait(11_000);
    await wait(6 * 60_000);
    // Its members are on screen.
    for (const pubkey of [ANA, CEM]) expect(screen.getByText(`${pubkey.slice(0, 8)}...`)).toBeInTheDocument();
    expect(h.requests).toEqual([]);
  });

  it("are no longer asked for after going from a plain space to an encrypted one", async () => {
    await open(PLAIN);
    renderWithProviders(<MemberList />, { store: store as unknown as TestStore });
    await wait(11_000);
    await wait(100);
    expect(askedAbout()).toHaveLength(1);
    await open(ENCRYPTED);
    await wait(6 * 60_000);
    // Ana is a member of both.
    expect(screen.getByText(`${ANA.slice(0, 8)}...`)).toBeInTheDocument();
    expect(askedAbout()).toHaveLength(1);
  });
});
