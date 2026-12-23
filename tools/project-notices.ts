/**
 * Project notices: write, preview, publish, list and withdraw
 * (docs/PROJECT_NOTICES.md). Run it with `pnpm notices <command>`.
 *
 *   create    build a notice file from flags and check it. No key, no network.
 *   preview   check a notice file and print who sees it. No key, no network.
 *   publish   add the notice to the document on the relay (or replace the one
 *             with the same id), sign, send. `--dry-run` stops before signing.
 *   withdraw  publish the document without one notice.
 *   list      print the document the apps see now.
 *   revoke    recovery key only: stop the apps from trusting a signing key.
 *             Publishes an empty document unless `--keep <id>` names a notice.
 *   pubkey    print the public key of the key this run would sign with.
 *
 * THE KEY. It comes from the environment of this one run and from nowhere
 * else: `NOTICE_NSEC` (an nsec or 64 hex characters), or `NOTICE_BUNKER` (a
 * `bunker://` address of a NIP-46 signer, which keeps the key off this
 * machine altogether). It is never taken from a flag (flags show in the
 * process list and in shell history), never written anywhere and never
 * printed. Only the public key is. A remote signer is contacted only once
 * everything else is ready to sign, and not at all by `list` or `--dry-run`:
 * many signers accept a `bunker://` address for one connection only.
 *
 * WHEN THE RELAY IS DOWN the apps read the mirror. `--mirror-only` with
 * `--mirror-file <path>` starts from that file instead of a relay and writes
 * the new document into it, for committing to the mirror.
 *
 * The tool refuses a key the apps do not pin. `--test-key` lifts that for a
 * throwaway key, and then only a relay on this machine is accepted. With
 * `--test-signing <hex>` as well, the run's key stands in for the recovery key
 * and the named one for the signing key, so `revoke` can be tried out.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { decode, npubEncode } from "nostr-tools/nip19";
import { BunkerSigner, parseBunkerInput, type BunkerPointer } from "nostr-tools/nip46";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import {
  buildNoticeEvent,
  checkNotice,
  checkNoticeDocument,
  chooseNoticeDocument,
  classifyNoticeLink,
  readNoticeEvent,
  type ReadNoticeDocument,
  type UnsignedNoticeEvent,
} from "../packages/core/src/notices/projectNotices";
import {
  AUDIENCE_COLUMNS,
  audienceMatrix,
  crowdedAudiences,
  describeTarget,
  draftNotice,
  keepNotices,
  latestDate,
  newestPerKey,
  putNotice,
  removeNotice,
  sortVersions,
} from "../packages/core/src/notices/noticeAuthoring";
import {
  PROJECT_NOTICE_D_TAG,
  PROJECT_NOTICE_KEYS,
  PROJECT_NOTICE_KIND,
  PROJECT_NOTICE_LINKS,
  PROJECT_NOTICE_MAX_FUTURE_SECS,
  PROJECT_NOTICE_MAX_SHOWN,
  type ProjectNotice,
  type ProjectNoticeKeys,
  type ProjectNoticeLinks,
} from "../packages/shared-types/src/projectNotices";

const USAGE = `Project notices (docs/PROJECT_NOTICES.md)

  pnpm notices create --id <id> --severity info|warning|critical --text "<one line>" --lifetime 14d
                      [--action-url <url>] [--action-label update|read]
                      [--platforms windows,macos,linux,web] [--arch x64,arm64]
                      [--from <version>] [--below <version>] [--out <file>]
  pnpm notices preview <file> [--versions 0.8.3,0.8.4]
  pnpm notices publish <file> --relay <url> [--relay <url>] [--dry-run] [--mirror-file <path>]
  pnpm notices withdraw <id> --relay <url> [--dry-run] [--mirror-file <path>]
  pnpm notices list --relay <url> [--mirror-file <path>]
  pnpm notices revoke <signing-key-hex> --relay <url> [--keep <id>] [--dry-run] [--mirror-file <path>]
  pnpm notices pubkey

While the relay is down, the apps read the mirror. In place of --relay <url>:
  --mirror-only --mirror-file <path>   start from that file and write the new document into it

The key is read from the environment of the run: NOTICE_NSEC, or NOTICE_BUNKER
(bunker://…). Never pass it as a flag. --test-key allows a key the apps do not
pin, against a relay on this machine only.`;

class Refusal extends Error {}
const refuse = (message: string): never => {
  throw new Refusal(message);
};

const TIMEOUT_MS = 8_000;
const HEX64 = /^[0-9a-f]{64}$/;
const LOCAL_RELAY = /^ws:\/\/(localhost|127\.0\.0\.1)(:\d{2,5})?\/?$/;
const nowSecs = () => Math.floor(Date.now() / 1000);

// ── The key ──────────────────────────────────────────────────────────────────

interface Signer {
  pubkey: string;
  sign: (event: UnsignedNoticeEvent) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

interface KeySource {
  /** The key in NOTICE_NSEC: on this machine, ready at once. */
  local: Signer | null;
  /** The environment names a remote signer. Nothing has contacted it yet. */
  remote: boolean;
  /** The signer to sign with. Connects to a remote one, so only call it when everything else is ready. */
  open: () => Promise<Signer>;
  close: () => Promise<void>;
}

