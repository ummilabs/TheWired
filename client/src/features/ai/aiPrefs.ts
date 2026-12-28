/**
 * AI UI preferences (device-global, not secret). Persisted to localStorage like
 * `AppSettingsTab`. Mirrored into Redux (`ai.prefs`) for reactive reads.
 */
const STORAGE_KEY = "thewired_ai_prefs";

export interface AIPrefs {
  /** Show the collapsible chain-of-thought panel for reasoning models. */
  showReasoning: boolean;
  /** Show per-message token usage + tokens/sec footer. */
  showTokenStats: boolean;
  /** Let the AI use tools (read app context; propose gated writes). Models that
   *  can't are found out by engine/toolSupport.ts. */
  enableTools: boolean;
  /** Custom system prompt / persona applied to every chat (per-conversation
   *  systemPrompt, when set, takes precedence). Empty = provider default. */
  systemPrompt?: string;
  /** Sampling temperature for new turns (0 = deterministic … 2 = creative).
   *  Undefined = leave to the provider's default. */
  temperature?: number;
  /** Enable the web_search tool (requires a search API key in the keychain). */
  webSearchEnabled?: boolean;
  /** Which search backend the web_search tool uses (tavily | brave | exa). */
  webSearchProvider?: string;
  /** Provider used for new conversations (validated against existing configs). */
  defaultProviderId?: string;
  /** Model used for new conversations. */
  defaultModel?: string;
  /** Catalogue id of the built-in engine model last started (desktop). */
  managedModelId?: string;
}

export const DEFAULT_AI_PREFS: AIPrefs = {
  showReasoning: true,
  showTokenStats: false,
  enableTools: true,
};

/** What was changed and could not be stored. It counts until it can be. */
let unsaved: Partial<AIPrefs> = {};

export function loadAIPrefs(): AIPrefs {
  let stored: Partial<AIPrefs> | null = null;
  try {
    stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<AIPrefs> | null;
  } catch {
    /* storage unavailable, or the entry is damaged */
  }
  return { ...DEFAULT_AI_PREFS, ...stored, ...unsaved };
}

/**
 * Stores the settings in `change` and answers with all of them, for Redux. The
 * others stay as they are stored: another window may have changed them since
 * this one read them.
 */
export function saveAIPrefs(change: Partial<AIPrefs>): AIPrefs {
  const prefs = { ...loadAIPrefs(), ...change };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    unsaved = {};
  } catch {
    unsaved = { ...unsaved, ...change };
  }
  return prefs;
}
