import { describe, it, expect } from "vitest";
import type { AIModelInfo, AIProviderConfig, AIProviderStatus } from "@/types/ai";
import {
  MANAGED_PROVIDER_ID,
  isLoopbackUrl,
  modelToUse,
  pickDefaultProvider,
  providerTier,
  runsHere,
} from "../engine/tiers";

const ollama: AIProviderConfig = {
  id: "ollama",
  kind: "openai-compat",
  label: "Ollama (local)",
  baseUrl: "http://localhost:11434/v1",
  keyRequired: false,
  defaultModel: "llama3.2",
};
const lmstudio: AIProviderConfig = {
  id: "lms",
  kind: "openai-compat",
  label: "LM Studio (local)",
  baseUrl: "http://127.0.0.1:1234/v1",
  keyRequired: false,
  defaultModel: "qwen-local",
};
const managed: AIProviderConfig = {
  id: MANAGED_PROVIDER_ID,
  kind: "local-llama",
  label: "Built-in engine",
  baseUrl: "http://127.0.0.1:51234/v1",
  keyRequired: false,
  defaultModel: "qwen2.5-1.5b-instruct-q4",
};
const openai: AIProviderConfig = {
  id: "openai",
  kind: "openai-compat",
  label: "OpenAI",
  baseUrl: "https://api.openai.com/v1",
  keyRequired: true,
  defaultModel: "gpt-x",
};
const claude: AIProviderConfig = {
  id: "claude",
  kind: "anthropic",
  label: "Anthropic",
  baseUrl: "https://api.anthropic.com/v1",
  keyRequired: true,
  defaultModel: "claude-x",
};

const connected: AIProviderStatus = { status: "connected", lastError: null };
const offline: AIProviderStatus = { status: "error", lastError: "Unreachable" };

function statuses(...ids: string[]): Record<string, AIProviderStatus> {
  return Object.fromEntries(ids.map((id) => [id, connected]));
}

describe("providerTier", () => {
  it("ranks installed local engines first, the built-in engine second, cloud third", () => {
    expect(providerTier(ollama)).toBe(1);
    expect(providerTier(lmstudio)).toBe(1);
    expect(providerTier(managed)).toBe(2);
    expect(providerTier(openai)).toBe(3);
    expect(providerTier(claude)).toBe(3);
  });

  it("puts the built-in engine in tier 2 even though it is on loopback", () => {
    // Its baseUrl is 127.0.0.1 too; the kind / reserved id is what marks it.
    expect(isLoopbackUrl(managed.baseUrl)).toBe(true);
    expect(providerTier(managed)).toBe(2);
    expect(providerTier({ ...managed, id: "other-id" })).toBe(2);
    expect(providerTier({ ...managed, kind: "openai-compat" })).toBe(2);
  });

  it("treats only real loopback hosts as local", () => {
    expect(isLoopbackUrl("http://localhost:11434/v1")).toBe(true);
    expect(isLoopbackUrl("http://LOCALHOST:1/v1")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1:1234")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:8080/v1")).toBe(true);
    // Lookalikes and remote hosts are cloud-tier.
    expect(isLoopbackUrl("https://localhost.evil.example/v1")).toBe(false);
    expect(isLoopbackUrl("https://127.0.0.1.evil.example/v1")).toBe(false);
    expect(isLoopbackUrl("http://192.168.1.20:11434/v1")).toBe(false);
    expect(isLoopbackUrl("")).toBe(false);
    expect(isLoopbackUrl("not a url")).toBe(false);
    expect(providerTier({ ...openai, baseUrl: "" })).toBe(3);
  });
});

describe("runsHere", () => {
  it("is decided by the provider and the model", () => {
    for (const config of [ollama, lmstudio, managed]) expect(runsHere(config, { id: "qwen3" })).toBe(true);
    for (const config of [openai, claude]) expect(runsHere(config, { id: "qwen3" })).toBe(false);
    // The address is this computer's, the model is not.
    expect(runsHere(ollama, { id: "qwen3", elsewhere: true })).toBe(false);
  });

  it("knows Ollama's cloud models by their names", () => {
    for (const id of ["glm-4.6:cloud", "gpt-oss:120b-cloud", "me/mine:Cloud"]) {
      expect(runsHere(ollama, { id })).toBe(false);
    }
    for (const id of ["cloudy:7b", "cloud-writer:latest", "llama3.2:latest", "soundcloud"]) {
      expect(runsHere(ollama, { id })).toBe(true);
    }
  });
});

describe("models that a local engine passes on to another computer", () => {
  const CLOUD = { id: "gpt-oss:120b-cloud" };
  const DERIVED = { id: "mine:latest", elsewhere: true };
  const bare = { ...ollama, defaultModel: undefined };
  const listing = (...models: AIModelInfo[]): Record<string, AIProviderStatus> => ({
    ollama: { ...connected, models },
    [MANAGED_PROVIDER_ID]: connected,
    openai: connected,
  });

  it("are not picked while one that runs here is listed", () => {
    const status = listing(CLOUD, DERIVED, { id: "qwen3" });
    expect(pickDefaultProvider([bare], status, {})).toEqual({ providerId: "ollama", model: "qwen3" });
    expect(pickDefaultProvider([bare], status, { defaultProviderId: "ollama" })?.model).toBe("qwen3");
    expect(modelToUse(bare, status.ollama.models)?.id).toBe("qwen3");
  });

  it("rank with the cloud, after the built-in engine", () => {
    const status = listing(CLOUD, DERIVED);
    expect(pickDefaultProvider([bare, managed], status, {})?.providerId).toBe(MANAGED_PROVIDER_ID);
    expect(pickDefaultProvider([openai, bare], status, {})?.providerId).toBe("openai");
    expect(pickDefaultProvider([bare], status, {})).toEqual({ providerId: "ollama", model: CLOUD.id });
  });

  it("are used when the person chose one", () => {
    const status = listing({ id: "qwen3" }, CLOUD);
    const chosen = { ...ollama, defaultModel: CLOUD.id };
    expect(modelToUse(chosen, status.ollama.models)?.id).toBe(CLOUD.id);
    expect(pickDefaultProvider([chosen, managed], status, {})?.providerId).toBe(MANAGED_PROVIDER_ID);
    expect(
      pickDefaultProvider([chosen, managed], status, { defaultProviderId: "ollama", defaultModel: CLOUD.id }),
    ).toEqual({ providerId: "ollama", model: CLOUD.id });
  });
});

