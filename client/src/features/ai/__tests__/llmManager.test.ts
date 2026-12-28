import { describe, it, expect, beforeEach, vi } from "vitest";

// Deferred keychain + provider seams: each getSecret/testConnection returns a
// promise the TEST resolves, so we can interleave account switches with the
// async gaps exactly where the audit races live.
const h = vi.hoisted(() => ({
  pendingGets: [] as { key: string; resolve: (v: string | null) => void; reject: (why: string) => void }[],
  testConnects: [] as { id: string; resolve: (r: { ok: boolean; error?: string }) => void }[],
  /** What runs on this computer. */
  engines: [] as { presetId: "ollama"; label: string; baseUrl: string; models: { id: string }[] }[],
}));

vi.mock("@/lib/nostr/secretStore", () => ({
  getSecret: (key: string) =>
    new Promise<string | null>((resolve, reject) => h.pendingGets.push({ key, resolve, reject })),
  setSecret: vi.fn(async () => {}),
  deleteSecret: vi.fn(async () => {}),
  llmProvidersKey: (pk: string) => `llm_providers_${pk}`,
  llmApiKeySecret: (pk: string, id: string) => `llm_apikey_${pk}_${id}`,
  webSearchKeySecret: (pk: string) => `ai_websearch_key_${pk}`,
}));

function stubProvider(config: { id: string }) {
  return {
    id: config.id,
    kind: "openai-compat",
    chat: async function* () {},
    listModels: async () => [],
    testConnection: () =>
      new Promise<{ ok: boolean; error?: string }>((resolve) =>
        h.testConnects.push({ id: config.id, resolve }),
      ),
  };
}
vi.mock("../engine/providers/openaiCompat", () => ({
  makeOpenAICompatProvider: (config: { id: string }) => stubProvider(config),
}));
vi.mock("../engine/providers/anthropic", () => ({
  makeAnthropicProvider: (config: { id: string }) => stubProvider(config),
}));
vi.mock("../engine/detectLocal", () => ({ detectLocalEngines: async () => h.engines }));

import { store } from "@/store";
import { clearProviderStatus } from "@/store/slices/aiSlice";
import { deleteSecret, setSecret } from "@/lib/nostr/secretStore";
import {
  detectAndAddLocalEngines,
  loadProvidersForAccount,
  registerManagedProvider,
  removeProvider,
  resetLLMManager,
  getProvider,
  getProviderConfig,
  upsertProvider,
} from "../engine/llmManager";
import { MANAGED_PROVIDER_ID } from "../engine/tiers";
import type { LLMProvider } from "../engine/types";

const flush = () => new Promise((r) => setTimeout(r, 0));

/** Resolve a pending getSecret by key. No-op when the read was never issued
 *  (post-fix, a stale load bails before requesting the API key). */
function resolveGet(key: string, value: string | null): void {
  const idx = h.pendingGets.findIndex((g) => g.key === key);
  if (idx === -1) return;
  const [g] = h.pendingGets.splice(idx, 1);
  g.resolve(value);
}

/** The keychain is locked. The native command rejects with a string. */
function failGet(key: string): void {
  const [g] = h.pendingGets.splice(h.pendingGets.findIndex((g) => g.key === key), 1);
  g.reject("the keychain could not be read (-25308)");
}

function blob(providers: unknown[]): string {
  return JSON.stringify({ providers });
}

const provA = { id: "pa", kind: "openai-compat", label: "A cloud", baseUrl: "https://a", keyRequired: true };
const provB = { id: "pb", kind: "openai-compat", label: "B local", baseUrl: "http://b", keyRequired: false };

beforeEach(() => {
  resetLLMManager();
  store.dispatch(clearProviderStatus());
  h.pendingGets = [];
  h.testConnects = [];
  h.engines = [];
  vi.mocked(setSecret).mockClear();
  vi.mocked(deleteSecret).mockClear();
});

