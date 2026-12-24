// Project notices — shared TYPES and constants (docs/PROJECT_NOTICES.md).
//
// A project notice is a short message only the project can send, shown as a
// banner in the app. The whole set travels as ONE signed addressable event;
// the app accepts it only when it is signed by a key pinned here. Keep this
// file free of runtime logic: reading, validating and matching live in
// @ishtarservices/core (notices/projectNotices), so the app and the sending
// tool run the same code.

/** NIP-78 application data. The d tag below is what makes it ours. */
export const PROJECT_NOTICE_KIND = 30078 as const;

/**
 * The address of the notice document. A breaking change to the format gets a
 * new d tag and the old document keeps being published: an app that only
 * knows this one must keep working, since old apps are who notices are for.
 */
export const PROJECT_NOTICE_D_TAG = "thewired:project_notices";

/** `v` in the document. Never bumped in place (see the d tag). */
export const PROJECT_NOTICE_VERSION = 1 as const;

/** NIP-31 text for clients that do not know this document. */
export const PROJECT_NOTICE_ALT = "The Wired project notices";

export interface ProjectNoticeKeys {
  /** Keys whose documents the app shows. Hex, lowercase. */
  readonly signing: readonly string[];
  /**
   * A key kept offline. Its documents are shown like a signing key's, and it
   * alone can switch a signing key off (`revoked` in its document), so a
   * leaked signing key can be stopped in builds that are already installed.
   * It cannot be revoked itself.
   */
  readonly recovery: string | null;
}

/**
 * THE PIN. The app shows a notice only if the document's signature verifies
 * against one of these keys; nothing fetched at run time can add to them.
 * While both are empty the feature does nothing at all: no request is made
 * and nothing is shown.
 */
export const PROJECT_NOTICE_KEYS: ProjectNoticeKeys = {
  signing: [],
  recovery: null,
};

/**
 * Where a signed copy of the document is also kept, on hosting that shares
 * nothing with the relay. Asked only when the relay gave no answer. The file
 * is the signed event (or an array of them): the host is not trusted, the
 * signature is.
 */
export const PROJECT_NOTICE_MIRRORS: readonly string[] = [
  "https://raw.githubusercontent.com/ummilabs/TheWired/notices/notices.json",
];

// ── Limits ───────────────────────────────────────────────────────────────────
// Each one bounds what a leaked signing key could put on screen.

/** Notices in one document. */
export const PROJECT_NOTICE_MAX_NOTICES = 8;
/** Notices one app shows at once: the most severe first. */
export const PROJECT_NOTICE_MAX_SHOWN = 3;
/** Characters (code points) of a notice's text. */
export const PROJECT_NOTICE_TEXT_MAX = 200;
/** A notice id: what a dismissal is remembered against. */
export const PROJECT_NOTICE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Every notice must expire, and no later than this after its document was signed. */
export const PROJECT_NOTICE_MAX_LIFETIME_SECS = 90 * 24 * 60 * 60;
/** A document dated further ahead of the clock than this is refused. */
export const PROJECT_NOTICE_MAX_FUTURE_SECS = 15 * 60;
/** Length of the event's content, in UTF-16 units. */
export const PROJECT_NOTICE_MAX_CONTENT_LENGTH = 16_384;
/** Tags on the event. */
export const PROJECT_NOTICE_MAX_TAGS = 8;
/**
 * Keys one recovery document can revoke. The list only ever grows: a key stays
 * on it after it has left the pin, for the versions that still pin it.
 */
export const PROJECT_NOTICE_MAX_REVOKED = 16;

// ── Vocabulary ───────────────────────────────────────────────────────────────

export const PROJECT_NOTICE_SEVERITIES = ["info", "warning", "critical"] as const;
export type ProjectNoticeSeverity = (typeof PROJECT_NOTICE_SEVERITIES)[number];

export const PROJECT_NOTICE_PLATFORMS = ["windows", "macos", "linux", "web"] as const;
export type ProjectNoticePlatform = (typeof PROJECT_NOTICE_PLATFORMS)[number];

export const PROJECT_NOTICE_ARCHS = ["x64", "arm64"] as const;
export type ProjectNoticeArch = (typeof PROJECT_NOTICE_ARCHS)[number];

/**
 * What the action button says. The words are the app's own; a notice only
 * picks one. A label an app does not know reads as "read".
 */
export const PROJECT_NOTICE_ACTION_LABELS = ["update", "read"] as const;
export type ProjectNoticeActionLabel = (typeof PROJECT_NOTICE_ACTION_LABELS)[number];

/**
 * The only places an action may lead. `https:` only, the host exactly as
 * written, no port, no credentials.
 */
export interface ProjectNoticeLinks {
  /** The project's site: these paths and no others (the same host also serves pages for anyone's content). */
  readonly site: { readonly host: string; readonly paths: readonly string[] };
  /** The project's own spaces, as `https://<host>/space/<id>[/channel/<id>]`. Opened inside the app. */
  readonly spaces: { readonly host: string; readonly ids: readonly string[] };
  /** The project's releases: this path, or anything below it. */
  readonly releases: { readonly host: string; readonly path: string };
}

export const PROJECT_NOTICE_LINKS: ProjectNoticeLinks = {
  site: {
    host: "thewired.app",
    paths: ["/", "/support", "/privacy", "/terms", "/community-guidelines"],
  },
  spaces: {
    host: "thewired.app",
    ids: [],
  },
  releases: {
    host: "github.com",
    path: "/ummilabs/TheWired/releases",
  },
};

// ── The document ─────────────────────────────────────────────────────────────

export interface ProjectNoticeVersionRange {
  /** Lowest version that sees the notice (inclusive). */
  from?: string;
  /** First version that no longer sees it (exclusive). */
  below?: string;
}

/**
 * Who a notice is for. Every field that is present must match; a missing
 * field matches everyone. An app that meets a field here it does not know
 * does not show the notice: it cannot tell whether it is in the audience.
 */
export interface ProjectNoticeTarget {
  platforms?: string[];
  arch?: string[];
  versions?: ProjectNoticeVersionRange;
}

export interface ProjectNoticeAction {
  /** Must pass PROJECT_NOTICE_LINKS. */
  url: string;
  label?: string;
}

export interface ProjectNotice {
  id: string;
  severity: ProjectNoticeSeverity;
  /** One line of plain text. Never markup, never an image. */
  text: string;
  /** Unix seconds. Required. */
  expires_at: number;
  action?: ProjectNoticeAction;
  target?: ProjectNoticeTarget;
}

/** The event's content, as JSON. */
export interface ProjectNoticeDocument {
  v: typeof PROJECT_NOTICE_VERSION;
  notices: ProjectNotice[];
  /** Signing keys to stop trusting. Read only from the recovery key's document. */
  revoked?: string[];
}

/** The app a notice is matched against. */
export interface ProjectNoticeAudience {
  platform: ProjectNoticePlatform | "unknown";
  /** null when the app cannot tell. */
  arch: ProjectNoticeArch | null;
  /** The app's own version, as built. */
  version: string;
}