describe("pickDefaultProvider — tier order", () => {
  it("prefers a connected installed engine over the built-in engine and cloud", () => {
    // Insertion order is deliberately worst-first.
    const pick = pickDefaultProvider(
      [openai, managed, ollama],
      statuses("openai", MANAGED_PROVIDER_ID, "ollama"),
      {},
    );
    expect(pick).toEqual({ providerId: "ollama", model: "llama3.2" });
  });

  it("prefers the running built-in engine over cloud when no local engine is installed", () => {
    const pick = pickDefaultProvider(
      [claude, openai, managed],
      statuses("claude", "openai", MANAGED_PROVIDER_ID),
      {},
    );
    expect(pick).toEqual({ providerId: MANAGED_PROVIDER_ID, model: "qwen2.5-1.5b-instruct-q4" });
  });

  it("falls to cloud when it is the only tier present", () => {
    const pick = pickDefaultProvider([claude, openai], statuses("claude", "openai"), {});
    expect(pick).toEqual({ providerId: "claude", model: "claude-x" });
  });

  it("keeps the given order within a tier", () => {
    const pick = pickDefaultProvider([lmstudio, ollama], statuses("lms", "ollama"), {});
    expect(pick?.providerId).toBe("lms");
  });
});

describe("pickDefaultProvider — fallbacks", () => {
  it("skips a tier whose engine is not answering and uses the next one", () => {
    // Ollama configured but its daemon is down → the built-in engine.
    const pick = pickDefaultProvider(
      [ollama, managed, openai],
      { ollama: offline, [MANAGED_PROVIDER_ID]: connected, openai: connected },
      {},
    );
    expect(pick?.providerId).toBe(MANAGED_PROVIDER_ID);
  });

  it("uses cloud while the built-in engine is installed but stopped", () => {
    // A stopped engine is not "connected"; something that works now wins.
    const pick = pickDefaultProvider(
      [managed, openai],
      { [MANAGED_PROVIDER_ID]: { status: "unknown", lastError: null }, openai: connected },
      {},
    );
    expect(pick?.providerId).toBe("openai");
  });

  it("offers the stopped built-in engine when nothing else is connected (it starts on use)", () => {
    const pick = pickDefaultProvider(
      [openai, managed],
      { openai: offline, [MANAGED_PROVIDER_ID]: { status: "unknown", lastError: null } },
      {},
    );
    expect(pick).toEqual({ providerId: MANAGED_PROVIDER_ID, model: "qwen2.5-1.5b-instruct-q4" });
  });

  it("with nothing connected at all, still orders the untested candidates by tier", () => {
    const pick = pickDefaultProvider([openai, managed, ollama], {}, {});
    expect(pick?.providerId).toBe("ollama");
  });

  it("takes a connected provider's first advertised model when it has no default", () => {
    const bare = { ...ollama, defaultModel: undefined };
    const pick = pickDefaultProvider(
      [bare],
      { ollama: { status: "connected", lastError: null, models: [{ id: "phi" }, { id: "x" }] } },
      {},
    );
    expect(pick).toEqual({ providerId: "ollama", model: "phi" });
  });

  it("returns null when no provider has any usable model", () => {
    expect(pickDefaultProvider([], {}, {})).toBeNull();
    expect(
      pickDefaultProvider([{ ...openai, defaultModel: undefined }], statuses("openai"), {}),
    ).toBeNull();
  });
});

describe("pickDefaultProvider — the user's saved default", () => {
  it("wins over every tier", () => {
    const pick = pickDefaultProvider(
      [ollama, managed, openai],
      statuses("ollama", MANAGED_PROVIDER_ID, "openai"),
      { defaultProviderId: "openai", defaultModel: "gpt-chosen" },
    );
    expect(pick).toEqual({ providerId: "openai", model: "gpt-chosen" });
  });

  it("can be the built-in engine while it is stopped", () => {
    const pick = pickDefaultProvider(
      [managed, openai],
      { openai: connected },
      { defaultProviderId: MANAGED_PROVIDER_ID, defaultModel: "qwen3-4b-q4" },
    );
    expect(pick).toEqual({ providerId: MANAGED_PROVIDER_ID, model: "qwen3-4b-q4" });
  });

  it("is ignored once that provider is gone (e.g. the model was deleted)", () => {
    const pick = pickDefaultProvider(
      [openai],
      statuses("openai"),
      { defaultProviderId: MANAGED_PROVIDER_ID, defaultModel: "qwen3-4b-q4" },
    );
    expect(pick).toEqual({ providerId: "openai", model: "gpt-x" });
  });
});
