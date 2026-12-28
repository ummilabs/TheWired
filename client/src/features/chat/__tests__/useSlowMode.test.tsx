import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { setLastPostAt } from "@/store/slices/spacePostsSlice";
import type { ChatMessageView } from "../chatSelectors";
import { useSlowModeEnd } from "../useSlowMode";

const ME = "me";
const KEY = "s1:slow";
const NOW = 1_800_000_000;
const EVERY = 30;

const message = (id: string, pubkey: string, created_at: number): ChatMessageView => ({
  event: { id, pubkey, created_at, kind: 9, tags: [], content: id, sig: "" },
  isEdited: false,
  displayContent: id,
  editTags: undefined,
});

let store: ReturnType<typeof createTestStore>;
const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
const render = (messages: ChatMessageView[], interval = EVERY) =>
  renderHook(({ list, every }) => useSlowModeEnd(KEY, every, list, ME), {
    wrapper,
    initialProps: { list: messages, every: interval },
  });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW * 1000 });
  store = createTestStore();
});
afterEach(() => vi.useRealTimers());

describe("useSlowModeEnd", () => {
  it("counts from my last message, not from anyone else's", () => {
    const { result } = render([message("a", ME, NOW - 10), message("b", "someone", NOW - 1)]);
    expect(result.current).toBe((NOW - 10 + 1 + EVERY) * 1000);
  });

  it("is over once the interval has passed, and ends by itself", () => {
    expect(render([message("a", ME, NOW - EVERY - 1)]).result.current).toBeNull();

    const { result } = render([message("b", ME, NOW - 28)]);
    expect(result.current).not.toBeNull();
    act(() => void vi.advanceTimersByTime(3_000));
    expect(result.current).toBeNull();
  });

  it("holds nobody without slow mode, or without a message of theirs", () => {
    expect(render([message("a", ME, NOW)], 0).result.current).toBeNull();
    expect(render([message("a", "someone", NOW)]).result.current).toBeNull();
    expect(render([]).result.current).toBeNull();
  });

  it("starts at the interval, not up to a second above it", () => {
    vi.setSystemTime(NOW * 1000 + 400);
    const { result } = render([message("a", ME, NOW)]); // on screen as it goes out
    expect(result.current).toBe((NOW + EVERY) * 1000 + 400);
    act(() => void store.dispatch(setLastPostAt({ channelKey: KEY, at: NOW + 0.5 })));
    expect(result.current).toBe((NOW + EVERY) * 1000 + 500);
  });

  it("goes on after I delete the message, from when the relay took it", () => {
    act(() => void store.dispatch(setLastPostAt({ channelKey: KEY, at: NOW })));
    const { result, rerender } = render([message("a", ME, NOW - 1)]);
    expect(result.current).toBe((NOW + EVERY) * 1000);
    rerender({ list: [], every: EVERY });
    expect(result.current).toBe((NOW + EVERY) * 1000);
  });

  it("never waits longer than the interval, though another device's clock is ahead", () => {
    const { result, rerender } = render([message("a", ME, NOW + 3_600)]);
    expect(result.current).toBe((NOW + EVERY) * 1000);
    act(() => void vi.advanceTimersByTime(10_000));
    rerender({ list: [message("a", ME, NOW + 3_600)], every: EVERY });
    expect(result.current).toBe((NOW + EVERY) * 1000);
    act(() => void vi.advanceTimersByTime(21_000));
    expect(result.current).toBeNull();
  });
});
