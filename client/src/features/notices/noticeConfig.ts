/**
 * What this build trusts for project notices (docs/PROJECT_NOTICES.md): the
 * pinned keys, the link allowlist, the relay to ask and the mirrors behind it.
 *
 * A production build has exactly one answer, the constants pinned in
 * `@ishtarservices/shared-types`. Nothing at run time can change it.
 */
import {
  PROJECT_NOTICE_KEYS,
  PROJECT_NOTICE_LINKS,
  PROJECT_NOTICE_MIRRORS,
  type ProjectNoticeKeys,
  type ProjectNoticeLinks,
} from "@ishtarservices/shared-types/notices";
import { APP_RELAY } from "@/lib/nostr/constants";

export interface NoticeConfig {
  keys: ProjectNoticeKeys;
  links: ProjectNoticeLinks;
  /** The relay asked for the document. */
  relay: string;
  /** Asked, in order, only when the relay gave no answer. */
  mirrors: readonly string[];
}

const HEX64 = /^[0-9a-f]{64}$/;
const SPACE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const LOCAL_MIRROR = /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}\/[A-Za-z0-9._\-/]*$/;

/**
 * The development stand-in: a throwaway key in place of the pin, so the whole
 * path can be exercised against a local relay without the project's key.
 * Returns null unless the key is well formed. With it, the real mirror is
 * never contacted: only a local one, when given.
 */
export function testNoticeConfig(
  env: { pubkey?: string; recovery?: string; space?: string; mirror?: string },
  relay: string,
): NoticeConfig | null {
  if (!env.pubkey || !HEX64.test(env.pubkey)) return null;
  const recovery = env.recovery && HEX64.test(env.recovery) && env.recovery !== env.pubkey ? env.recovery : null;
  return {
    keys: { signing: [env.pubkey], recovery },
    links: {
      ...PROJECT_NOTICE_LINKS,
      spaces: {
        host: PROJECT_NOTICE_LINKS.spaces.host,
        ids: env.space && SPACE_ID.test(env.space) ? [env.space] : PROJECT_NOTICE_LINKS.spaces.ids,
      },
    },
    relay,
    mirrors: env.mirror && LOCAL_MIRROR.test(env.mirror) ? [env.mirror] : [],
  };
}

let resolved: NoticeConfig | null = null;

/** This build's answer. Worked out once: nothing it reads can change while the app runs. */
export function noticeConfig(): NoticeConfig {
  resolved ??= resolveNoticeConfig();
  return resolved;
}

function resolveNoticeConfig(): NoticeConfig {
  // `import.meta.env.DEV` is a constant the build replaces. In a production
  // build this block is removed with everything only it reaches, so the
  // variables below are never read there, whatever the build machine has set.
  // `bundleHygiene.test.ts` keeps them inside this block.
  if (import.meta.env.DEV) {
    const test = testNoticeConfig(
      {
        pubkey: import.meta.env.VITE_NOTICE_TEST_PUBKEY,
        recovery: import.meta.env.VITE_NOTICE_TEST_RECOVERY,
        space: import.meta.env.VITE_NOTICE_TEST_SPACE,
        mirror: import.meta.env.VITE_NOTICE_TEST_MIRROR,
      },
      APP_RELAY,
    );
    if (test) return test;
  }
  return {
    keys: PROJECT_NOTICE_KEYS,
    links: PROJECT_NOTICE_LINKS,
    relay: APP_RELAY,
    mirrors: PROJECT_NOTICE_MIRRORS,
  };
}

/** No key is pinned: the feature does nothing at all. */
export function isInert(config: NoticeConfig): boolean {
  return config.keys.signing.length === 0 && config.keys.recovery === null;
}
