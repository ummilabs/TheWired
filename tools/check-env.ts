/**
 * Checks that the Docker settings line up:
 *
 *   pnpm check:env
 *
 * Compose passes a container only the variables its file names. A setting that
 * is documented and missing there can be set on the server and does nothing,
 * with no error anywhere. For the development and the production stack, this
 * compares the template people copy to `.env`, the compose file and the code.
 * It fails when
 *
 *   - the template documents a setting the compose file never uses,
 *   - the compose file uses a setting the template doesn't document,
 *   - a service reads a setting its stack has, but its container doesn't get it,
 *   - a service's own template (services/<name>/.env.example) documents a
 *     setting that its production container doesn't get,
 *   - a setting has a comment on its line: compose takes the comment for the
 *     value when there is none.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const PRODUCTION = "docker-compose.prod.yml";

const STACKS = [
  { template: ".env.example", composeFile: "docker-compose.yml" },
  { template: ".env.production.example", composeFile: PRODUCTION },
];

/** Settings of the backend's second container, the worker of the nostr feed. */
const FEED_WORKER = "workers/nostrFeed/settings.ts";

const TS_READS = /process\.env(?:\.|\[")([A-Z][A-Z0-9_]*)/g;

/** How each service's code names a variable it reads. */
const SERVICES = {
  backend: { dir: "services/backend/src", ext: ".ts", reads: TS_READS },
  "feed-worker": { dir: "services/backend/src", ext: FEED_WORKER, reads: TS_READS },
  gateway: { dir: "services/gateway", ext: ".go", reads: /"([A-Z][A-Z0-9_]*)"/g },
  relay: { dir: "services/relay/src", ext: ".rs", reads: /"([A-Z][A-Z0-9_]*)"/g },
} as const;

type Service = keyof typeof SERVICES;

/** Not in the development stack. */
const PRODUCTION_ONLY: Service[] = ["feed-worker"];

/** Settings a service gets under another of the names it reads. */
const PASSED_AS: Partial<Record<Service, Record<string, string>>> = {
  gateway: { NODE_ENV: "GATEWAY_ENV" },
  relay: { PUBLIC_RELAY_URL: "RELAY_URL" },
};

/** Documented for a service, and left out of the production stack on purpose. */
const NOT_IN_PRODUCTION: Partial<Record<Service, string[]>> = {
  // A listener needs an address of its own per service, see docs/METRICS.md.
  backend: ["METRICS_ADDR"],
  gateway: ["METRICS_ADDR"],
};

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const allMatches = (text: string, pattern: RegExp) =>
  new Set([...text.matchAll(pattern)].map((match) => match[1] as string));

/** The names under a service's `environment:`, as the container sees them. */
function containerKeys(composeFile: string, compose: string, service: Service): Set<string> {
  // From `services:` on: a network has the name of a service.
  const services = compose.slice(compose.search(/^services:$/m));
  const block = services.match(new RegExp(`^  ${service}:\\n((?:(?: {4}.*)?\\n)+)`, "m"))?.[1] ?? "";
  const environment = block.match(/^ {4}environment:\n((?: {6}.*\n)+)/m)?.[1] ?? "";
  const keys = allMatches(environment, /^ {6}([A-Z][A-Z0-9_]*):/gm);
  if (keys.size === 0) throw new Error(`${composeFile}: found no environment for "${service}"`);
  return keys;
}

const isTest = (path: string) => path.includes("__tests__") || /(?:_test\.go|\.test\.ts)$/.test(path);

function keysReadBy(service: Service): Set<string> {
  const { dir, ext, reads } = SERVICES[service];
  const files = readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(ext) && !isTest(file) && (service !== "backend" || file !== FEED_WORKER));
  return new Set(files.flatMap((file) => [...allMatches(read(join(dir, file)), reads)]));
}

/** `KEY=` lines, commented out (`# KEY=`) or not. */
const documentedIn = (template: string) => allMatches(template, /^(?:# ?)?([A-Z][A-Z0-9_]*)=/gm);

const services = (Object.keys(SERVICES) as Service[]).map((name) => ({ name, reads: keysReadBy(name) }));

const problems: string[] = [];

for (const { template, composeFile } of STACKS) {
  const text = read(template);
  const compose = read(composeFile);
  const documented = documentedIn(text);
  const used = allMatches(compose, /\$\{([A-Z][A-Z0-9_]*)/g);

  for (const key of documented) {
    if (!used.has(key)) problems.push(`${template}: ${key} does nothing, ${composeFile} never uses it`);
  }
  for (const key of used) {
    if (!documented.has(key)) problems.push(`${template}: ${key} is missing, ${composeFile} uses it`);
  }
  for (const { name, reads } of services) {
    if (PRODUCTION_ONLY.includes(name) && composeFile !== PRODUCTION) continue;
    const passed = containerKeys(composeFile, compose, name);
    for (const key of reads) {
      if (!used.has(key) || passed.has(key) || passed.has(PASSED_AS[name]?.[key] ?? "")) continue;
      problems.push(`${composeFile}: the ${name} reads ${key}, but its container doesn't get it`);
    }
  }
  for (const key of allMatches(text, /^([A-Z][A-Z0-9_]*)=.*#/gm)) {
    problems.push(`${template}: ${key} has a comment on its line, move it above`);
  }
}

for (const { name, reads } of services) {
  const template = `services/${name === "feed-worker" ? "backend" : name}/.env.example`;
  const passed = containerKeys(PRODUCTION, read(PRODUCTION), name);
  for (const key of documentedIn(read(template))) {
    if (!reads.has(key) || passed.has(key) || passed.has(PASSED_AS[name]?.[key] ?? "")) continue;
    if (NOT_IN_PRODUCTION[name]?.includes(key)) continue;
    problems.push(`${template}: ${key} can't be set in production, ${PRODUCTION} doesn't pass it to the ${name}`);
  }
}

if (problems.length > 0) {
  console.error(problems.map((problem) => `- ${problem}`).join("\n"));
  process.exit(1);
}
console.log("Settings templates, compose files and code agree");
