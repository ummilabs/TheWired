import { saveUserState, getUserState } from "@/lib/db/userStateStore";
import { store } from "@/store";
import type { FeedPrefs } from "@/store/slices/feedPrefsSlice";
import { DEFAULT_FEED_SOURCE, isFeedSourceId } from "./feedSources";

/** Per-account Feed preferences (source, toggles, local hidden-accounts list). */
const FEED_PREFS_KEY = "feed_prefs";

const DEFAULTS: FeedPrefs = {
  source: DEFAULT_FEED_SOURCE,
  showReplies: false,
  showReposts: false,
  hiddenPubkeys: [],
};

/** Load stored prefs merged over defaults (forward-compatible with new fields). */
export async function loadFeedPrefs(): Promise<FeedPrefs> {
  const stored = await getUserState<Partial<FeedPrefs>>(FEED_PREFS_KEY);
  const prefs = { ...DEFAULTS, ...stored };
  return isFeedSourceId(prefs.source) ? prefs : { ...prefs, source: DEFAULT_FEED_SOURCE };
}

export async function saveFeedPrefs(prefs: FeedPrefs): Promise<void> {
  await saveUserState(FEED_PREFS_KEY, prefs);
}

/** Persist the current Redux feedPrefs state (call after dispatching a change). */
export function persistCurrentFeedPrefs(): void {
  void saveFeedPrefs(store.getState().feedPrefs);
}
