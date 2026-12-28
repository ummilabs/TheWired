/**
 * What a production boot refuses, and what it only warns about.
 *
 * config.ts falls back to development values so a checkout runs with no setup.
 * In production such a fallback is a misconfiguration that would otherwise go
 * unnoticed: a public LiveKit secret, any origin allowed, media tokens that
 * cannot be minted.
 *
 * `refuse` covers only variables docker-compose.prod.yml names under the
 * backend's `environment:` (configCheck.test.ts reads the file and checks).
 * Compose forwards nothing else, so refusing on another key would stop a
 * deployment whose .env is already right; those are warnings.
 *
 * Messages name the variable and never its value.
 */

export interface ConfigCheck {
  refuse: string[];
  warn: string[];
}

type Env = Record<string, string | undefined>;

/** Required in production: unset (or blank) means a development default. */
export const REQUIRED_IN_PRODUCTION = [
  "DATABASE_URL",
  "REDIS_URL",
  "MEILISEARCH_URL",
  "MEILISEARCH_KEY",
  "RELAY_URL",
  "PUBLIC_RELAY_URL",
  "PUBLIC_URL",
  "LIVEKIT_URL",
  "LIVEKIT_API_KEY",
  "LIVEKIT_API_SECRET",
  "MEDIA_TOKEN_SECRET",
] as const;

/** Secrets whose development value is in this repository, so public. */
export const PUBLIC_SECRETS: Record<string, readonly string[]> = {
  MEILISEARCH_KEY: ["thewired_dev_key"],
  LIVEKIT_API_SECRET: ["secret"],
  MEDIA_TOKEN_SECRET: ["dev-insecure-media-token-secret-do-not-use-in-prod"],
};

export function checkProductionConfig(env: Env): ConfigCheck {
  const refuse: string[] = [];
  const warn: string[] = [];
  const value = (key: string) => (env[key] ?? "").trim();

  for (const key of REQUIRED_IN_PRODUCTION) {
    if (value(key) === "") refuse.push(`${key} is not set (the development default would be used)`);
  }
  for (const [key, known] of Object.entries(PUBLIC_SECRETS)) {
    if (known.includes(value(key))) refuse.push(`${key} is a development value that is public in the repository`);
  }
  // Read as config.ts reads it: a value of only commas is an empty list too.
  if (!value("ALLOWED_ORIGINS").split(",").some((o) => o.trim() !== "")) {
    refuse.push("ALLOWED_ORIGINS is empty (every origin would be allowed)");
  }

  // The name of the key pair, not a secret: fine with a strong secret.
  if (value("LIVEKIT_API_KEY") === "devkey") {
    warn.push("LIVEKIT_API_KEY is the development key name");
  }
  if (value("INGEST_SECRET_KEY") === "") {
    warn.push("INGEST_SECRET_KEY is not set: no DM pushes, no reports from the relay, no space activity");
  }
  const authMode = value("GATEWAY_AUTH_MODE").toLowerCase();
  if (authMode !== "enforce") {
    warn.push("GATEWAY_AUTH_MODE is not enforce: identity headers are trusted without the gateway's signature");
  }
  if ((authMode === "enforce" || authMode === "warn") && value("GATEWAY_SHARED_SECRET") === "") {
    warn.push("GATEWAY_SHARED_SECRET is not set, so the gateway's signature cannot be verified");
  }
  if (value("TRUST_PROXY") === "true") {
    warn.push("TRUST_PROXY trusts every hop: a client that reaches this port directly can choose its own IP");
  }
  return { refuse, warn };
}

/** Throw on a refusal, print the warnings. No-op outside production. */
export function assertProductionConfig(
  env: Env = process.env,
  report: (message: string) => void = (m) => console.warn(m),
): void {
  if (env.NODE_ENV !== "production") return;
  const { refuse, warn } = checkProductionConfig(env);
  for (const message of warn) report(`[config] WARNING: ${message}`);
  if (refuse.length > 0) {
    throw new Error(`Unsafe production configuration, refusing to start:\n${refuse.map((m) => `  - ${m}`).join("\n")}`);
  }
}