const NO_KEY = "No key: set NOTICE_NSEC or NOTICE_BUNKER for this run";

/** Where this run's key comes from. Contacts nothing. */
async function keySource(): Promise<KeySource> {
  const nsec = process.env.NOTICE_NSEC;
  const bunker = process.env.NOTICE_BUNKER;
  if (nsec && bunker) refuse("Both NOTICE_NSEC and NOTICE_BUNKER are set. Use one.");
  if (nsec) {
    const local = localSigner(nsec);
    return { local, remote: false, open: async () => local, close: local.close };
  }
  if (bunker) {
    const address = bunker.trim();
    const pointer = address.startsWith("bunker://") ? await parseBunkerInput(address) : null;
    if (!pointer) return refuse("NOTICE_BUNKER is not a bunker:// address.");
    let opened: Signer | null = null;
    return {
      local: null,
      remote: true,
      open: async () => (opened ??= await connectBunker(pointer)),
      close: async () => opened?.close(),
    };
  }
  return { local: null, remote: false, open: async () => refuse(`${NO_KEY}.`), close: async () => {} };
}

function localSigner(nsec: string): Signer {
  let secret: Uint8Array | null = null;
  try {
    if (HEX64.test(nsec)) secret = Uint8Array.from(Buffer.from(nsec, "hex"));
    else {
      const decoded = decode(nsec.trim());
      if (decoded.type === "nsec") secret = decoded.data;
    }
  } catch {
    secret = null;
  }
  // Said without the value: an error message is the one place a key could leak from.
  if (!secret) return refuse("NOTICE_NSEC is not an nsec or 64 hex characters.");
  const key = secret;
  return {
    pubkey: getPublicKey(key),
    sign: async (event) => ({ ...finalizeEvent({ ...event }, key) }),
    close: async () => {
      key.fill(0);
    },
  };
}

async function connectBunker(pointer: BunkerPointer): Promise<Signer> {
  const signer = BunkerSigner.fromBunker(generateSecretKey(), pointer, {
    onauth: (url) => console.error(`The signer asks for approval: ${url}`),
  });
  console.error("Connecting to the signer…");
  await signer.connect();
  const pubkey = await signer.getPublicKey();
  return {
    pubkey,
    sign: async (event) => {
      console.error("Waiting for the signer to sign (approve it there if it asks)…");
      return { ...(await signer.signEvent(event)) };
    },
    close: () => signer.close(),
  };
}

// ── The relay ────────────────────────────────────────────────────────────────

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === "undefined") return reject(new Refusal("This needs Node 22 or later (for WebSocket)."));
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Refusal(`${url} did not answer.`));
    }, TIMEOUT_MS);
    socket.onopen = () => {
      clearTimeout(timer);
      resolve(socket);
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Refusal(`Could not connect to ${url}.`));
    };
  });
}

/** Every document the relay holds for these keys. Throws unless the relay answers to the end. */
async function fetchDocuments(url: string, authors: readonly string[]): Promise<unknown[]> {
  if (authors.length === 0) return [];
  const socket = await connect(url);
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      const events: unknown[] = [];
      const sub = `notices-${Math.random().toString(36).slice(2, 10)}`;
      const timer = setTimeout(() => reject(new Refusal(`${url} did not finish its answer.`)), TIMEOUT_MS);
      socket.onmessage = (message) => {
        let frame: unknown;
        try {
          frame = JSON.parse(String(message.data));
        } catch {
          return;
        }
        if (!Array.isArray(frame) || frame[1] !== sub) return;
        if (frame[0] === "EVENT") events.push(frame[2]);
        if (frame[0] === "EOSE") {
          clearTimeout(timer);
          resolve(events);
        }
        if (frame[0] === "CLOSED") {
          clearTimeout(timer);
          reject(new Refusal(`${url} refused the question: ${String(frame[2] ?? "")}`));
        }
      };
      socket.onclose = () => {
        clearTimeout(timer);
        reject(new Refusal(`${url} closed the connection before it had answered.`));
      };
      socket.send(JSON.stringify(["REQ", sub, { kinds: [PROJECT_NOTICE_KIND], authors, "#d": [PROJECT_NOTICE_D_TAG] }]));
    });
  } finally {
    socket.onclose = null;
    socket.close();
  }
}

