import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Event } from "nostr-tools";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { addAlbum, setActiveDetailId, setSavedVersion } from "@/store/slices/musicSlice";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { acknowledgeUpdate, forgetVersions, saveVersions } from "@/features/music/savedVersionSync";
import { ProjectProposals } from "@/features/music/views/ProjectProposals";
import type { MusicAlbum } from "@/types/music";
import { api, setApiBaseUrl } from "../client";
import { reportPlay } from "../music";

// The gateway can only require the NIP-98 payload tag once every request with a
// body carries the hash of exactly the bytes it sends.

vi.mock("@/lib/nostr/loginFlow", async () => {
  const { finalizeEvent, generateSecretKey, getPublicKey } = await import("nostr-tools");
  const sk = generateSecretKey();
  return {
    getSigner: () => ({
      getPublicKey: () => Promise.resolve(getPublicKey(sk)),
      signEvent: (event: import("nostr-tools").EventTemplate) => Promise.resolve(finalizeEvent(event, sk)),
    }),
  };
});

// ProposalCard looks the proposer up on relays.
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));

const BASE = "http://test-api.local";
const ME = "a".repeat(64);
const ADDR = `33123:${ME}:ep`;
const E1 = "1".repeat(64);

let sent: { url: string; init: RequestInit }[] = [];

beforeEach(() => {
  sent = [];
  setApiBaseUrl(BASE);
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    sent.push({ url: String(url), init });
    const rows = String(url).endsWith(`/music/proposals/${ME}/ep`) ? [PROPOSAL] : [];
    return Promise.resolve(new Response(JSON.stringify({ data: rows }), { status: 200 }));
  });
});

afterEach(() => vi.unstubAllGlobals());

const PROPOSAL = {
  proposalId: "p1",
  id: "p1",
  eventId: E1,
  proposerPubkey: "b".repeat(64),
  ownerPubkey: ME,
  targetAlbum: ADDR,
  title: "Swap the intro",
  description: "",
  changes: [{ type: "update_metadata", field: "title", value: "New" }],
  status: "open",
  createdAt: 1_700_000_000,
};

async function expectBoundBody(url: string, body: unknown) {
  await waitFor(() => expect(sent.some((s) => s.url === `${BASE}${url}` && s.init.body !== undefined)).toBe(true));
  const { init } = sent.find((s) => s.url === `${BASE}${url}` && s.init.body !== undefined)!;
  expect(JSON.parse(init.body as string)).toEqual(body);
  const header = (init.headers as Record<string, string>).Authorization;
  const event = JSON.parse(atob(header.slice("Nostr ".length))) as Event;
  expect(event.tags.filter((t) => t[0] === "payload")).toEqual([
    ["payload", bytesToHex(sha256(new TextEncoder().encode(init.body as string)))],
  ]);
}

describe("NIP-98 payload tag from the callers", () => {
  it("api() with a JSON body", async () => {
    const body = { name: "Café ☕", nested: { a: [1, 2] } };
    await api("/spaces", { method: "POST", body });
    await expectBoundBody("/spaces", body);
  });

  it("api() without a body signs none", async () => {
    await api("/spaces/1", { method: "DELETE" });
    const header = (sent[0].init.headers as Record<string, string>).Authorization;
    const event = JSON.parse(atob(header.slice("Nostr ".length))) as Event;
    expect(event.tags.some((t) => t[0] === "payload")).toBe(false);
    expect(sent[0].init.body).toBeUndefined();
  });

  it("reportPlay", async () => {
    await reportPlay(ADDR);
    await expectBoundBody("/music/play", { trackId: ADDR });
  });

  it("the saved-version calls", async () => {
    await saveVersions([{ addressableId: ADDR, eventId: E1, createdAt: 1 }]);
    await expectBoundBody("/music/save-versions", { items: [{ addressableId: ADDR, eventId: E1, createdAt: 1 }] });

    store.dispatch(setSavedVersion({ addressableId: ADDR, savedEventId: E1, savedCreatedAt: 1, hasUpdate: false }));
    await acknowledgeUpdate(ADDR);
    await expectBoundBody("/music/acknowledge-update", { addressableId: ADDR, eventId: E1, createdAt: 1 });

    forgetVersions([ADDR]);
    await expectBoundBody("/music/save-version", { addressableIds: [ADDR] });
  });

  it("resolving a project proposal", async () => {
    const testStore = createTestStore();
    testStore.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    testStore.dispatch(addAlbum({ addressableId: ADDR, pubkey: ME, title: "EP", featuredArtists: [], trackRefs: [] } as unknown as MusicAlbum));
    testStore.dispatch(setActiveDetailId({ view: "album-detail", id: ADDR }));
    renderWithProviders(<ProjectProposals />, { store: testStore });
    await userEvent.click(await screen.findByRole("button", { name: "Accept" }));
    await expectBoundBody("/music/proposals/p1/resolve", { status: "accepted" });
  });
});
