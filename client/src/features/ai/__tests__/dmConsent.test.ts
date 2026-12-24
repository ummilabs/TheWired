import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { store, resetAll } from "@/store";
import { patchProviderStatus, setPrefs, upsertProviderConfig } from "@/store/slices/aiSlice";
import type { AIProviderConfig } from "@/types/ai";
import { DEFAULT_AI_PREFS } from "../aiPrefs";
import { __resetDMAIConsentForTest, ensureDMAIConsent, useDMAIConsentRequest } from "../context/dmConsent";

const OLLAMA: AIProviderConfig = {
  id: "ollama",
  kind: "openai-compat",
  label: "Ollama (local)",
  baseUrl: "http://localhost:11434/v1",
  keyRequired: false,
  defaultModel: "qwen3",
};
const CLOUD: AIProviderConfig = {
  id: "cloud",
  kind: "anthropic",
  label: "Claude",
  baseUrl: "https://api.anthropic.com/v1",
  keyRequired: true,
  defaultModel: "claude",
};
const BUILT_IN: AIProviderConfig = {
  id: "managed-llama",
  kind: "local-llama",
  label: "Built-in engine",
  baseUrl: "http://built-in-engine.invalid/v1",
  keyRequired: false,
  defaultModel: "qwen",
};

const have = (...configs: AIProviderConfig[]) => {
  for (const config of configs) store.dispatch(upsertProviderConfig(config));
};
const prefer = (config: AIProviderConfig) =>
  store.dispatch(
    setPrefs({ ...DEFAULT_AI_PREFS, defaultProviderId: config.id, defaultModel: config.defaultModel }),
  );

/** Ask, and see who the question on screen names, if there is one. */
async function ask(): Promise<{ named: string | null; allow: () => void; consent: Promise<boolean> }> {
  const consent = ensureDMAIConsent();
  const { result } = renderHook(() => useDMAIConsentRequest());
  const request = result.current;
  return { named: request?.providerLabel ?? null, allow: () => request?.resolve(true), consent };
}

beforeEach(() => {
  vi.restoreAllMocks();
  __resetDMAIConsentForTest();
  store.dispatch(resetAll());
});

describe("before a direct message goes to a model", () => {
  it("asks when the chosen provider is a cloud one, whatever is listed first", async () => {
    have(OLLAMA, CLOUD);
    prefer(CLOUD);
    const { named, allow, consent } = await ask();
    expect(named).toBe("Claude");
    allow();
    await expect(consent).resolves.toBe(true);
    // Once per provider and session.
    expect((await ask()).named).toBeNull();
  });

  it("does not ask when the chosen provider is on this computer, whatever is listed first", async () => {
    have(CLOUD, OLLAMA, BUILT_IN);
    for (const local of [OLLAMA, BUILT_IN]) {
      prefer(local);
      const { named, consent } = await ask();
      expect(named).toBeNull();
      await expect(consent).resolves.toBe(true);
    }
  });

  it("asks about another computer on the same network: they leave this one", async () => {
    const nas = { ...OLLAMA, id: "nas", label: "My server", baseUrl: "https://192.168.1.20/v1" };
    have(OLLAMA, nas);
    prefer(nas);
    expect((await ask()).named).toBe("My server");
  });

  it("judges the provider a new chat falls back to when none is chosen", async () => {
    have(OLLAMA, CLOUD);
    store.dispatch(patchProviderStatus({ providerId: "ollama", patch: { status: "error" } }));
    store.dispatch(patchProviderStatus({ providerId: "cloud", patch: { status: "connected" } }));
    expect((await ask()).named).toBe("Claude");
  });

  it("does not ask while there is no provider: the composer says what is missing", async () => {
    await expect((await ask()).consent).resolves.toBe(true);
  });
});