describe("a keychain that can't be read", () => {
  const added = { kind: "openai-compat" as const, label: "C", baseUrl: "http://c", keyRequired: false };
  /** The names in every list that was saved. */
  const savedLists = () =>
    vi.mocked(setSecret).mock.calls
      .filter(([key]) => key.startsWith("llm_providers_"))
      .map(([, list]) => JSON.parse(list).providers.map((c: { label: string }) => c.label));

  /** Signed in while the keychain was locked. */
  const signIn = async () => {
    const load = loadProvidersForAccount("A");
    failGet("llm_providers_A");
    await expect(load).rejects.toBeDefined();
  };

  it("does not have the saved providers replaced by a new one", async () => {
    await signIn();
    const refused = upsertProvider(added);
    failGet("llm_providers_A");
    await expect(refused).rejects.toThrow("Your saved AI providers can't be read.");
    expect(setSecret).not.toHaveBeenCalled();

    // Unlocked: the saved one is read, and kept.
    const saved = upsertProvider(added);
    resolveGet("llm_providers_A", blob([provB]));
    await saved;
    expect(savedLists()).toEqual([["B local", "C"]]);
  });

  it("does not have them replaced by two that are added at once", async () => {
    await signIn();
    const both = Promise.allSettled([upsertProvider(added), upsertProvider({ ...added, label: "D" })]);
    resolveGet("llm_providers_A", blob([provB]));
    await flush();
    resolveGet("llm_providers_A", blob([provB]));
    await both;
    expect(savedLists().length).toBeGreaterThan(0);
    for (const list of savedLists()) expect(list).toContain("B local");
  });

  it("does not have a provider added for the account that came after", async () => {
    await signIn();
    const add = upsertProvider({ ...added, keyRequired: true }, "sk-A-secret");
    const next = loadProvidersForAccount("B");
    resolveGet("llm_providers_B", blob([provB]));
    await next;
    resolveGet("llm_providers_A", blob([]));
    await expect(add).rejects.toThrow();
    expect(setSecret).not.toHaveBeenCalled();
    expect(Object.keys(store.getState().ai.providers)).toEqual(["pb"]);
  });

  it("does not have the list deleted before it was read", async () => {
    await signIn();
    await removeProvider("pb");
    expect(deleteSecret).not.toHaveBeenCalledWith("llm_providers_A");
  });

  describe("and an engine that runs here", () => {
    beforeEach(() => {
      h.engines = [{ presetId: "ollama", label: "Ollama (local)", baseUrl: provB.baseUrl, models: [] }];
    });

    it("does not have it saved twice", async () => {
      await signIn();
      const found = detectAndAddLocalEngines();
      await flush();
      resolveGet("llm_providers_A", blob([provB]));
      await expect(found).resolves.toBe(0);
      expect(setSecret).not.toHaveBeenCalled();
    });

    it("says so when nobody can tell whether it is saved", async () => {
      await signIn();
      const found = detectAndAddLocalEngines();
      await flush();
      failGet("llm_providers_A");
      await expect(found).rejects.toThrow("Your saved AI providers can't be read.");
      expect(setSecret).not.toHaveBeenCalled();
    });
  });

  it("leaves the built-in engine in its place, also while it is asked again", async () => {
    await signIn();
    const engine = stubProvider({ id: MANAGED_PROVIDER_ID }) as unknown as LLMProvider;
    registerManagedProvider(engine, { label: "Built-in", baseUrl: "http://built-in" }, [], true);
    const saved = upsertProvider(added);
    expect(getProvider(MANAGED_PROVIDER_ID)).toBe(engine);
    resolveGet("llm_providers_A", blob([provB]));
    await saved;
    expect(getProvider(MANAGED_PROVIDER_ID)).toBe(engine);
    expect(store.getState().ai.providers[MANAGED_PROVIDER_ID]?.label).toBe("Built-in");
    expect(store.getState().ai.providerStatus[MANAGED_PROVIDER_ID]?.status).toBe("connected");
    // It is still stored nowhere.
    expect(savedLists()).toEqual([["B local", "C"]]);
  });

  it("does not take the built-in engine of one account to the next", async () => {
    await signIn();
    const engine = stubProvider({ id: MANAGED_PROVIDER_ID }) as unknown as LLMProvider;
    registerManagedProvider(engine, { label: "Built-in", baseUrl: "http://built-in" }, [], true);
    void loadProvidersForAccount("B");
    expect(getProvider(MANAGED_PROVIDER_ID)).toBeUndefined();
    expect(getProviderConfig(MANAGED_PROVIDER_ID)).toBeUndefined();
  });

  it("costs only the provider whose key it is", async () => {
    const load = loadProvidersForAccount("A");
    resolveGet("llm_providers_A", blob([provA, provB]));
    await flush();
    failGet("llm_apikey_A_pa");
    await load;
    expect(getProvider("pa")).toBeDefined();
    expect(getProvider("pb")).toBeDefined();
  });
});

describe("llmManager lifecycle (audit #49/#96 probes)", () => {
  it("PROBE #49: an in-flight load for account A cannot seed A's providers into B's session", async () => {
    // A's keychain blob read is slow; the user switches to B meanwhile.
    const loadA = loadProvidersForAccount("A");
    const loadB = loadProvidersForAccount("B");
    resolveGet("llm_providers_B", blob([provB]));
    await loadB;
    expect(store.getState().ai.providers["pb"]).toBeDefined();

    // A's read returns AFTER the switch — pre-fix its loop kept mutating the
    // (now B-owned) maps and its trailing sync dispatched A's configs into
    // Redux for B's session, with A's API key live in the shared key map.
    resolveGet("llm_providers_A", blob([provA]));
    await flush();
    resolveGet("llm_apikey_A_pa", "sk-A-secret");
    await loadA;
    await flush();

    expect(store.getState().ai.providers["pa"]).toBeUndefined();
    expect(store.getState().ai.providers["pb"]).toBeDefined();
    expect(getProvider("pa")).toBeUndefined();
    expect(getProviderConfig("pa")).toBeUndefined();
  });

  it("PROBE #49: a switch during the API-key read leaves no stale client/key behind", async () => {
    const loadA = loadProvidersForAccount("A");
    resolveGet("llm_providers_A", blob([provA]));
    await flush(); // A is now awaiting the per-provider API-key round-trip

    const loadB = loadProvidersForAccount("B");
    resolveGet("llm_providers_B", blob([]));
    await loadB;

    resolveGet("llm_apikey_A_pa", "sk-A-secret");
    await loadA;
    await flush();

    // Pre-fix: A's loop resumed after the clear and built pa's client with A's
    // key — usable for B's chats.
    expect(getProvider("pa")).toBeUndefined();
    expect(getProviderConfig("pa")).toBeUndefined();
    expect(store.getState().ai.providers["pa"]).toBeUndefined();
  });

  it("PROBE #96: reset tears everything down; a probe resolving after reset dispatches nothing", async () => {
    const load = loadProvidersForAccount("C");
    resolveGet("llm_providers_C", blob([provB]));
    await load;
    expect(store.getState().ai.providers["pb"]).toBeDefined();
    expect(store.getState().ai.providerStatus["pb"]?.status).toBe("connecting");

    resetLLMManager(); // logout OR feature-flag off
    expect(store.getState().ai.providers).toEqual({});
    expect(store.getState().ai.providerStatus).toEqual({});

    // The in-flight connection test settles late — it must not repopulate state.
    h.testConnects.find((t) => t.id === "pb")?.resolve({ ok: true });
    await flush();
    expect(store.getState().ai.providerStatus).toEqual({});
  });
});