/** Send a signed event and wait for the relay's verdict. */
async function sendEvent(url: string, event: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const socket = await connect(url);
  try {
    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: "no answer" }), TIMEOUT_MS);
      socket.onmessage = (message) => {
        let frame: unknown;
        try {
          frame = JSON.parse(String(message.data));
        } catch {
          return;
        }
        if (Array.isArray(frame) && frame[0] === "OK" && frame[1] === event.id) {
          clearTimeout(timer);
          resolve({ ok: frame[2] === true, message: String(frame[3] ?? "") });
        }
      };
      socket.onclose = () => {
        clearTimeout(timer);
        resolve({ ok: false, message: "connection closed" });
      };
      socket.send(JSON.stringify(["EVENT", event]));
    });
  } finally {
    socket.onclose = null;
    socket.close();
  }
}

// ── What the run works with ──────────────────────────────────────────────────

interface Context {
  keys: ProjectNoticeKeys;
  links: ProjectNoticeLinks;
  relays: string[];
  /** The mirror file to write, and to start from when it is newer than what the relays hold. */
  mirrorFile: string | null;
  /** The relay is down: the mirror file stands in for it. */
  mirrorOnly: boolean;
  testKey: boolean;
}

function context(values: Record<string, unknown>, signer: Signer | null): Context {
  const relays = (values.relay as string[] | undefined) ?? [];
  const mirrorFile = (values["mirror-file"] as string | undefined) ?? null;
  const mirrorOnly = values["mirror-only"] === true;
  const testKey = values["test-key"] === true;
  if (mirrorOnly) {
    if (!mirrorFile) refuse("--mirror-only needs --mirror-file <path>: the file the mirror serves now.");
    if (relays.length > 0) refuse("--mirror-only is for when the relay is down. Leave out --relay, or leave out --mirror-only.");
  } else if (relays.length === 0) {
    refuse("Say which relay: --relay <url>. There is no default, on purpose.");
  }
  for (const relay of relays) {
    if (!/^wss?:\/\//.test(relay)) refuse(`Not a relay address: ${relay}`);
  }

  let links = PROJECT_NOTICE_LINKS;
  if (testKey) {
    if (!signer) return refuse("--test-key needs the throwaway key in NOTICE_NSEC.");
    const foreign = relays.find((relay) => !LOCAL_RELAY.test(relay));
    if (foreign) refuse(`--test-key only works against a relay on this machine, not ${foreign}.`);
    const space = values["test-space"] as string | undefined;
    if (space) links = { ...links, spaces: { host: links.spaces.host, ids: [space] } };
    const signing = values["test-signing"] as string | undefined;
    if (signing !== undefined) {
      if (!HEX64.test(signing) || signing === signer.pubkey) refuse("--test-signing takes the other key's public key, as 64 hex characters.");
      return { keys: { signing: [signing], recovery: signer.pubkey }, links, relays, mirrorFile, mirrorOnly, testKey };
    }
    return { keys: { signing: [signer.pubkey], recovery: null }, links, relays, mirrorFile, mirrorOnly, testKey };
  }
  if (values["test-space"] || values["test-signing"]) refuse("--test-space and --test-signing only go with --test-key.");
  return { keys: PROJECT_NOTICE_KEYS, links, relays, mirrorFile, mirrorOnly, testKey };
}

/** The relay a released app asks, from the file its build reads. Null when that cannot be told. */
function appRelay(): string | null {
  try {
    const env = readFileSync(new URL("../client/.env.production", import.meta.url), "utf8");
    return /^VITE_RELAY_URL=(wss?:\/\/\S+)$/m.exec(env)?.[1] ?? null;
  } catch {
    return null;
  }
}

const sameRelay = (a: string, b: string) => a.toLowerCase().replace(/\/+$/, "") === b.toLowerCase().replace(/\/+$/, "");

/** The app's own relay when this run leaves it out, else null: then no app sees what is sent. */
function missedAppRelay(ctx: Context): string | null {
  if (ctx.testKey || ctx.mirrorOnly) return null;
  const own = appRelay();
  return own && !ctx.relays.some((relay) => sameRelay(relay, own)) ? own : null;
}

function pinnedAuthors(keys: ProjectNoticeKeys): string[] {
  return [...keys.signing, ...(keys.recovery ? [keys.recovery] : [])];
}

/** Every copy at hand, unchecked. */
interface Found {
  /** What each relay named holds. */
  byRelay: { relay: string; events: unknown[] }[];
  /** The same in one list. */
  relays: unknown[];
  file: unknown[];
}

/** The mirror file's documents: one event, or an array of them, as the app reads it. */
function readMirrorFile(ctx: Context): unknown[] {
  const path = ctx.mirrorFile;
  if (!path) return [];
  if (!existsSync(path)) {
    if (!ctx.mirrorOnly) return [];
    return refuse(
      `There is no ${path}. Save the file the mirror serves now there first, so that what it already says is not lost. If there is no mirror file yet, write [] into it.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return refuse(`${path} is there, but it is not JSON. It was left as it is.`);
  }
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function gather(ctx: Context): Promise<Found> {
  const authors = pinnedAuthors(ctx.keys);
  if (authors.length === 0) {
    refuse("No key is pinned yet (PROJECT_NOTICE_KEYS is empty), so no app would show anything. Pin the key first.");
  }
  const file = readMirrorFile(ctx);
  for (const raw of file) {
    const read = readNoticeEvent(raw, { keys: ctx.keys, now: nowSecs() });
    // A key that is no longer pinned is expected there; anything else is worth saying.
    if (!read.ok && read.reason !== "unknown-key") console.error(`  (${ctx.mirrorFile} holds a document the apps refuse: ${read.reason})`);
  }
  const byRelay: Found["byRelay"] = [];
  for (const relay of ctx.relays) {
    try {
      byRelay.push({ relay, events: await fetchDocuments(relay, authors) });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return refuse(`${error.message} Nothing was changed. If the relay is down, --mirror-only reaches the apps through the mirror.`);
    }
  }
  return { byRelay, relays: byRelay.flatMap((entry) => entry.events), file };
}

/** The relays whose current document is not this one: an app that asks there sees something else. */
function relaysBehind(ctx: Context, found: Found, current: Standing): string[] {
  const now = nowSecs();
  return found.byRelay
    .filter(({ events }) => {
      const own = chooseNoticeDocument(events, { keys: ctx.keys, now, revoked: current.revoked }).document;
      return own?.event.id !== current.document?.event.id;
    })
    .map((entry) => entry.relay);
}

interface Standing {
  /** The document the apps show now, or null when there is none. */
  document: ReadNoticeDocument | null;
  /** Its notices, checked. */
  notices: ProjectNotice[];
  revoked: string[];
  /** Every valid document found. */
  all: ReadNoticeDocument[];
}

/**
 * What an app makes of these copies. `without` names signing keys to count as
 * revoked already: what the apps will see once those keys are switched off.
 */
function judge(ctx: Context, found: readonly unknown[], without: readonly string[] = []): Standing {
  const now = nowSecs();
  const choice = chooseNoticeDocument(found, { keys: ctx.keys, now, revoked: without });
  const all: ReadNoticeDocument[] = [];
  for (const raw of found) {
    const read = readNoticeEvent(raw, { keys: ctx.keys, now });
    if (read.ok && !all.some((d) => d.event.id === read.document.event.id)) all.push(read.document);
  }
  const notices: ProjectNotice[] = [];
  for (const entry of choice.document?.entries ?? []) {
    const checked = checkNotice(entry, { createdAt: choice.document!.createdAt, links: ctx.links });
    if (checked.ok) notices.push(checked.notice);
    else console.error(`  (the current document holds an entry the apps drop: ${checked.reason})`);
  }
  return { document: choice.document, notices, revoked: choice.revoked, all };
}

// ── Printing ─────────────────────────────────────────────────────────────────

const WORDS: Record<string, string> = { info: "Notice", warning: "Warning", critical: "Urgent" };
const ACTION_WORDS: Record<string, string> = { update: "Get the update", read: "Read more" };
const when = (secs: number) => new Date(secs * 1000).toISOString().replace(".000Z", "Z");

function releasedVersions(): string[] {
  const versions: string[] = [];
  try {
    const tags = execFileSync("git", ["tag", "--list", "v*"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    for (const tag of tags.split("\n")) if (tag.startsWith("v")) versions.push(tag.slice(1));
  } catch {
    // Not a checkout with tags: the version below is still there.
  }
  try {
    const conf = JSON.parse(readFileSync(new URL("../client/src-tauri/tauri.conf.json", import.meta.url), "utf8"));
    if (typeof conf.version === "string") versions.push(conf.version);
  } catch {
    // No config to read.
  }
  return sortVersions(versions).slice(-8);
}

function versionsFor(values: Record<string, unknown>, ...notices: (ProjectNotice | undefined)[]): string[] {
  const given = values.versions as string | undefined;
  const base = given ? given.split(",").map((v) => v.trim()) : releasedVersions();
  // The edges of a notice's own range are always worth a row.
  const edges = notices
    .flatMap((notice) => [notice?.target?.versions?.from, notice?.target?.versions?.below])
    .filter((v): v is string => !!v);
  return sortVersions([...base, ...edges]);
}

function printNotice(notice: ProjectNotice, links: ProjectNoticeLinks): void {
  const action = notice.action ? `   [ ${ACTION_WORDS[notice.action.label ?? "read"] ?? ACTION_WORDS.read} ]` : "";
  const put = notice.severity === "critical" ? "[ Hide for now ]" : "[ × ]";
  console.log(`  ${notice.id}`);
  console.log(`    as shown:  ${WORDS[notice.severity]}  ${notice.text}${action}   ${put}`);
  if (notice.action) {
    const link = classifyNoticeLink(notice.action.url, links);
    const where = link?.kind === "space" ? "opens in the app" : "opens in the browser";
    console.log(`    link:      ${notice.action.url} (${where})`);
  }
  console.log(`    expires:   ${when(notice.expires_at)}`);
  console.log(`    for:       ${describeTarget(notice)}`);
}

function printMatrix(notice: ProjectNotice, versions: string[], now: number): void {
  if (versions.length === 0) {
    console.log("    (no versions to show a table for: pass --versions 0.8.3,0.8.4)");
    return;
  }
  const rows = audienceMatrix(notice, versions, now);
  const width = Math.max(7, ...versions.map((v) => v.length));
  const cell = (text: string, label: string) => text.padEnd(label.length);
  console.log(`    ${"version".padEnd(width)}  ${AUDIENCE_COLUMNS.map((c) => c.label).join("  ")}`);
  for (const row of rows) {
    const cells = row.sees.map((sees, i) => cell(sees ? "shown" : "-", AUDIENCE_COLUMNS[i].label));
    console.log(`    ${row.version.padEnd(width)}  ${cells.join("  ")}`);
  }
  console.log("    Versions released before project notices existed show nothing, whatever the table says.");
  console.log("    A pre-release (0.9.0-beta.1) comes before its release (0.9.0).");
}

function printCrowding(notices: ProjectNotice[], versions: string[], now: number): void {
  const crowded = crowdedAudiences(notices, versions, now);
  if (crowded.length === 0) return;
  console.log(`\n  Careful: an app shows ${PROJECT_NOTICE_MAX_SHOWN} notices at most, the most severe first. Not shown:`);
  for (const entry of crowded) console.log(`    ${entry.label}: ${entry.cut.join(", ")}`);
}

function readNoticeFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return refuse(`Could not read ${path} as JSON.`);
  }
}

// ── Commands ─────────────────────────────────────────────────────────────────

async function create(values: Record<string, unknown>): Promise<void> {
  const list = (name: string) => (values[name] as string | undefined)?.split(",").map((v) => v.trim()).filter(Boolean);
  for (const name of ["id", "severity", "text", "lifetime"]) {
    if (typeof values[name] !== "string") refuse(`--${name} is needed.`);
  }
  let links = PROJECT_NOTICE_LINKS;
  if (values["test-space"]) {
    if (values["test-key"] !== true) refuse("--test-space only goes with --test-key.");
    links = { ...links, spaces: { host: links.spaces.host, ids: [values["test-space"] as string] } };
  }
  const now = nowSecs();
  const draft = draftNotice(
    {
      id: values.id as string,
      severity: values.severity as string,
      text: values.text as string,
      lifetime: values.lifetime as string,
      actionUrl: values["action-url"] as string | undefined,
      actionLabel: values["action-label"] as string | undefined,
      platforms: list("platforms"),
      arch: list("arch"),
      from: values.from as string | undefined,
      below: values.below as string | undefined,
    },
    now,
    links,
  );
  if (!draft.ok) return refuse(`Not a valid notice: ${draft.reason}`);

  const json = `${JSON.stringify(draft.notice, null, 2)}\n`;
  const out = values.out as string | undefined;
  if (out) {
    writeFileSync(out, json);
    console.log(`Wrote ${out}. Nothing was signed or sent.\n`);
  } else {
    console.log(json);
  }
  printNotice(draft.notice, links);
  printMatrix(draft.notice, versionsFor(values, draft.notice), now);
}

async function preview(file: string | undefined, values: Record<string, unknown>): Promise<void> {
  if (!file) return refuse("Which file? pnpm notices preview <file>");
  let links = PROJECT_NOTICE_LINKS;
  if (values["test-space"]) links = { ...links, spaces: { host: links.spaces.host, ids: [values["test-space"] as string] } };
  const now = nowSecs();
  const checked = checkNotice(readNoticeFile(file), { createdAt: now, links, strict: true });
  if (!checked.ok) return refuse(`Not a valid notice: ${checked.reason}`);
  console.log("Valid. Nothing was signed or sent.\n");
  printNotice(checked.notice, links);
  printMatrix(checked.notice, versionsFor(values, checked.notice), now);
}

interface Change {
  notices: ProjectNotice[];
  summary: string[];
  /** The notice whose audience to print, if the change adds one. */
  focus?: ProjectNotice;
}

/** Sign and send a new document, or with `--dry-run` say what would be sent. */
async function republish(
  ctx: Context,
  keys: KeySource,
  values: Record<string, unknown>,
  decide: (current: Standing, now: number, behind: readonly string[]) => Change,
  revoking: readonly string[] = [],
): Promise<void> {
  const dryRun = values["dry-run"] === true;
  if (!dryRun && !keys.local && !keys.remote) refuse(`${NO_KEY} (or use --dry-run).`);
  if (revoking.length > 0 && !ctx.keys.recovery) refuse("No recovery key is pinned, so no app would act on a revocation.");

  const vet = (candidate: Signer): Signer => {
    if (!pinnedAuthors(ctx.keys).includes(candidate.pubkey)) {
      refuse(`This key (${npubEncode(candidate.pubkey)}) is not one the apps pin. Nothing it signs would be shown.`);
    }
    if (revoking.length > 0 && candidate.pubkey !== ctx.keys.recovery && !dryRun) refuse("Only the recovery key can revoke a signing key.");
    return candidate;
  };
  let signer = keys.local ? vet(keys.local) : null;

  // With a key being revoked, the starting point is what the apps see without
  // it: nothing that key signed is carried into the new document.
  const found = await gather(ctx);
  const current = judge(ctx, [...found.relays, ...found.file], revoking);
  const change = decide(current, nowSecs(), relaysBehind(ctx, found, current));

  // A remote signer last: a mistake above must not use up its address.
  if (!signer && !dryRun) signer = vet(await keys.open());
  if (signer && current.revoked.includes(signer.pubkey)) refuse("This signing key has been revoked. The apps ignore it.");

  // A recovery document always repeats what was revoked before: apps read the newest one.
  const isRecovery = !!signer && signer.pubkey === ctx.keys.recovery;
  const revoked = isRecovery || revoking.length > 0 ? current.revoked : undefined;

  const now = nowSecs();
  const previousCreatedAt = latestDate(current.all, current.revoked);
  const createdAt = Math.max(now, previousCreatedAt + 1);
  if (createdAt > now + PROJECT_NOTICE_MAX_FUTURE_SECS) {
    const ahead = current.all.find((d) => d.createdAt === previousCreatedAt && !current.revoked.includes(d.author));
    return refuse(
      `The current document is dated ${when(previousCreatedAt)}, so far ahead that the apps would refuse one dated after it. Nothing was sent.\nIf you did not sign it, its key has leaked: revoke ${ahead?.author ?? "it"}.`,
    );
  }
  const checked = checkNoticeDocument({ notices: change.notices, revoked }, { createdAt, links: ctx.links });
  if (!checked.ok) return refuse(`The document would not be valid: ${checked.reason}`);

  const without = revoking.length > 0 ? " (leaving out what the key being revoked signed)" : "";
  console.log(
    current.document
      ? `Current document${without}: ${current.notices.length} notice(s), signed ${when(current.document.createdAt)}.`
      : `There is no document yet${without}.`,
  );
  const onRelays = chooseNoticeDocument(found.relays, { keys: ctx.keys, now, revoked: revoking }).document;
  if (!ctx.mirrorOnly && onRelays?.event.id !== current.document?.event.id) {
    console.log(`It comes from ${ctx.mirrorFile}, which is newer than what the relay holds.`);
  }
  if (ctx.mirrorOnly) console.log(`It comes from ${ctx.mirrorFile}. Changes that only the relay has are not in it.`);
  for (const line of change.summary) console.log(line);
  console.log(`\nThe document after this (${checked.document.notices.length} notice(s)):`);
  if (checked.document.notices.length === 0) console.log("  (empty: the apps show nothing)");
  for (const notice of checked.document.notices) printNotice(notice, ctx.links);
  if (revoked && revoked.length > 0) console.log(`  revoked signing keys: ${revoked.join(", ")}`);
  if (change.focus) {
    console.log(`\n  Who sees ${change.focus.id}:`);
    printMatrix(change.focus, versionsFor(values, change.focus), createdAt);
  }
  printCrowding(checked.document.notices, versionsFor(values, ...checked.document.notices), createdAt);
  const missed = missedAppRelay(ctx);
  if (missed) console.log(`\n  Careful: the apps ask ${missed}, which is not among the relays named.`);

  if (dryRun) {
    if (keys.remote) {
      console.log("\nThe signer was not contacted, so its key was not checked. `pubkey` does that.");
      if (!revoked && current.revoked.length > 0) {
        console.log(`Signed with the recovery key, the document also repeats the revoked keys: ${current.revoked.join(", ")}`);
      }
    }
    console.log("\nDry run: nothing was signed, nothing was sent.");
    return;
  }

  const unsigned = buildNoticeEvent(checked.document, { pubkey: signer!.pubkey, now, previousCreatedAt });
  const signed = await signer!.sign(unsigned);
  // Read it back the way an app does before letting it out.
  const proof = readNoticeEvent(signed, { keys: ctx.keys, now: nowSecs() });
  if (!proof.ok) return refuse(`The signed document does not read back (${proof.reason}). Nothing was sent.`);
  const forMirror = newestPerKey([...current.all, proof.document], current.revoked);

  if (ctx.mirrorOnly) {
    if (judge(ctx, forMirror.map((d) => d.event)).document?.event.id !== signed.id) {
      return refuse("The apps would not take the new document as the current one. Nothing was written.");
    }
    writeMirrorFile(ctx, forMirror);
    console.log("\nNothing was sent to a relay. An app sees this once the file is on the mirror, and only while the relay does not answer it.");
    console.log("When the relay is back, publish or withdraw with --relay and this --mirror-file: that starts from the newer of the two.");
    return;
  }

  console.log("");
  const failed: string[] = [];
  for (const relay of ctx.relays) {
    const problem = await deliver(ctx, relay, signed);
    console.log(`  ${relay}: ${problem ? `NOT PUBLISHED (${problem})` : "accepted, and serves it"}`);
    if (problem) failed.push(relay);
  }
  const mirrorLeft = ctx.mirrorFile ? ` ${ctx.mirrorFile} was not written.` : "";
  if (failed.length === ctx.relays.length) return refuse(`No relay serves the new document. The apps still see the old one.${mirrorLeft}`);
  if (failed.length > 0) {
    return refuse(
      `Only ${ctx.relays.length - failed.length} of ${ctx.relays.length} relays serve the new document. Not published on: ${failed.join(", ")}. An app that asks there still sees the old one. Run the same command again once it is sorted out.${mirrorLeft}`,
    );
  }
  const count = checked.document.notices.length;
  console.log(
    missed
      ? `\nPublished, but not where the apps look: they ask ${missed}. No app sees these ${count} notice(s) yet.`
      : `\nPublished. The apps now see ${count} notice(s); each picks it up at its next check (within the hour, or at its next start).`,
  );
  if (ctx.mirrorFile) writeMirrorFile(ctx, forMirror);
}

/** Send to one relay and ask it what it serves now. Null when that is the new document, else what went wrong. */
async function deliver(ctx: Context, relay: string, signed: Record<string, unknown>): Promise<string | null> {
  try {
    const verdict = await sendEvent(relay, signed);
    // Asked for even when it gave no verdict: what counts is what an app gets there.
    const served = chooseNoticeDocument(await fetchDocuments(relay, pinnedAuthors(ctx.keys)), { keys: ctx.keys, now: nowSecs() });
    if (served.document?.event.id === signed.id) return null;
    return verdict.ok ? "it took the document but serves another as the current one" : `refused: ${verdict.message || "no reason given"}`;
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    throw error;
  }
}

/** The signed document(s) as the mirror serves them. Public data, no secret. */
function writeMirrorFile(ctx: Context, documents: readonly ReadNoticeDocument[]): void {
  const mirror = ctx.mirrorFile!;
  try {
    mkdirSync(dirname(mirror), { recursive: true });
    writeFileSync(mirror, `${JSON.stringify(documents.map((d) => d.event), null, 2)}\n`);
  } catch {
    refuse(
      ctx.mirrorOnly
        ? `${mirror} could not be written. Nothing has changed.`
        : `${mirror} could not be written. What is on the relay is unchanged: run \`list --mirror-file\` to write it.`,
    );
  }
  console.log(`\nWrote ${mirror}: the signed document(s), for the mirror. It holds no secret.`);
}

async function list(ctx: Context, values: Record<string, unknown>): Promise<void> {
  const found = await gather(ctx);
  const current = judge(ctx, ctx.mirrorOnly ? found.file : found.relays);
  const everything = ctx.mirrorOnly ? current : judge(ctx, [...found.relays, ...found.file]);
  if (everything.document?.event.id !== current.document?.event.id) {
    console.log(`${ctx.mirrorFile} holds a newer document than the relay, signed ${when(everything.document!.createdAt)}. Below is what the relay has.`);
    console.log("To bring the relay up to date, publish or withdraw with --relay and this --mirror-file.\n");
  }
  if (current.document) {
    const now = nowSecs();
    console.log(`Signed ${when(current.document.createdAt)} by ${npubEncode(current.document.author)}.`);
    for (const relay of relaysBehind(ctx, found, current)) console.log(`Careful: ${relay} does not serve this document. An app that asks there sees something else.`);
    if (current.revoked.length > 0) console.log(`Revoked signing keys: ${current.revoked.join(", ")}`);
    if (current.notices.length === 0) console.log("It is empty: the apps show nothing.");
    for (const notice of current.notices) {
      printNotice(notice, ctx.links);
      if (notice.expires_at <= now) console.log("    EXPIRED: no app shows it any more.");
    }
    printCrowding(current.notices, versionsFor(values, ...current.notices), now);
  } else {
    console.log("There is no document: the apps show nothing.");
  }
  if (ctx.mirrorFile && !ctx.mirrorOnly && everything.document) {
    writeMirrorFile(ctx, newestPerKey(everything.all, everything.revoked));
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      id: { type: "string" },
      severity: { type: "string" },
      text: { type: "string" },
      lifetime: { type: "string" },
      "action-url": { type: "string" },
      "action-label": { type: "string" },
      platforms: { type: "string" },
      arch: { type: "string" },
      from: { type: "string" },
      below: { type: "string" },
      out: { type: "string" },
      versions: { type: "string" },
      relay: { type: "string", multiple: true },
      "dry-run": { type: "boolean" },
      "mirror-file": { type: "string" },
      "mirror-only": { type: "boolean" },
      keep: { type: "string", multiple: true },
      "test-key": { type: "boolean" },
      "test-space": { type: "string" },
      "test-signing": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, argument] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }

  if (values.keep && command !== "revoke") refuse("--keep only goes with revoke.");
  if (command === "create") return create(values);
  if (command === "preview") return preview(argument, values);

  const keys = await keySource();
  try {
    if (command === "pubkey") {
      const signer = await keys.open();
      console.log(`hex:  ${signer.pubkey}\nnpub: ${npubEncode(signer.pubkey)}`);
      const pinned = pinnedAuthors(PROJECT_NOTICE_KEYS).includes(signer.pubkey);
      console.log(pinned ? "The apps pin this key." : "The apps do not pin this key.");
      if (keys.remote) console.log("This used the signer's address. If your signer accepts an address only once, make a new one for the next run.");
      return;
    }

    const ctx = context(values, keys.local);
    if (command === "list") return await list(ctx, values);

    if (command === "publish") {
      if (!argument) return refuse("Which file? pnpm notices publish <file> --relay <url>");
      const raw = readNoticeFile(argument);
      return await republish(ctx, keys, values, (current, now) => {
        const checked = checkNotice(raw, { createdAt: now, links: ctx.links, strict: true });
        if (!checked.ok) return refuse(`Not a valid notice: ${checked.reason}`);
        const put = putNotice(current.notices, checked.notice, now);
        return {
          notices: put.notices,
          focus: checked.notice,
          summary: [
            put.replaced ? `Replaces the notice ${checked.notice.id}.` : `Adds the notice ${checked.notice.id}.`,
            ...(put.replaced && checked.notice.severity !== "critical"
              ? [`Whoever dismissed ${checked.notice.id} does not see this one either. Use a new id to reach them.`]
              : []),
            ...put.expired.map((id) => `Leaves out ${id}: it has expired.`),
          ],
        };
      });
    }

    if (command === "withdraw") {
      if (!argument) return refuse("Which notice? pnpm notices withdraw <id> --relay <url>");
      return await republish(ctx, keys, values, (current, now, behind) => {
        const gone = removeNotice(current.notices, argument, now);
        if (!gone.found) {
          // An earlier run may have reached only some of the relays.
          if (behind.length === 0) return refuse(`There is no notice ${argument} in the current document.`);
          return {
            notices: gone.notices,
            summary: [`${argument} is not in the newest document, but ${behind.join(", ")} still serves another one. Sends it again.`],
          };
        }
        return {
          notices: gone.notices,
          summary: [`Withdraws the notice ${argument}.`, ...gone.expired.map((id) => `Leaves out ${id}: it has expired.`)],
        };
      });
    }

    if (command === "revoke") {
      if (!argument || !HEX64.test(argument)) return refuse("Which key? pnpm notices revoke <64 hex characters> --relay <url>");
      if (argument === ctx.keys.recovery) return refuse("That is the recovery key. It cannot be revoked.");
      const pinned = ctx.keys.signing.includes(argument);
      const keep = (values.keep as string[] | undefined) ?? [];
      return await republish(
        ctx,
        keys,
        values,
        (current, now) => {
          const kept = keepNotices(current.notices, keep, now);
          if (kept.missing.length > 0) {
            return refuse(`--keep ${kept.missing.join(", ")}: no such notice in what is left without that key.`);
          }
          return {
            notices: kept.notices,
            summary: [
              `Revokes the signing key ${argument}: apps stop showing anything it signed, for good.`,
              ...(pinned ? [] : ["This checkout does not pin that key. Versions that still pin it stop trusting it."]),
              "Nothing that key signed is carried over. Publish again, with the recovery key or a new signing key, what should still be shown.",
              ...kept.left.map((notice) => `Leaves out ${notice.id} ("${notice.text}"). To carry it over, add --keep ${notice.id}.`),
            ],
          };
        },
        [argument],
      );
    }

    return refuse(`Unknown command: ${command}\n\n${USAGE}`);
  } finally {
    await keys.close();
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    // A refusal is said plainly. Anything else: the message only, never the
    // error object (it could carry what was being signed with).
    console.error(error instanceof Refusal ? `\n${error.message}` : `\nFailed: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exit(1);
  },
);
