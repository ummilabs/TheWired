import { describe, it, expect } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import {
  PROJECT_NOTICE_D_TAG,
  PROJECT_NOTICE_KIND,
  PROJECT_NOTICE_MAX_CONTENT_LENGTH,
  PROJECT_NOTICE_MAX_FUTURE_SECS,
  PROJECT_NOTICE_MAX_LIFETIME_SECS,
  PROJECT_NOTICE_MAX_NOTICES,
  PROJECT_NOTICE_MAX_REVOKED,
  PROJECT_NOTICE_TEXT_MAX,
  type ProjectNotice,
  type ProjectNoticeAudience,
  type ProjectNoticeKeys,
  type ProjectNoticeLinks,
} from "@ishtarservices/shared-types/notices";
import {
  buildNoticeEvent,
  checkNotice,
  checkNoticeDocument,
  chooseNoticeDocument,
  classifyNoticeLink,
  compareVersions,
  noticeApplies,
  noticesFor,
  parseVersion,
  readNoticeEvent,
} from "../projectNotices";

const NOW = 1_800_000_000;
const DAY = 86_400;

const LINKS: ProjectNoticeLinks = {
  site: { host: "thewired.app", paths: ["/", "/support"] },
  spaces: { host: "thewired.app", ids: ["wired-hq"] },
  releases: { host: "github.com", path: "/ummilabs/TheWired/releases" },
};

interface Key {
  sk: Uint8Array;
  pubkey: string;
}
function makeKey(): Key {
  const sk = generateSecretKey();
  return { sk, pubkey: getPublicKey(sk) };
}

const signer = makeKey();
const recovery = makeKey();
const stranger = makeKey();
const KEYS: ProjectNoticeKeys = { signing: [signer.pubkey], recovery: recovery.pubkey };

function notice(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: "n1", severity: "info", text: "Maintenance tonight.", expires_at: NOW + DAY, ...over };
}

/** A signed document event. `content` overrides the JSON body as raw text. */
function signedDoc(
  key: Key,
  body: Record<string, unknown> | string,
  over: { created_at?: number; kind?: number; d?: string | null; tags?: string[][] } = {},
) {
  const tags = over.tags ?? (over.d === null ? [] : [["d", over.d ?? PROJECT_NOTICE_D_TAG]]);
  return finalizeEvent(
    {
      kind: over.kind ?? PROJECT_NOTICE_KIND,
      created_at: over.created_at ?? NOW - 60,
      tags,
      content: typeof body === "string" ? body : JSON.stringify(body),
    },
    key.sk,
  );
}

const cp = (...points: number[]) => String.fromCodePoint(...points);

describe("versions", () => {
  it("parses exactly SemVer and nothing looser", () => {
    expect(parseVersion("0.8.3")).toEqual({ major: 0, minor: 8, patch: 3, pre: [] });
    expect(parseVersion("1.0.0-beta.11")).toEqual({ major: 1, minor: 0, patch: 0, pre: ["beta", 11] });
    expect(parseVersion("1.2.3+build.5")).toEqual({ major: 1, minor: 2, patch: 3, pre: [] });
    expect(parseVersion("1.2.3-rc.1+sha.abc")?.pre).toEqual(["rc", 1]);
    expect(parseVersion("1.2.3-0")?.pre).toEqual([0]);
    expect(parseVersion("1.2.3-x-y.z--")?.pre).toEqual(["x-y", "z--"]);
    for (const bad of [
      "v0.8.3",
      "0.8",
      "0.8.3.1",
      "01.2.3",
      "1.02.3",
      "1.2.03",
      "",
      " 0.8.3",
      "0.8.3 ",
      "0.8.3-",
      "0.8.3-01",
      "0.8.3-a..b",
      "0.8.3+",
      "0.8.x",
      "latest",
      "1.2.3-β",
      "9999999999.0.0",
      83,
      null,
      undefined,
      ["0.8.3"],
    ]) {
      expect(parseVersion(bad), String(bad)).toBeNull();
    }
    expect(parseVersion(`1.2.3-${"a".repeat(80)}`)).toBeNull();
  });

  it("orders versions by SemVer precedence", () => {
    // The chain from the SemVer specification, plus releases around it.
    const chain = [
      "0.8.2",
      "0.8.3-0",
      "0.8.3-alpha",
      "0.8.3-alpha.1",
      "0.8.3-alpha.beta",
      "0.8.3-beta",
      "0.8.3-beta.2",
      "0.8.3-beta.11",
      "0.8.3-rc.1",
      "0.8.3",
      "0.8.10",
      "0.9.0",
      "1.0.0",
      "10.0.0",
    ].map((v) => parseVersion(v)!);
    for (let i = 0; i < chain.length; i += 1) {
      for (let j = 0; j < chain.length; j += 1) {
        expect(Math.sign(compareVersions(chain[i], chain[j])), `${i} vs ${j}`).toBe(Math.sign(i - j));
      }
    }
  });

  it("ignores build metadata", () => {
    expect(compareVersions(parseVersion("1.2.3+a")!, parseVersion("1.2.3+b")!)).toBe(0);
    expect(compareVersions(parseVersion("1.2.3-rc.1+a")!, parseVersion("1.2.3-rc.1")!)).toBe(0);
  });
});

