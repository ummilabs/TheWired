/**
 * What a profile page reads straight from relays, past the event pipeline: a list
 * or a setting counts only when the person signed it, however new it claims to be.
 */
import { act, renderHook } from "@testing-library/react";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { ReactNode } from "react";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { relayManager } from "@/lib/nostr/relayManager";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import type { NostrEvent } from "@/types/nostr";
import { D_TAG, DEFAULT_PROFILE_SETTINGS } from "../profileSettings";
import { SHOWCASE_D_TAG } from "../profileShowcase";
import { useFollowData } from "../useFollowData";
import { useMutualFollow } from "../useMutualFollow";
import { useProfileSettings } from "../useProfileSettings";
import { useProfileShowcase } from "../useProfileShowcase";

const ME = "a".repeat(64);
const FRIEND = "c".repeat(64);
const SONG = { type: "track", addressableId: `31683:${FRIEND}:song` };

const subscribe = vi.spyOn(relayManager, "subscribe");
vi.spyOn(relayManager, "closeSubscription").mockImplementation(() => undefined);
const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  subscribe.mockReset().mockReturnValue("sub");
});

interface Read {
  what: string;
  /** What the page shows of it. */
  use: (author: string) => unknown;
  kind: number;
  tags: string[][];
  content: string;
  before: unknown;
  after: unknown;
}
const reads: Read[] = [
  {
    what: "who somebody follows",
    use: (author) => useFollowData(author).following,
    kind: 3, tags: [["p", ME], ["p", FRIEND]], content: "",
    before: [], after: [ME, FRIEND],
  },
  {
    what: "whether somebody follows me",
    use: (author) => useMutualFollow(author).theyFollowMe,
    kind: 3, tags: [["p", ME]], content: "",
    before: false, after: true,
  },
  {
    what: "which sections a page shows",
    use: (author) => useProfileSettings(author).settings.visibleTabs,
    kind: 30078, tags: [["d", D_TAG]], content: JSON.stringify({ visibleTabs: ["music"] }),
    before: DEFAULT_PROFILE_SETTINGS.visibleTabs, after: ["music"],
  },
  {
    what: "the music somebody shows",
    use: (author) => useProfileShowcase(author).showcase.items,
    kind: 30078, tags: [["d", SHOWCASE_D_TAG]], content: JSON.stringify({ items: [SONG] }),
    before: [], after: [SONG],
  },
];

describe.each(reads)("$what", ({ use, kind, tags, content, before, after }) => {
  it("counts only with a signature", () => {
    const key = generateSecretKey();
    const author = getPublicKey(key);
    const { result, unmount } = renderHook(() => use(author), { wrapper });
    // The page may ask for more than this (who follows somebody): the reads of one author.
    const asked = subscribe.mock.calls.map(([opts]) => opts).filter((opts) => opts.filters.some((f) => f.authors?.includes(author)));
    expect(asked).toHaveLength(1);
    const arrives = (event: NostrEvent) => act(() => asked[0].onEvent(event, "wss://relay.example"));

    const now = Math.floor(Date.now() / 1000);
    const real = finalizeEvent({ kind, tags, content, created_at: now - 100 }, key);
    arrives({ ...real, created_at: now, sig: "0".repeat(128) });
    arrives({ ...real, sig: "0".repeat(128) });
    arrives({ ...finalizeEvent({ kind, tags, content, created_at: now }, generateSecretKey()) });
    expect(result.current).toEqual(before);

    arrives({ ...real });
    expect(result.current).toEqual(after);
    unmount();
  });
});
