import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import * as audioCache from "@/lib/db/audioCache";
import { upsertDraft } from "@/lib/db/articleDraftStore";
import { getDB, type TheWiredDB } from "@/lib/db/database";
import { login } from "@/store/slices/identitySlice";

const platform = vi.hoisted(() => ({ isTauri: false }));
vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  get isTauri() { return platform.isTauri; },
}));

import { OnThisComputer } from "../OnThisComputer";

const ME = "a".repeat(64);
const OTHER = "b".repeat(64);
const STORES = [
  "events", "profiles", "outbox", "user_state", "articleDrafts", "aiConversations", "aiMessages", "aiPendingWrites",
] as const;

async function put<S extends (typeof STORES)[number]>(store: S, value: object) {
  await (await getDB()).put(store, value as TheWiredDB[S]["value"]);
}
const event = (id: string, size: number) => ({
  id, pubkey: OTHER, kind: 1, created_at: 1, tags: [], content: "x".repeat(size), sig: "", _cachedAt: 1,
});

function show() {
  const store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  return renderWithProviders(<OnThisComputer />, { store });
}
/** The size next to a label, once everything is counted. */
const size = async (label: string) => {
  await waitFor(() => expect(screen.queryByText("Counting…")).toBeNull());
  return screen.queryByText(label)?.parentElement?.querySelector("dd")?.textContent;
};
const CACHE = "Cache: posts, profiles and music details";
const question = () => screen.queryByRole("alertdialog", { name: "Clear the cache?" });
const clearCache = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Clear cache" }));
  await act(async () => { fireEvent.click(within(question()!).getByRole("button", { name: "Clear cache" })); });
};

const storage = { estimate: undefined as undefined | (() => Promise<{ usage: number }>), persisted: vi.fn(), persist: vi.fn() };

beforeEach(async () => {
  for (const store of STORES) await (await getDB()).clear(store);
  platform.isTauri = false;
  storage.estimate = undefined;
  storage.persisted.mockReset().mockResolvedValue(true);
  storage.persist.mockReset();
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { storage }));
  vi.spyOn(audioCache, "getAllCachedIds").mockResolvedValue([]);
  vi.spyOn(audioCache, "getCacheSize").mockResolvedValue(0);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("what the app keeps on this computer", () => {
  it("is counted by kind", async () => {
    vi.mocked(audioCache.getCacheSize).mockResolvedValue(5 * 1024 * 1024);
    await put("events", event("e1", 3 * 1024 * 1024));
    await put("profiles", { pubkey: OTHER, about: "x".repeat(1024 * 1024), _cachedAt: 1 });
    await put("user_state", { key: `${ME}:dm_state`, data: "x".repeat(2 * 1024 * 1024), _cachedAt: 1 });
    await put("user_state", { key: `${ME}:draft:chat:space`, data: { text: "x".repeat(20 * 1024) }, _cachedAt: 1 });
    await put("outbox", { id: "o", event: event("o", 30 * 1024), queuedAt: 1 });
    await put("aiConversations", { id: "c", title: "x".repeat(10 * 1024), _account: ME, _cachedAt: 1 });
    await put("aiMessages", { id: "m", conversationId: "c", text: "x".repeat(20 * 1024), _cachedAt: 1 });
    await put("aiPendingWrites", { id: "w", conversationId: "c", args: "x".repeat(40 * 1024), _cachedAt: 1 });
    show();
    expect(await size(CACHE)).toBe("4.0 MB");
    expect(await size("Private messages, spaces, library and settings")).toBe("2.0 MB");
    expect(await size("Downloaded music")).toBe("5.0 MB");
    expect(await size("Drafts and unsent messages")).toBe("50.3 KB");
    expect(await size("AI conversations")).toBe("70.2 KB");
    expect(screen.getByText("About 11.1 MB")).toBeInTheDocument();
  });

  it("takes what the browser says it takes, where the browser says", async () => {
    storage.estimate = async () => ({ usage: 80 * 1024 * 1024 });
    await put("events", event("e1", 1024));
    show();
    expect(await size(CACHE)).toBe("1.2 KB");
    expect(screen.getByText("About 80.0 MB")).toBeInTheDocument();
    // Nothing there, nothing to say.
    expect(screen.getAllByRole("term").map((dt) => dt.textContent)).toEqual([CACHE]);
  });

  it("is not counted forever when the database cannot be read", async () => {
    vi.mocked(audioCache.getCacheSize).mockRejectedValue(new Error("no database"));
    show();
    expect(await screen.findByText("Could not be read")).toBeInTheDocument();
  });

  it("includes the articles being written, which can be opened from here", async () => {
    const fields = { summary: "", content: "x".repeat(20 * 1024), image: "", tags: [], visibility: "public" } as never as Parameters<typeof upsertDraft>[2];
    await upsertDraft(ME, "mine", { ...fields, title: "My essay" });
    await upsertDraft(OTHER, "theirs", { ...fields, title: "Somebody else's" });
    show();
    expect(await screen.findByText("My essay")).toBeInTheDocument();
    expect(screen.queryByText("Somebody else's")).toBeNull();
    // The figures are about the whole computer.
    expect(await size("Drafts and unsent messages")).toMatch(/^40\.\d KB$/);
  });
});

