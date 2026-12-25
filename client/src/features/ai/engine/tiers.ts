import type { AIPrefs } from "../aiPrefs";
import type { AIModelInfo, AIProviderConfig, AIProviderStatus } from "@/types/ai";
import { getPreset } from "./providerCatalog";

/**
 * The three engine tiers, in the order a new chat prefers them when the user
 * has not picked a default:
 *   1. an engine the user already runs (Ollama / LM Studio on loopback),
 *   2. the built-in managed engine,
 *   3. cloud providers (bring your own key), and models that a local engine
 *      passes on to another computer.
 * Pure functions over plain data so the order is unit-tested without the
 * provider singleton.
 */
export type EngineTier = 1 | 2 | 3;

/** Fixed id of the built-in engine's provider entry. */
export const MANAGED_PROVIDER_ID = "managed-llama";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopbackUrl(baseUrl: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function providerTier(config: AIProviderConfig): EngineTier {
  if (config.id === MANAGED_PROVIDER_ID || config.kind === "local-llama") return 2;
  if (isLoopbackUrl(config.baseUrl)) return 1;
  return 3;
}

/** How Ollama names the models that run on its servers: `glm-4.6:cloud`,
 *  `gpt-oss:120b-cloud`. */
const CLOUD_NAME = /[:-]cloud\s*$/i;

/** Whether a local engine passes this model on to another computer. */
export function isPassedOn(model: AIModelInfo): boolean {
  return !!model.elsewhere || CLOUD_NAME.test(model.id);
}

/** Whether what this model is asked stays on this computer. The provider's
 *  address alone does not tell. */
export function runsHere(config: AIProviderConfig, model: AIModelInfo): boolean {
  const tier = providerTier(config);
  return tier === 2 || (tier === 1 && !isPassedOn(model));
}

/** The model a provider is used with as long as nobody has picked one for the
 *  chat: the one set for it, else one that runs here if it lists any. */
export function modelToUse(
  config: AIProviderConfig,
  models: AIModelInfo[] = [],
): AIModelInfo | undefined {
  const set = config.defaultModel;
  if (set) return models.find((m) => m.id === set) ?? { id: set };
  return models.find((m) => runsHere(config, m)) ?? models[0];
}

export interface DefaultChoice {
  providerId: string;
  model: string;
}

/** The choice of the best tier. Within one, the given order counts. */
function best(
  configs: AIProviderConfig[],
  modelOf: (config: AIProviderConfig) => AIModelInfo | undefined,
): DefaultChoice | null {
  const choices = configs.flatMap((config) => {
    const model = modelOf(config);
    if (!model) return [];
    const tier = runsHere(config, model) ? providerTier(config) : 3;
    return [{ tier, choice: { providerId: config.id, model: model.id } }];
  });
  return choices.sort((a, b) => a.tier - b.tier)[0]?.choice ?? null;
}

/**
 * Pick the provider + model for a new conversation.
 *
 *   1. The user's saved default, when that provider still exists.
 *   2. The best tier among the providers that are connected right now.
 *   3. Otherwise the best tier with a known model, even if it has not answered
 *      yet (covers the built-in engine while it is stopped: it starts on first
 *      use).
 */
export function pickDefaultProvider(
  configs: AIProviderConfig[],
  status: Record<string, AIProviderStatus | undefined>,
  prefs: Pick<AIPrefs, "defaultProviderId" | "defaultModel">,
): DefaultChoice | null {
  const prefId = prefs.defaultProviderId;
  const preferred = prefId ? configs.find((c) => c.id === prefId) : undefined;
  if (preferred) {
    const model = prefs.defaultModel ?? modelToUse(preferred, status[preferred.id]?.models)?.id;
    if (model) return { providerId: preferred.id, model };
  }

  return (
    best(
      configs.filter((c) => status[c.id]?.status === "connected"),
      (c) => modelToUse(c, status[c.id]?.models),
    ) ??
    best(configs, (c) => modelToUse(c, getPreset(c.kind)?.defaultModels?.map((id) => ({ id }))))
  );
}
