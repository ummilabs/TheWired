// Project notices: what the sending tool needs beyond the shared contract
// (docs/PROJECT_NOTICES.md). Pure, like the contract: the tool does the
// asking, signing and sending; everything it decides is decided here, where
// it is tested.
//
// Not part of the package's exports: only `tools/project-notices.ts` uses it.

import {
  PROJECT_NOTICE_MAX_LIFETIME_SECS,
  PROJECT_NOTICE_MAX_SHOWN,
  type ProjectNotice,
  type ProjectNoticeArch,
  type ProjectNoticeAudience,
  type ProjectNoticeLinks,
  type ProjectNoticePlatform,
} from "@ishtarservices/shared-types/notices";
import { checkNotice, compareVersions, noticeApplies, parseVersion, type ReadNoticeDocument } from "./projectNotices";

const SEVERITY_RANK: Record<string, number> = { critical: 0, warning: 1, info: 2 };

/** `90m`, `36h`, `14d` → seconds. Null for anything else, zero included. */
export function parseLifetime(text: string): number | null {
  const m = /^([1-9]\d{0,4})([mhd])$/.exec(text);
  if (!m) return null;
  const unit = m[2] === "m" ? 60 : m[2] === "h" ? 3600 : 86_400;
  return Number(m[1]) * unit;
}

export interface NoticeDraftInput {
  id: string;
  severity: string;
  text: string;
  /** How long the notice lives from now: `14d`, `36h`, `90m`. */
  lifetime: string;
  actionUrl?: string;
  actionLabel?: string;
  platforms?: string[];
  arch?: string[];
  from?: string;
  below?: string;
}

export type NoticeDraft = { ok: true; notice: ProjectNotice } | { ok: false; reason: string };

/**
 * A notice from what the person typed, checked the strict way. `now` is also
 * the earliest date its document can get, so a notice that passes here passes
 * again when it is signed.
 */
export function draftNotice(input: NoticeDraftInput, now: number, links?: ProjectNoticeLinks): NoticeDraft {
  const lifetime = parseLifetime(input.lifetime);
  if (lifetime === null) return { ok: false, reason: "the lifetime must look like 90m, 36h or 14d" };
  if (lifetime > PROJECT_NOTICE_MAX_LIFETIME_SECS) return { ok: false, reason: "a notice lives 90 days at most" };

  const raw: Record<string, unknown> = {
    id: input.id,
    severity: input.severity,
    text: input.text,
    expires_at: now + lifetime,
  };
  if (input.actionUrl !== undefined) {
    raw.action = input.actionLabel === undefined ? { url: input.actionUrl } : { url: input.actionUrl, label: input.actionLabel };
  } else if (input.actionLabel !== undefined) {
    return { ok: false, reason: "an action label needs an action link" };
  }
  const target: Record<string, unknown> = {};
  if (input.platforms) target.platforms = input.platforms;
  if (input.arch) target.arch = input.arch;
  if (input.from !== undefined || input.below !== undefined) {
    target.versions = {
      ...(input.from !== undefined ? { from: input.from } : {}),
      ...(input.below !== undefined ? { below: input.below } : {}),
    };
  }
  if (Object.keys(target).length > 0) raw.target = target;

  const checked = checkNotice(raw, { createdAt: now, links, strict: true });
  return checked.ok ? { ok: true, notice: checked.notice } : { ok: false, reason: checked.reason };
}

// ── Who sees it ──────────────────────────────────────────────────────────────

export interface AudienceColumn {
  platform: ProjectNoticePlatform;
  arch: ProjectNoticeArch | null;
  label: string;
}

/** Every app a notice can be matched against. The web app has no architecture. */
export const AUDIENCE_COLUMNS: readonly AudienceColumn[] = [
  { platform: "windows", arch: "x64", label: "Windows x64" },
  { platform: "windows", arch: "arm64", label: "Windows arm64" },
  { platform: "macos", arch: "x64", label: "macOS x64" },
  { platform: "macos", arch: "arm64", label: "macOS arm64" },
  { platform: "linux", arch: "x64", label: "Linux x64" },
  { platform: "linux", arch: "arm64", label: "Linux arm64" },
  { platform: "web", arch: null, label: "Web" },
];

export interface AudienceRow {
  version: string;
  /** One answer per `AUDIENCE_COLUMNS` entry, in that order. */
  sees: boolean[];
}

/**
 * For each version, which apps show the notice at `now`. Answered by the same
 * `noticeApplies` the app runs, so the table cannot disagree with the app.
 */
export function audienceMatrix(notice: ProjectNotice, versions: readonly string[], now: number): AudienceRow[] {
  return versions.map((version) => ({
    version,
    sees: AUDIENCE_COLUMNS.map(({ platform, arch }) => noticeApplies(notice, { platform, arch, version }, now)),
  }));
}

/** The target in words, for the preview. */
export function describeTarget(notice: ProjectNotice): string {
  const target = notice.target;
  if (!target) return "every platform, every architecture, every version";
  const parts: string[] = [];
  parts.push(target.platforms ? `platforms: ${target.platforms.join(", ")}` : "every platform");
  parts.push(target.arch ? `architectures: ${target.arch.join(", ")} (never the web app, which has none)` : "every architecture");
  if (target.versions) {
    const { from, below } = target.versions;
    if (from !== undefined && below !== undefined) parts.push(`versions from ${from} up to, not including, ${below}`);
    else if (from !== undefined) parts.push(`versions from ${from} on`);
    else parts.push(`versions before ${below}`);
  } else {
    parts.push("every version");
  }
  return parts.join("; ");
}