describe("clearing the cache", () => {
  const left = async (store: (typeof STORES)[number]) => (await getDB()).count(store);

  beforeEach(async () => {
    await put("events", event("e1", 2048));
    await put("profiles", { pubkey: OTHER, _cachedAt: 1 });
    await put("user_state", { key: `${ME}:draft:chat:space`, data: { text: "unsent" }, _cachedAt: 1 });
    await put("aiConversations", { id: "c", title: "", _account: ME, _cachedAt: 1 });
  });

  it("asks first, and says what goes and what stays", async () => {
    show();
    await size(CACHE);
    fireEvent.click(screen.getByRole("button", { name: "Clear cache" }));
    const dialog = question()!;
    expect(dialog).toHaveTextContent("removes the posts, space messages, profiles and music details");
    expect(dialog).toHaveTextContent("Something your relays no longer have will not come back.");
    expect(within(dialog).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Private messages, spaces and settings",
      "Drafts, unsent messages and posts waiting to be sent",
      "Downloaded music and the music in your library",
      "Your own releases and articles",
      "AI conversations",
      "Account keys",
    ]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(question()).toBeNull();
    expect([await left("events"), await left("profiles")]).toEqual([1, 1]);
  });

  it("does what it said, and counts again", async () => {
    show();
    expect(await size(CACHE)).toBe("2.2 KB");
    let counted!: (total: { usage: number }) => void;
    storage.estimate = () => new Promise((resolve) => { counted = resolve; });
    await clearCache();
    expect(await screen.findByText("Cache cleared.")).toBeInTheDocument();
    expect(question()).toBeNull();
    // The total from before is not left standing meanwhile.
    expect(screen.getByText("Counting…")).toBeInTheDocument();
    await waitFor(() => expect(counted).toBeDefined());
    counted({ usage: 1024 });
    expect(await size(CACHE)).toBe("0 B");
    expect(screen.getByText("About 1.0 KB")).toBeInTheDocument();
    expect([await left("events"), await left("profiles")]).toEqual([0, 0]);
    expect([await left("user_state"), await left("aiConversations")]).toEqual([1, 1]);
  });

  it("says so when it could not be done", async () => {
    vi.mocked(audioCache.getAllCachedIds).mockRejectedValue(new Error("no database"));
    show();
    await size(CACHE);
    await clearCache();
    expect(await screen.findByRole("alert")).toHaveTextContent("The cache could not be cleared. Try again.");
    expect(within(question()!).getByRole("button", { name: "Clear cache" })).toBeEnabled();
    expect(screen.queryByText("Cache cleared.")).toBeNull();
    expect(await left("events")).toBe(1);
  });
});

// Drafts, downloads and music that is only on this computer are gone for good
// when a browser makes room by deleting the site's data.
describe("a browser that may delete the data", () => {
  const ask = () => screen.findByRole("button", { name: "Ask it to keep it" });

  it("can be asked to keep it", async () => {
    storage.persisted.mockResolvedValue(false);
    storage.persist.mockResolvedValue(true);
    show();
    const button = await ask();
    expect(storage.persist).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(button); });
    expect(storage.persist).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/may delete all of this/)).toBeNull();
  });

  it("can say no", async () => {
    storage.persisted.mockResolvedValue(false);
    storage.persist.mockResolvedValue(false);
    show();
    const button = await ask();
    await act(async () => { fireEvent.click(button); });
    expect(screen.getByText(/may delete all of this.*did not agree/)).toBeInTheDocument();
  });

  it("is not the desktop app, which asks on its own", async () => {
    platform.isTauri = true;
    storage.persisted.mockResolvedValue(false);
    show();
    await size(CACHE);
    expect(storage.persisted).not.toHaveBeenCalled();
    expect(screen.queryByText(/may delete all of this/)).toBeNull();
  });
});