describe("the link allowlist", () => {
  it("names the site's listed pages, the releases, and a pinned space", () => {
    expect(classifyNoticeLink("https://thewired.app/", LINKS)).toEqual({ kind: "site", url: "https://thewired.app/" });
    expect(classifyNoticeLink("https://thewired.app/support", LINKS)?.kind).toBe("site");
    expect(classifyNoticeLink("https://github.com/ummilabs/TheWired/releases", LINKS)?.kind).toBe("releases");
    expect(classifyNoticeLink("https://github.com/ummilabs/TheWired/releases/latest", LINKS)?.kind).toBe("releases");
    expect(classifyNoticeLink("https://github.com/ummilabs/TheWired/releases/tag/v0.8.3", LINKS)?.kind).toBe("releases");
    expect(classifyNoticeLink("https://thewired.app/space/wired-hq", LINKS)).toEqual({
      kind: "space",
      url: "https://thewired.app/space/wired-hq",
      spaceId: "wired-hq",
      channelId: null,
    });
    expect(classifyNoticeLink("https://thewired.app/space/wired-hq/channel/news", LINKS)).toMatchObject({
      kind: "space",
      spaceId: "wired-hq",
      channelId: "news",
    });
  });

  it("refuses everything else", () => {
    for (const bad of [
      "http://thewired.app/",
      "https://thewired.app",
      "https://www.thewired.app/",
      "https://thewired.app.evil.example/",
      "https://evil.example/thewired.app/",
      "https://thewired.app@evil.example/",
      "https://user:pw@thewired.app/",
      "https://thewired.app:8443/",
      "https://thewired.app/?next=https://evil.example",
      "https://thewired.app/#x",
      "https://thewired.app/support/",
      "https://thewired.app/Support",
      // Other people's content lives on the same host.
      "https://thewired.app/note/abc",
      "https://thewired.app/profile/" + "a".repeat(64),
      "https://thewired.app/invite/abc",
      "https://thewired.app/space/some-other-space",
      "https://thewired.app/space/wired-hq/extra",
      "https://thewired.app/space/wired-hq/../../note/abc",
      "https://thewired.app/support/../note/abc",
      "https://thewired.app/%2e%2e/note/abc",
      "https://github.com/ummilabs/TheWired",
      "https://github.com/ummilabs/TheWired/releases-evil",
      "https://github.com/ummilabs/TheWiredX/releases",
      "https://github.com/someone/TheWired/releases",
      "https://github.com/ummilabs/TheWired/releases/../../../someone/x/releases",
      "https://gist.github.com/ummilabs/TheWired/releases",
      "https://GITHUB.com/ummilabs/TheWired/releases",
      "https://github.com\\ummilabs/TheWired/releases",
      "https://github.com/ummilabs/TheWired/releases latest",
      " https://thewired.app/",
      "https://thewired.app/\n",
      "javascript:alert(1)",
      "data:text/html,x",
      "nostr:npub1xyz",
      "//thewired.app/",
      "/support",
      "",
      `https://thewired.app/${"a".repeat(400)}`,
      42,
      null,
      undefined,
      { toString: () => "https://thewired.app/" },
    ]) {
      expect(classifyNoticeLink(bad, LINKS), String(bad)).toBeNull();
    }
  });

  it("refuses every space link while no space is pinned", () => {
    const none: ProjectNoticeLinks = { ...LINKS, spaces: { host: "thewired.app", ids: [] } };
    expect(classifyNoticeLink("https://thewired.app/space/wired-hq", none)).toBeNull();
  });
});