/** Sort versions oldest first; drop what is not a version, and duplicates. */
export function sortVersions(versions: readonly string[]): string[] {
  const seen = new Set<string>();
  const parsed = [];
  for (const text of versions) {
    const version = parseVersion(text);
    if (!version || seen.has(text)) continue;
    seen.add(text);
    parsed.push({ text, version });
  }
  return parsed.sort((a, b) => compareVersions(a.version, b.version)).map((entry) => entry.text);
}

export interface Crowding {
  audience: ProjectNoticeAudience;
  label: string;
  /** Ids that apply but fall off the end: an app shows the first few only. */
  cut: string[];
}

/**
 * Apps for which more notices apply than one app shows. The ones cut are the
 * least severe, last in the document: worth knowing before publishing.
 */
export function crowdedAudiences(notices: readonly ProjectNotice[], versions: readonly string[], now: number): Crowding[] {
  const out: Crowding[] = [];
  for (const version of versions) {
    for (const column of AUDIENCE_COLUMNS) {
      const audience: ProjectNoticeAudience = { platform: column.platform, arch: column.arch, version };
      const applying = notices
        .map((notice, index) => ({ notice, index }))
        .filter(({ notice }) => noticeApplies(notice, audience, now))
        .sort((a, b) => SEVERITY_RANK[a.notice.severity] - SEVERITY_RANK[b.notice.severity] || a.index - b.index);
      if (applying.length > PROJECT_NOTICE_MAX_SHOWN) {
        out.push({
          audience,
          label: `${column.label} ${version}`,
          cut: applying.slice(PROJECT_NOTICE_MAX_SHOWN).map(({ notice }) => notice.id),
        });
      }
    }
  }
  return out;
}

// ── Changing the document ────────────────────────────────────────────────────

export interface NoticeListChange {
  notices: ProjectNotice[];
  /** Ids left out because they had expired anyway. */
  expired: string[];
}

function withoutExpired(notices: readonly ProjectNotice[], now: number): NoticeListChange {
  const kept: ProjectNotice[] = [];
  const expired: string[] = [];
  for (const notice of notices) {
    if (notice.expires_at > now) kept.push(notice);
    else expired.push(notice.id);
  }
  return { notices: kept, expired };
}

/**
 * The current list with `notice` in it: in place of the one with the same id,
 * or at the end. Notices that have expired are left out on the way, since the
 * new document could not carry them (its date is past their expiry).
 */
export function putNotice(
  current: readonly ProjectNotice[],
  notice: ProjectNotice,
  now: number,
): NoticeListChange & { replaced: boolean } {
  const live = withoutExpired(current, now);
  const index = live.notices.findIndex((entry) => entry.id === notice.id);
  const replaced = index >= 0;
  if (replaced) live.notices[index] = notice;
  else live.notices.push(notice);
  return { ...live, expired: live.expired.filter((id) => id !== notice.id), replaced };
}

/**
 * Of a list, only the notices named (and not expired): what a revocation
 * carries over. Nothing is carried unless it is named, because the list a
 * revocation starts from can be an old one, with notices that were withdrawn
 * since by the very key being revoked.
 */
export function keepNotices(
  current: readonly ProjectNotice[],
  ids: readonly string[],
  now: number,
): NoticeListChange & { left: ProjectNotice[]; missing: string[] } {
  const live = withoutExpired(current, now);
  return {
    notices: live.notices.filter((entry) => ids.includes(entry.id)),
    expired: live.expired,
    left: live.notices.filter((entry) => !ids.includes(entry.id)),
    missing: ids.filter((id) => !live.notices.some((entry) => entry.id === id)),
  };
}

/** The current list without `id` (and without what has expired). */
export function removeNotice(
  current: readonly ProjectNotice[],
  id: string,
  now: number,
): NoticeListChange & { found: boolean } {
  const found = current.some((entry) => entry.id === id);
  const live = withoutExpired(
    current.filter((entry) => entry.id !== id),
    now,
  );
  return { ...live, found };
}

// ── Documents at hand ────────────────────────────────────────────────────────

/**
 * The date the next document has to be later than: the newest among the
 * documents that count. A revoked key's document loses whatever its date, so
 * its date does not count either. If it did, whoever holds a leaked key could
 * date a document as far ahead as apps accept, and the revocation, dated one
 * second later, would be too far ahead to send.
 */
export function latestDate(documents: readonly ReadNoticeDocument[], revoked: readonly string[]): number {
  return documents.reduce((latest, doc) => (revoked.includes(doc.author) ? latest : Math.max(latest, doc.createdAt)), 0);
}

/**
 * What a mirror file holds: the newest document of each key, without the
 * revoked ones.
 */
export function newestPerKey(documents: readonly ReadNoticeDocument[], revoked: readonly string[]): ReadNoticeDocument[] {
  const newest = new Map<string, ReadNoticeDocument>();
  for (const doc of documents) {
    if (revoked.includes(doc.author)) continue;
    const known = newest.get(doc.author);
    if (
      !known ||
      doc.createdAt > known.createdAt ||
      (doc.createdAt === known.createdAt && doc.event.id < known.event.id)
    ) {
      newest.set(doc.author, doc);
    }
  }
  return [...newest.values()].sort((a, b) => b.createdAt - a.createdAt);
}
