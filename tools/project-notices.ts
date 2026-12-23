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
 *   pubkey    print the public key of the key this run would sign with.
 *
 * THE KEY. It comes from the environment of this one run and from nowhere
 * else: `NOTICE_NSEC` (an nsec or 64 hex characters), or `NOTICE_BUNKER` (a
 * `bunker://` address of a NIP-46 signer, which keeps the key off this
 * machine altogether). It is never taken from a flag (flags show in the
 * process list and in shell history), never written anywhere and never
 * printed. Only the public key is.
 *
 * The tool refuses a key the apps do not pin. `--test-key` lifts that for a
 * throwaway key, and then only a relay on this machine is accepted. With
 * `--test-signing <hex>` as well, the run's key stands in for the recovery key
 * and the named one for the signing key, so `revoke` can be tried out.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { decode, npubEncode } from "nostr-tools/nip19";
import { BunkerSigner, parseBunkerInput } from "nostr-tools/nip46";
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
  putNotice,
  removeNotice,
  sortVersions,
} from "../packages/core/src/notices/noticeAuthoring";
import {
  PROJECT_NOTICE_D_TAG,
  PROJECT_NOTICE_KEYS,
  PROJECT_NOTICE_KIND,
  PROJECT_NOTICE_LINKS,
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
  pnpm notices revoke <signing-key-hex> --relay <url> [--dry-run]
  pnpm notices pubkey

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

/** The signer for this run, or null when the environment names none. */
async function openSigner(): Promise<Signer | null> {
  const nsec = process.env.NOTICE_NSEC;
  const bunker = process.env.NOTICE_BUNKER;
  if (nsec && bunker) refuse("Both NOTICE_NSEC and NOTICE_BUNKER are set. Use one.");

  if (nsec) {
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

  if (bunker) {
    const pointer = await parseBunkerInput(bunker.trim());
    if (!pointer) return refuse("NOTICE_BUNKER is not a bunker:// address.");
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
  return null;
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
  testKey: boolean;
}

function context(values: Record<string, unknown>, signer: Signer | null, needsRelay: boolean): Context {
  const relays = (values.relay as string[] | undefined) ?? [];
  const testKey = values["test-key"] === true;
  if (needsRelay && relays.length === 0) refuse("Say which relay: --relay <url>. There is no default, on purpose.");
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
      return { keys: { signing: [signing], recovery: signer.pubkey }, links, relays, testKey };
    }
    return { keys: { signing: [signer.pubkey], recovery: null }, links, relays, testKey };
  }
  if (values["test-space"] || values["test-signing"]) refuse("--test-space and --test-signing only go with --test-key.");
  return { keys: PROJECT_NOTICE_KEYS, links, relays, testKey };
}

function pinnedAuthors(keys: ProjectNoticeKeys): string[] {
  return [...keys.signing, ...(keys.recovery ? [keys.recovery] : [])];
}

interface Standing {
  /** The document the apps show now, or null when there is none. */
  document: ReadNoticeDocument | null;
  /** Its notices, checked. */
  notices: ProjectNotice[];
  revoked: string[];
  /** Every valid document found, one per key. */
  all: ReadNoticeDocument[];
}

/**
 * What the apps see: asked of every relay named, judged the way an app judges
 * it. `without` names signing keys to count as revoked already: what the apps
 * will see once those keys are switched off.
 */
async function standing(ctx: Context, without: readonly string[] = []): Promise<Standing> {
  const authors = pinnedAuthors(ctx.keys);
  if (authors.length === 0) {
    refuse("No key is pinned yet (PROJECT_NOTICE_KEYS is empty), so no app would show anything. Pin the key first.");
  }
  const found: unknown[] = [];
  for (const relay of ctx.relays) found.push(...(await fetchDocuments(relay, authors)));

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
  signer: Signer | null,
  values: Record<string, unknown>,
  decide: (current: Standing, now: number) => Change,
  revoking: readonly string[] = [],
): Promise<void> {
  const dryRun = values["dry-run"] === true;
  if (!dryRun && !signer) refuse("No key: set NOTICE_NSEC or NOTICE_BUNKER for this run (or use --dry-run).");
  if (signer && !pinnedAuthors(ctx.keys).includes(signer.pubkey)) {
    refuse(`This key (${npubEncode(signer.pubkey)}) is not one the apps pin. Nothing it signs would be shown.`);
  }

  const isRecovery = !!signer && signer.pubkey === ctx.keys.recovery;
  if (revoking.length > 0 && !isRecovery && !dryRun) refuse("Only the recovery key can revoke a signing key.");
  if (revoking.length > 0 && !ctx.keys.recovery) refuse("No recovery key is pinned, so no app would act on a revocation.");

  // With a key being revoked, the starting point is what the apps see without
  // it: nothing that key signed is carried into the new document.
  const current = await standing(ctx, revoking);
  if (signer && current.revoked.includes(signer.pubkey)) refuse("This signing key has been revoked. The apps ignore it.");
  const now = nowSecs();
  const change = decide(current, now);

  // A recovery document always repeats what was revoked before: apps read the newest one.
  const revoked = isRecovery || revoking.length > 0 ? current.revoked : undefined;

  const previousCreatedAt = Math.max(0, ...current.all.map((d) => d.createdAt));
  const createdAt = Math.max(now, previousCreatedAt + 1);
  const checked = checkNoticeDocument({ notices: change.notices, revoked }, { createdAt, links: ctx.links });
  if (!checked.ok) return refuse(`The document would not be valid: ${checked.reason}`);

  const without = revoking.length > 0 ? " (leaving out what the key being revoked signed)" : "";
  console.log(
    current.document
      ? `Current document${without}: ${current.notices.length} notice(s), signed ${when(current.document.createdAt)}.`
      : `There is no document yet${without}.`,
  );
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

  if (dryRun) {
    console.log("\nDry run: nothing was signed, nothing was sent.");
    return;
  }

  const unsigned = buildNoticeEvent(checked.document, { pubkey: signer!.pubkey, now, previousCreatedAt });
  const signed = await signer!.sign(unsigned);
  // Read it back the way an app does before letting it out.
  const proof = readNoticeEvent(signed, { keys: ctx.keys, now: nowSecs() });
  if (!proof.ok) return refuse(`The signed document does not read back (${proof.reason}). Nothing was sent.`);

  console.log("");
  let accepted = 0;
  for (const relay of ctx.relays) {
    const result = await sendEvent(relay, signed);
    console.log(`  ${relay}: ${result.ok ? "accepted" : `REFUSED (${result.message})`}`);
    if (result.ok) accepted += 1;
  }
  if (accepted === 0) return refuse("No relay took the document. The apps still see the old one.");

  const after = await standing(ctx);
  if (after.document?.event.id !== signed.id) {
    return refuse("The relay does not serve the new document as the current one. Check with `list`.");
  }
  console.log(`\nPublished. The apps now see ${after.notices.length} notice(s); each picks it up at its next check (within the hour, or at its next start).`);

  writeMirrorFile(values, after);
}

/** With `--mirror-file`: the signed document(s) as the mirror serves them. Public data, no secret. */
function writeMirrorFile(values: Record<string, unknown>, current: Standing): void {
  const mirror = values["mirror-file"] as string | undefined;
  if (!mirror) return;
  try {
    mkdirSync(dirname(mirror), { recursive: true });
    writeFileSync(mirror, `${JSON.stringify(current.all.map((d) => d.event), null, 2)}\n`);
  } catch {
    refuse(`${mirror} could not be written. What is on the relay is unchanged: run \`list --mirror-file\` to write it.`);
  }
  console.log(`\nWrote ${mirror}: the signed document(s), for the mirror. It holds no secret.`);
}

async function list(ctx: Context, values: Record<string, unknown>): Promise<void> {
  const current = await standing(ctx);
  if (!current.document) {
    console.log("There is no document: the apps show nothing.");
    return;
  }
  const now = nowSecs();
  console.log(`Signed ${when(current.document.createdAt)} by ${npubEncode(current.document.author)}.`);
  if (current.revoked.length > 0) console.log(`Revoked signing keys: ${current.revoked.join(", ")}`);
  if (current.notices.length === 0) console.log("It is empty: the apps show nothing.");
  for (const notice of current.notices) {
    printNotice(notice, ctx.links);
    if (notice.expires_at <= now) console.log("    EXPIRED: no app shows it any more.");
  }
  printCrowding(current.notices, versionsFor(values, ...current.notices), now);
  writeMirrorFile(values, current);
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

  if (command === "create") return create(values);
  if (command === "preview") return preview(argument, values);

  const signer = await openSigner();
  try {
    if (command === "pubkey") {
      if (!signer) return refuse("No key: set NOTICE_NSEC or NOTICE_BUNKER for this run.");
      console.log(`hex:  ${signer.pubkey}\nnpub: ${npubEncode(signer.pubkey)}`);
      const pinned = pinnedAuthors(PROJECT_NOTICE_KEYS).includes(signer.pubkey);
      console.log(pinned ? "The apps pin this key." : "The apps do not pin this key.");
      return;
    }

    const ctx = context(values, signer, true);
    if (command === "list") return await list(ctx, values);

    if (command === "publish") {
      if (!argument) return refuse("Which file? pnpm notices publish <file> --relay <url>");
      const raw = readNoticeFile(argument);
      return await republish(ctx, signer, values, (current, now) => {
        const checked = checkNotice(raw, { createdAt: now, links: ctx.links, strict: true });
        if (!checked.ok) return refuse(`Not a valid notice: ${checked.reason}`);
        const put = putNotice(current.notices, checked.notice, now);
        return {
          notices: put.notices,
          focus: checked.notice,
          summary: [
            put.replaced ? `Replaces the notice ${checked.notice.id}.` : `Adds the notice ${checked.notice.id}.`,
            ...put.expired.map((id) => `Leaves out ${id}: it has expired.`),
          ],
        };
      });
    }

    if (command === "withdraw") {
      if (!argument) return refuse("Which notice? pnpm notices withdraw <id> --relay <url>");
      return await republish(ctx, signer, values, (current, now) => {
        const gone = removeNotice(current.notices, argument, now);
        if (!gone.found) return refuse(`There is no notice ${argument} in the current document.`);
        return {
          notices: gone.notices,
          summary: [`Withdraws the notice ${argument}.`, ...gone.expired.map((id) => `Leaves out ${id}: it has expired.`)],
        };
      });
    }

    if (command === "revoke") {
      if (!argument || !HEX64.test(argument)) return refuse("Which key? pnpm notices revoke <64 hex characters> --relay <url>");
      if (!ctx.keys.signing.includes(argument)) return refuse("That is not one of the pinned signing keys.");
      return await republish(
        ctx,
        signer,
        values,
        (current, now) => ({
          notices: removeNotice(current.notices, "", now).notices,
          summary: [
            `Revokes the signing key ${argument}: apps stop showing anything it signed, for good.`,
            "Nothing that key signed is carried over. Publish again, with the recovery key or a new signing key, what should still be shown.",
          ],
        }),
        [argument],
      );
    }

    return refuse(`Unknown command: ${command}\n\n${USAGE}`);
  } finally {
    await signer?.close();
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