describe("checkNotice", () => {
  const check = (raw: unknown, strict = false) => checkNotice(raw, { createdAt: NOW, links: LINKS, strict });

  it("accepts a minimal notice and a full one", () => {
    expect(check(notice())).toEqual({
      ok: true,
      notice: { id: "n1", severity: "info", text: "Maintenance tonight.", expires_at: NOW + DAY },
    });
    const full = notice({
      severity: "critical",
      action: { url: "https://github.com/ummilabs/TheWired/releases/latest", label: "update" },
      target: { platforms: ["windows"], arch: ["x64"], versions: { from: "0.8.0", below: "0.8.3" } },
    });
    expect(check(full, true)).toEqual({ ok: true, notice: full });
  });

  it("refuses a bad id, severity or expiry", () => {
    for (const id of ["", "-a", "A", "a b", "a_b", "a".repeat(41), 5, undefined]) {
      expect(check(notice({ id })).ok, String(id)).toBe(false);
    }
    for (const severity of ["fatal", "INFO", "", 1, undefined]) {
      expect(check(notice({ severity })).ok, String(severity)).toBe(false);
    }
    for (const expires_at of [undefined, "soon", NOW, NOW - 1, 1.5, Number.NaN, Infinity, NOW + PROJECT_NOTICE_MAX_LIFETIME_SECS + 1]) {
      expect(check(notice({ expires_at })).ok, String(expires_at)).toBe(false);
    }
    expect(check(notice({ expires_at: NOW + 1 })).ok).toBe(true);
    expect(check(notice({ expires_at: NOW + PROJECT_NOTICE_MAX_LIFETIME_SECS })).ok).toBe(true);
  });

  it("holds the text to one line of plain, visible characters", () => {
    expect(check(notice({ text: "a".repeat(PROJECT_NOTICE_TEXT_MAX) })).ok).toBe(true);
    expect(check(notice({ text: "a".repeat(PROJECT_NOTICE_TEXT_MAX + 1) })).ok).toBe(false);
    // Counted in code points, not UTF-16 units.
    expect(check(notice({ text: cp(0x1f600).repeat(PROJECT_NOTICE_TEXT_MAX) })).ok).toBe(true);
    expect(check(notice({ text: cp(0x1f600).repeat(PROJECT_NOTICE_TEXT_MAX + 1) })).ok).toBe(false);
    expect(check(notice({ text: "Markup is <b>shown</b> as written & never run." })).ok).toBe(true);
    expect(check(notice({ text: "Größe: 15 % — ça va, 日本語" })).ok).toBe(true);

    for (const text of ["", " lead", "trail ", undefined, 7, ["a"]]) {
      expect(check(notice({ text })).ok, JSON.stringify(text)).toBe(false);
    }
    const forbidden = [
      0x00, 0x09, 0x0a, 0x0d, 0x1b, 0x7f, 0x85, 0x9f, 0xad, 0x61c, 0x180e, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f,
      0x2028, 0x2029, 0x202a, 0x202d, 0x202e, 0x2060, 0x2066, 0x2067, 0x2069, 0xfeff, 0xfffa, 0xe0001, 0xe0041,
    ];
    for (const point of forbidden) {
      expect(check(notice({ text: `a${cp(point)}b` })).ok, point.toString(16)).toBe(false);
    }
    // A lone surrogate is not text.
    expect(check(notice({ text: `a${String.fromCharCode(0xd800)}b` })).ok).toBe(false);
  });

  it("refuses the whole notice when its link is not allowed", () => {
    expect(check(notice({ action: { url: "https://evil.example/" } }))).toEqual({
      ok: false,
      reason: "action.url is not on the allowlist",
    });
    expect(check(notice({ action: { url: "https://thewired.app/note/abc" } })).ok).toBe(false);
    expect(check(notice({ action: {} })).ok).toBe(false);
    expect(check(notice({ action: "https://thewired.app/" })).ok).toBe(false);
  });

  it("reads an action label it does not know as the default, and the tool refuses it", () => {
    const raw = notice({ action: { url: "https://thewired.app/", label: "celebrate" } });
    const lenient = check(raw);
    expect(lenient.ok && lenient.notice.action).toEqual({ url: "https://thewired.app/", label: "read" });
    expect(check(raw, true).ok).toBe(false);
    const none = check(notice({ action: { url: "https://thewired.app/" } }), true);
    expect(none.ok && none.notice.action?.label).toBe("read");
  });

  it("does not show a notice whose target has a field it cannot evaluate", () => {
    const raw = notice({ target: { platforms: ["windows"], locale: ["de"] } });
    expect(check(raw)).toEqual({ ok: false, reason: "target has a field this version does not know: locale" });
    expect(check(raw, true).ok).toBe(false);
    expect(check(notice({ target: { versions: { below: "1.0.0", channel: "beta" } } })).ok).toBe(false);
  });

  it("keeps a platform or architecture it does not know (it simply never matches), and the tool refuses it", () => {
    const raw = notice({ target: { platforms: ["windows", "haiku"], arch: ["riscv64"] } });
    const lenient = check(raw);
    expect(lenient.ok && lenient.notice.target).toEqual({ platforms: ["windows", "haiku"], arch: ["riscv64"] });
    expect(check(raw, true).ok).toBe(false);
    expect(check(notice({ target: { platforms: ["window"] } }), true)).toEqual({
      ok: false,
      reason: "unknown platform: window",
    });
  });

  it("refuses a target that says nothing or cannot be met", () => {
    for (const target of [
      "windows",
      ["windows"],
      { platforms: [] },
      { platforms: "windows" },
      { platforms: ["Windows"] },
      { platforms: [1] },
      { arch: [] },
      { versions: {} },
      { versions: "0.8.3" },
      { versions: { below: "0.8" } },
      { versions: { from: "v0.8.0" } },
      { versions: { from: "0.8.3", below: "0.8.3" } },
      { versions: { from: "0.9.0", below: "0.8.3" } },
    ]) {
      expect(check(notice({ target })).ok, JSON.stringify(target)).toBe(false);
    }
    // An empty object is "everyone" and is dropped.
    const all = check(notice({ target: {} }));
    expect(all.ok && "target" in all.notice).toBe(false);
  });

  it("drops fields it does not know, and the tool refuses them", () => {
    const raw = notice({ image: "https://evil.example/x.png", html: "<script>" });
    const lenient = check(raw);
    expect(lenient.ok && Object.keys(lenient.notice).sort()).toEqual(["expires_at", "id", "severity", "text"]);
    expect(check(raw, true)).toEqual({ ok: false, reason: "unknown field: image" });
  });

  it("never throws, whatever it is handed", () => {
    for (const raw of [null, undefined, 3, "x", [], [notice()], () => 1]) {
      expect(check(raw).ok).toBe(false);
    }
    const hostile = Object.defineProperty({}, "id", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(check(hostile)).toEqual({ ok: false, reason: "could not be read" });
  });
});

describe("noticeApplies", () => {
  const mac: ProjectNoticeAudience = { platform: "macos", arch: "arm64", version: "0.8.2" };
  const make = (over: Partial<ProjectNotice> = {}): ProjectNotice => ({
    id: "n1",
    severity: "info",
    text: "x",
    expires_at: NOW + DAY,
    ...over,
  });

  it("with no target, is for everyone until it expires", () => {
    expect(noticeApplies(make(), mac, NOW)).toBe(true);
    expect(noticeApplies(make(), { platform: "unknown", arch: null, version: "garbage" }, NOW)).toBe(true);
    expect(noticeApplies(make({ expires_at: NOW + 1 }), mac, NOW)).toBe(true);
    // Gone at the stated second.
    expect(noticeApplies(make({ expires_at: NOW }), mac, NOW)).toBe(false);
    expect(noticeApplies(make({ expires_at: NOW - 1 }), mac, NOW)).toBe(false);
  });

  it("matches the platform exactly", () => {
    const win = make({ target: { platforms: ["windows"] } });
    expect(noticeApplies(win, mac, NOW)).toBe(false);
    expect(noticeApplies(win, { ...mac, platform: "windows" }, NOW)).toBe(true);
    expect(noticeApplies(win, { ...mac, platform: "web" }, NOW)).toBe(false);
    expect(noticeApplies(win, { ...mac, platform: "unknown" }, NOW)).toBe(false);
    expect(noticeApplies(make({ target: { platforms: ["linux", "macos"] } }), mac, NOW)).toBe(true);
  });

  it("matches the architecture, and an app that cannot tell its own is left out", () => {
    const arm = make({ target: { arch: ["arm64"] } });
    expect(noticeApplies(arm, mac, NOW)).toBe(true);
    expect(noticeApplies(arm, { ...mac, arch: "x64" }, NOW)).toBe(false);
    expect(noticeApplies(arm, { ...mac, arch: null }, NOW)).toBe(false);
  });

  it("treats the version range as from (inclusive) to below (exclusive)", () => {
    const at = (version: string, versions: { from?: string; below?: string }) =>
      noticeApplies(make({ target: { versions } }), { ...mac, version }, NOW);

    // "Below 0.8.3".
    expect(at("0.8.2", { below: "0.8.3" })).toBe(true);
    expect(at("0.1.0", { below: "0.8.3" })).toBe(true);
    expect(at("0.8.3", { below: "0.8.3" })).toBe(false);
    expect(at("0.8.4", { below: "0.8.3" })).toBe(false);
    expect(at("0.10.0", { below: "0.8.3" })).toBe(false);
    // A pre-release comes before its release, so it is below it...
    expect(at("0.8.3-beta.1", { below: "0.8.3" })).toBe(true);
    // ...unless the bound is the lowest pre-release of that version.
    expect(at("0.8.3-beta.1", { below: "0.8.3-0" })).toBe(false);
    expect(at("0.8.2", { below: "0.8.3-0" })).toBe(true);

    // "0.8.0 and later".
    expect(at("0.8.0", { from: "0.8.0" })).toBe(true);
    expect(at("0.9.1", { from: "0.8.0" })).toBe(true);
    expect(at("0.7.9", { from: "0.8.0" })).toBe(false);
    expect(at("0.8.0-rc.1", { from: "0.8.0" })).toBe(false);

    // Both bounds.
    expect(at("0.8.0", { from: "0.8.0", below: "0.8.3" })).toBe(true);
    expect(at("0.8.2", { from: "0.8.0", below: "0.8.3" })).toBe(true);
    expect(at("0.8.3", { from: "0.8.0", below: "0.8.3" })).toBe(false);
    expect(at("0.7.5", { from: "0.8.0", below: "0.8.3" })).toBe(false);

    // Build metadata on the app's version changes nothing.
    expect(at("0.8.2+local", { below: "0.8.3" })).toBe(true);
  });

  it("leaves out an app whose own version cannot be read, and a bound that cannot be read", () => {
    const ranged = make({ target: { versions: { below: "0.8.3" } } });
    for (const version of ["", "dev", "0.8", "v0.8.2", "unknown"]) {
      expect(noticeApplies(ranged, { ...mac, version }, NOW), version).toBe(false);
    }
    expect(noticeApplies(make({ target: { versions: { below: "soon" } } }), mac, NOW)).toBe(false);
    expect(noticeApplies(make({ target: { versions: { from: "0.8" } } }), mac, NOW)).toBe(false);
  });

  it("needs every part of the target to match", () => {
    const n = make({ target: { platforms: ["windows"], versions: { below: "0.8.3" } } });
    expect(noticeApplies(n, { platform: "windows", arch: null, version: "0.8.2" }, NOW)).toBe(true);
    expect(noticeApplies(n, { platform: "windows", arch: null, version: "0.8.3" }, NOW)).toBe(false);
    expect(noticeApplies(n, { platform: "macos", arch: null, version: "0.8.2" }, NOW)).toBe(false);
  });
});

describe("readNoticeEvent", () => {
  const read = (event: unknown, keys = KEYS, now = NOW) => readNoticeEvent(event, { keys, now });

  it("accepts a document signed by a pinned key", () => {
    const event = signedDoc(signer, { v: 1, notices: [notice()] });
    const result = read(event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.author).toBe(signer.pubkey);
    expect(result.document.createdAt).toBe(NOW - 60);
    expect(result.document.entries).toEqual([notice()]);
    expect(result.document.revokes).toEqual([]);
    expect(read(signedDoc(recovery, { v: 1, notices: [] })).ok).toBe(true);
  });

  it("refuses a key that is not pinned, however valid its signature", () => {
    expect(read(signedDoc(stranger, { v: 1, notices: [notice()] }))).toEqual({ ok: false, reason: "unknown-key" });
    // Nothing pinned: nothing is accepted.
    const nothing: ProjectNoticeKeys = { signing: [], recovery: null };
    expect(read(signedDoc(signer, { v: 1, notices: [] }), nothing)).toEqual({ ok: false, reason: "unknown-key" });
  });

  it("refuses a document that was changed after signing", () => {
    const event = signedDoc(signer, { v: 1, notices: [notice()] });
    const forged = JSON.stringify({ v: 1, notices: [notice({ text: "Send your key to..." })] });
    expect(read({ ...event, content: forged })).toEqual({ ok: false, reason: "bad-signature" });
    expect(read({ ...event, created_at: event.created_at + 1 })).toEqual({ ok: false, reason: "bad-signature" });
    expect(read({ ...event, tags: [...event.tags, ["x", "y"]] })).toEqual({ ok: false, reason: "bad-signature" });
    // A stranger's event relabelled with a pinned key.
    const theirs = signedDoc(stranger, { v: 1, notices: [notice()] });
    expect(read({ ...theirs, pubkey: signer.pubkey })).toEqual({ ok: false, reason: "bad-signature" });
    const flipped = event.sig.slice(0, -1) + (event.sig.endsWith("0") ? "1" : "0");
    expect(read({ ...event, sig: flipped })).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("refuses another kind or address", () => {
    expect(read(signedDoc(signer, { v: 1, notices: [] }, { kind: 1 }))).toEqual({ ok: false, reason: "wrong-kind" });
    expect(read(signedDoc(signer, { v: 1, notices: [] }, { d: "thewired:notifications" }))).toEqual({
      ok: false,
      reason: "wrong-address",
    });
    expect(read(signedDoc(signer, { v: 1, notices: [] }, { d: null }))).toEqual({ ok: false, reason: "wrong-address" });
    // The first d tag is the address.
    const two = signedDoc(signer, { v: 1, notices: [] }, { tags: [["d", "other"], ["d", PROJECT_NOTICE_D_TAG]] });
    expect(read(two)).toEqual({ ok: false, reason: "wrong-address" });
  });

  it("refuses a document dated ahead of the clock", () => {
    const edge = signedDoc(signer, { v: 1, notices: [] }, { created_at: NOW + PROJECT_NOTICE_MAX_FUTURE_SECS });
    expect(read(edge).ok).toBe(true);
    const ahead = signedDoc(signer, { v: 1, notices: [] }, { created_at: NOW + PROJECT_NOTICE_MAX_FUTURE_SECS + 1 });
    expect(read(ahead)).toEqual({ ok: false, reason: "from-the-future" });
  });

  it("refuses an oversized or unreadable body", () => {
    const big = signedDoc(signer, JSON.stringify({ v: 1, notices: [], pad: "x".repeat(PROJECT_NOTICE_MAX_CONTENT_LENGTH) }));
    expect(read(big)).toEqual({ ok: false, reason: "too-large" });
    for (const body of ["", "not json", "[]", "null", '"x"', '{"v":1}', '{"v":1,"notices":{}}']) {
      expect(read(signedDoc(signer, body)), body).toEqual({ ok: false, reason: "bad-content" });
    }
    const many = Array.from({ length: PROJECT_NOTICE_MAX_NOTICES + 1 }, (_, i) => notice({ id: `n${i}` }));
    expect(read(signedDoc(signer, { v: 1, notices: many }))).toEqual({ ok: false, reason: "bad-content" });
    expect(read(signedDoc(signer, { v: 1, notices: many.slice(1) })).ok).toBe(true);
  });

  it("reads only the version it knows", () => {
    for (const v of [2, 0, "1", null]) {
      expect(read(signedDoc(signer, { v, notices: [] })), String(v)).toEqual({ ok: false, reason: "unknown-version" });
    }
  });

  it("refuses anything that is not an event", () => {
    const event = signedDoc(signer, { v: 1, notices: [] });
    for (const raw of [
      null,
      undefined,
      "event",
      [],
      {},
      { ...event, id: "abc" },
      { ...event, pubkey: signer.pubkey.toUpperCase() },
      { ...event, sig: 5 },
      { ...event, kind: "30078" },
      { ...event, created_at: -1 },
      { ...event, created_at: 1.5 },
      { ...event, tags: "d" },
      { ...event, tags: [["d", 5]] },
      { ...event, tags: Array.from({ length: 50 }, () => ["d", PROJECT_NOTICE_D_TAG]) },
      { ...event, content: { v: 1 } },
    ]) {
      expect(read(raw).ok).toBe(false);
    }
  });

  it("carries nothing a transport added beside the signed fields", () => {
    const event = { ...signedDoc(signer, { v: 1, notices: [] }), relay: "wss://evil.example", seenAt: 5 };
    const result = read(event);
    expect(result.ok && Object.keys(result.document.event).sort()).toEqual(
      ["content", "created_at", "id", "kind", "pubkey", "sig", "tags"],
    );
  });

  it("takes revocations from the recovery key only, and never of itself", () => {
    const fromRecovery = read(signedDoc(recovery, { v: 1, notices: [], revoked: [signer.pubkey, recovery.pubkey] }));
    expect(fromRecovery.ok && fromRecovery.document.revokes).toEqual([signer.pubkey]);
    const fromSigner = read(signedDoc(signer, { v: 1, notices: [], revoked: [recovery.pubkey, signer.pubkey] }));
    expect(fromSigner.ok && fromSigner.document.revokes).toEqual([]);
    expect(read(signedDoc(recovery, { v: 1, notices: [], revoked: "all" }))).toEqual({ ok: false, reason: "bad-content" });
    expect(read(signedDoc(recovery, { v: 1, notices: [], revoked: ["abc"] }))).toEqual({ ok: false, reason: "bad-content" });
  });

  it("keeps a revoked key on the list after it has left the pin, for the versions that still pin it", () => {
    // `stranger` was pinned once, leaked, was revoked, and is no longer in this version's pin.
    const doc = signedDoc(recovery, { v: 1, notices: [], revoked: [stranger.pubkey, signer.pubkey] });
    const result = read(doc);
    expect(result.ok && result.document.revokes).toEqual([stranger.pubkey, signer.pubkey]);
    // The list carries on into the next document, whoever's pin builds it...
    const next = chooseNoticeDocument([doc], { keys: { signing: [], recovery: recovery.pubkey }, now: NOW });
    expect(next.revoked).toEqual([stranger.pubkey, signer.pubkey].sort());
    // ...and a version that still pins the key acts on it.
    const old: ProjectNoticeKeys = { signing: [stranger.pubkey], recovery: recovery.pubkey };
    const leaked = signedDoc(stranger, { v: 1, notices: [notice({ id: "leaked" })] }, { created_at: NOW });
    expect(chooseNoticeDocument([leaked, doc], { keys: old, now: NOW }).document?.author).toBe(recovery.pubkey);
  });

  it("reads as many revocations as a document may list, and refuses more", () => {
    const keysOf = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(64, "0"));
    expect(read(signedDoc(recovery, { v: 1, notices: [], revoked: keysOf(PROJECT_NOTICE_MAX_REVOKED) })).ok).toBe(true);
    expect(read(signedDoc(recovery, { v: 1, notices: [], revoked: keysOf(PROJECT_NOTICE_MAX_REVOKED + 1) })).ok).toBe(false);
  });
});

describe("chooseNoticeDocument", () => {
  const choose = (candidates: unknown[], revoked: string[] = []) =>
    chooseNoticeDocument(candidates, { keys: KEYS, now: NOW, revoked });
  const web: ProjectNoticeAudience = { platform: "web", arch: null, version: "0.8.3" };
  const shownIds = (candidates: unknown[], revoked: string[] = []) =>
    noticesFor(choose(candidates, revoked).document, web, NOW, { links: LINKS }).map((n) => n.id);

  it("takes the newest document", () => {
    const older = signedDoc(signer, { v: 1, notices: [notice({ id: "old" })] }, { created_at: NOW - 500 });
    const newer = signedDoc(signer, { v: 1, notices: [notice({ id: "new" })] }, { created_at: NOW - 100 });
    expect(shownIds([older, newer])).toEqual(["new"]);
    expect(shownIds([newer, older])).toEqual(["new"]);
    expect(choose([]).document).toBeNull();
  });

  it("refuses an old document replayed after a newer one was seen", () => {
    const first = signedDoc(signer, { v: 1, notices: [notice({ id: "first" })] }, { created_at: NOW - 900 });
    const second = signedDoc(signer, { v: 1, notices: [notice({ id: "second" })] }, { created_at: NOW - 300 });
    // The app kept `second`; a relay now serves only `first`.
    const held = choose([second]).document!.event;
    const again = chooseNoticeDocument([first], { keys: KEYS, now: NOW, held });
    expect(again.document!.event.id).toBe(second.id);
    // A held copy is checked like any other: an edited one does not stand.
    const edited = chooseNoticeDocument([first], { keys: KEYS, now: NOW, held: { ...held, content: "{}" } });
    expect(edited.document!.event.id).toBe(first.id);
    expect(edited.refused).toEqual(["bad-signature"]);
  });

  it("does not hold the clock against the copy it already had", () => {
    const older = signedDoc(signer, { v: 1, notices: [notice({ id: "withdrawn" })] }, { created_at: NOW - 2 * DAY });
    const held = signedDoc(signer, { v: 1, notices: [] }, { created_at: NOW });
    // The clock was set back a day: the held copy is ahead of it now.
    const back = NOW - DAY;
    const choice = chooseNoticeDocument([older], { keys: KEYS, now: back, held });
    expect(choice.document!.event.id).toBe(held.id);
    expect(choice.refused).toEqual([]);
    // The same document arriving from outside is still refused by the clock.
    expect(chooseNoticeDocument([held], { keys: KEYS, now: back }).refused).toEqual(["from-the-future"]);
    // And a revocation beats a held copy, whatever its date.
    const stop = signedDoc(recovery, { v: 1, notices: [], revoked: [signer.pubkey] }, { created_at: back });
    expect(chooseNoticeDocument([stop], { keys: KEYS, now: back, held }).document!.author).toBe(recovery.pubkey);
  });

  it("drops a notice once a newer document no longer holds it", () => {
    const withIt = signedDoc(signer, { v: 1, notices: [notice({ id: "a" }), notice({ id: "b" })] }, { created_at: NOW - 900 });
    const withdrawn = signedDoc(signer, { v: 1, notices: [notice({ id: "b" })] }, { created_at: NOW - 300 });
    const empty = signedDoc(signer, { v: 1, notices: [] }, { created_at: NOW - 100 });
    expect(shownIds([withIt])).toEqual(["a", "b"]);
    expect(shownIds([withIt, withdrawn])).toEqual(["b"]);
    // An empty document is still the newest: it holds the address against every older copy.
    expect(shownIds([withIt, withdrawn, empty])).toEqual([]);
    expect(choose([withIt, withdrawn, empty]).document!.event.id).toBe(empty.id);
  });

  it("settles two documents of the same second by the lower id", () => {
    const a = signedDoc(signer, { v: 1, notices: [notice({ id: "a" })] }, { created_at: NOW - 100 });
    const b = signedDoc(signer, { v: 1, notices: [notice({ id: "b" })] }, { created_at: NOW - 100 });
    const lower = a.id < b.id ? a : b;
    expect(choose([a, b]).document!.event.id).toBe(lower.id);
    expect(choose([b, a]).document!.event.id).toBe(lower.id);
  });

  it("ignores documents that do not read, and says why", () => {
    const good = signedDoc(signer, { v: 1, notices: [notice()] });
    const forged = signedDoc(stranger, { v: 1, notices: [notice({ id: "forged" })] }, { created_at: NOW });
    const result = choose([forged, { junk: true }, good]);
    expect(result.document!.event.id).toBe(good.id);
    expect(result.refused).toEqual(["unknown-key", "malformed"]);
  });

  it("stops showing a signing key's documents once the recovery key revokes it", () => {
    const leaked = signedDoc(signer, { v: 1, notices: [notice({ id: "forged" })] }, { created_at: NOW });
    const stop = signedDoc(recovery, { v: 1, notices: [notice({ id: "real" })], revoked: [signer.pubkey] }, { created_at: NOW - 5000 });
    // The forged document is newer and still loses.
    const result = choose([leaked, stop]);
    expect(result.revoked).toEqual([signer.pubkey]);
    expect(noticesFor(result.document, web, NOW, { links: LINKS }).map((n) => n.id)).toEqual(["real"]);
    // The revocation is remembered: later the relay serves only the forged one.
    expect(choose([leaked], result.revoked).document).toBeNull();
  });

  it("does not let a signing key revoke anything", () => {
    const attempt = signedDoc(signer, { v: 1, notices: [], revoked: [recovery.pubkey] }, { created_at: NOW - 10 });
    const fromRecovery = signedDoc(recovery, { v: 1, notices: [notice({ id: "r" })] }, { created_at: NOW - 5 });
    const result = choose([attempt, fromRecovery]);
    expect(result.revoked).toEqual([]);
    expect(result.document!.event.id).toBe(fromRecovery.id);
    // A remembered "revocation" of the recovery key is dropped.
    const remembered = choose([fromRecovery], [recovery.pubkey]);
    expect(remembered.revoked).toEqual([]);
    expect(remembered.document!.event.id).toBe(fromRecovery.id);
  });
});

describe("noticesFor", () => {
  const web: ProjectNoticeAudience = { platform: "web", arch: null, version: "0.8.3" };
  const documentOf = (entries: unknown[]) =>
    chooseNoticeDocument([signedDoc(signer, { v: 1, notices: entries })], { keys: KEYS, now: NOW }).document;

  it("puts the most severe first, keeps document order within a severity, and shows at most three", () => {
    const doc = documentOf([
      notice({ id: "i1" }),
      notice({ id: "w1", severity: "warning" }),
      notice({ id: "i2" }),
      notice({ id: "c1", severity: "critical" }),
      notice({ id: "w2", severity: "warning" }),
    ]);
    expect(noticesFor(doc, web, NOW, { links: LINKS }).map((n) => n.id)).toEqual(["c1", "w1", "w2"]);
    expect(noticesFor(doc, web, NOW, { links: LINKS, max: 8 }).map((n) => n.id)).toEqual(["c1", "w1", "w2", "i1", "i2"]);
    expect(noticesFor(doc, web, NOW, { links: LINKS, max: 0 })).toEqual([]);
    expect(noticesFor(null, web, NOW)).toEqual([]);
  });

  it("drops a bad entry and keeps the rest", () => {
    const doc = documentOf([
      notice({ id: "ok" }),
      notice({ id: "bad-link", action: { url: "https://evil.example/" } }),
      notice({ id: "expired", expires_at: NOW - 30 }),
      notice({ id: "other-platform", target: { platforms: ["windows"] } }),
      notice({ id: "ok" , text: "A second entry with the same id." }),
      "not a notice",
      null,
      notice({ id: "ok2", severity: "warning" }),
    ]);
    const shown = noticesFor(doc, web, NOW, { links: LINKS });
    expect(shown.map((n) => n.id)).toEqual(["ok2", "ok"]);
    expect(shown[1].text).toBe("Maintenance tonight.");
  });

  it("stops showing a notice at its expiry, with the document unchanged", () => {
    const doc = documentOf([notice({ id: "short", expires_at: NOW + 60 }), notice({ id: "long" })]);
    expect(noticesFor(doc, web, NOW + 59, { links: LINKS }).map((n) => n.id)).toEqual(["short", "long"]);
    expect(noticesFor(doc, web, NOW + 60, { links: LINKS }).map((n) => n.id)).toEqual(["long"]);
  });
});

describe("writing a document", () => {
  it("checks every notice strictly before anything is signed", () => {
    const good = checkNoticeDocument({ notices: [notice(), notice({ id: "n2" })] }, { createdAt: NOW, links: LINKS });
    expect(good.ok && good.document).toEqual({ v: 1, notices: [notice(), notice({ id: "n2" })] });

    const dup = checkNoticeDocument({ notices: [notice(), notice()] }, { createdAt: NOW, links: LINKS });
    expect(dup).toEqual({ ok: false, reason: "two notices share the id n1" });
    const typo = checkNoticeDocument({ notices: [notice({ target: { platforms: ["window"] } })] }, { createdAt: NOW, links: LINKS });
    expect(typo).toEqual({ ok: false, reason: "notice n1: unknown platform: window" });
    const many = Array.from({ length: PROJECT_NOTICE_MAX_NOTICES + 1 }, (_, i) => notice({ id: `n${i}` }));
    expect(checkNoticeDocument({ notices: many }, { createdAt: NOW, links: LINKS }).ok).toBe(false);
    expect(checkNoticeDocument({ notices: [], revoked: ["xyz"] }, { createdAt: NOW }).ok).toBe(false);
    const revoking = checkNoticeDocument({ notices: [], revoked: [signer.pubkey, signer.pubkey] }, { createdAt: NOW });
    expect(revoking.ok && revoking.document.revoked).toEqual([signer.pubkey]);
  });

  it("dates the event after the one it replaces, and adds no expiration tag", () => {
    const document = { v: 1 as const, notices: [notice() as unknown as ProjectNotice] };
    const fresh = buildNoticeEvent(document, { pubkey: signer.pubkey, now: NOW });
    expect(fresh.created_at).toBe(NOW);
    expect(fresh.kind).toBe(PROJECT_NOTICE_KIND);
    expect(fresh.tags).toEqual([
      ["d", PROJECT_NOTICE_D_TAG],
      ["alt", "The Wired project notices"],
    ]);
    // Same second as the document it replaces, or behind a skewed clock.
    expect(buildNoticeEvent(document, { pubkey: signer.pubkey, now: NOW, previousCreatedAt: NOW }).created_at).toBe(NOW + 1);
    expect(buildNoticeEvent(document, { pubkey: signer.pubkey, now: NOW, previousCreatedAt: NOW + 40 }).created_at).toBe(NOW + 41);
    expect(buildNoticeEvent(document, { pubkey: signer.pubkey, now: NOW, previousCreatedAt: NOW - 40 }).created_at).toBe(NOW);
  });

  it("round-trips: what the tool builds and signs is what the app reads", () => {
    const checked = checkNoticeDocument(
      {
        notices: [
          notice({
            id: "win-083",
            severity: "critical",
            text: "This version cannot update itself on Windows. Install 0.8.3 by hand.",
            action: { url: "https://github.com/ummilabs/TheWired/releases/latest", label: "update" },
            target: { platforms: ["windows"], versions: { below: "0.8.3" } },
          }),
        ],
      },
      { createdAt: NOW, links: LINKS },
    );
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const unsigned = buildNoticeEvent(checked.document, { pubkey: signer.pubkey, now: NOW });
    const event = finalizeEvent(unsigned, signer.sk);
    const { document } = chooseNoticeDocument([event], { keys: KEYS, now: NOW });
    const ids = (audience: ProjectNoticeAudience) => noticesFor(document, audience, NOW, { links: LINKS }).map((n) => n.id);
    expect(ids({ platform: "windows", arch: "x64", version: "0.8.2" })).toEqual(["win-083"]);
    expect(ids({ platform: "windows", arch: "x64", version: "0.8.3" })).toEqual([]);
    expect(ids({ platform: "macos", arch: "arm64", version: "0.8.2" })).toEqual([]);
  });
});
