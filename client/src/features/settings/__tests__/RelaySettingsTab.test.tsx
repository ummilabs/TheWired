import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { addRelay, setDisabledRelays } from "@/store/slices/relaysSlice";
import { setRelayList } from "@/store/slices/identitySlice";
import { RECONNECT } from "@/lib/nostr/constants";
import type { RelayStatus } from "@/types/relay";

const h = vi.hoisted(() => ({
  strikes: {} as Record<string, number>,
  refused: new Set<string>(),
  signIn: vi.fn(),
  setRelayDisabled: vi.fn(async () => {}),
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: {
    isSignInRefused: (url: string) => h.refused.has(url),
    signIn: h.signIn,
    getAllConnections: () => new Map(Object.entries(h.strikes).map(([url, n]) => [url, { getStrikes: () => n }])),
  },
}));
vi.mock("@/lib/nostr/relayList", () => ({ publishRelayList: vi.fn(), setRelayDisabled: h.setRelayDisabled }));

import { RelaySettingsTab } from "../RelaySettingsTab";

const GOOD = "wss://good.example";
const DEAD = "wss://dead.example";
const HOST = "wss://space-host.example";

function show(statuses: Record<string, RelayStatus>, opts: { disabled?: string[] } = {}) {
  const store = createTestStore();
  store.dispatch(setRelayList({ entries: [GOOD, DEAD].map((url) => ({ url, mode: "read+write" as const })), createdAt: 5 }));
  for (const [url, status] of Object.entries(statuses)) {
    store.dispatch(addRelay({ url, status, mode: "read+write", latencyMs: 0, eventCount: 0 }));
  }
  if (opts.disabled) store.dispatch(setDisabledRelays(opts.disabled));
  renderWithProviders(<RelaySettingsTab />, { store });
}
const row = (url: string) => within(screen.getByText(url.replace("wss://", "")).parentElement!);

beforeEach(() => {
  vi.useFakeTimers();
  h.strikes = {};
  h.refused.clear();
  h.signIn.mockReset().mockImplementation((url: string) => h.refused.delete(url));
  h.setRelayDisabled.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("a relay that does not answer", () => {
  it("is named as such after three failed connects, with what to do about it", () => {
    show({ [GOOD]: "connected", [DEAD]: "disconnected" });
    expect(screen.queryByText(/Not answering/)).toBeNull();

    h.strikes = { [GOOD]: 0, [DEAD]: RECONNECT.STRIKE_LIMIT };
    act(() => void vi.advanceTimersByTime(3_000)); // no status change reports it
    expect(row(DEAD).getByText(/Not answering.*Turn it off or remove it/)).toBeInTheDocument();
    expect(row(GOOD).queryByText(/Not answering/)).toBeNull();
  });

  it("is not blamed while the whole network is down", () => {
    h.strikes = { [GOOD]: 9, [DEAD]: 9 };
    show({ [GOOD]: "disconnected", [DEAD]: "disconnected" });
    expect(screen.queryByText(/Not answering/)).toBeNull();
  });

  it("is not named when the person turned it off", () => {
    h.strikes = { [DEAD]: 9 };
    show({ [GOOD]: "connected" }, { disabled: [DEAD] });
    expect(screen.queryByText(/Not answering/)).toBeNull();
  });

  it("is named among the other connections too, where it cannot be removed", () => {
    h.strikes = { [HOST]: 5 };
    show({ [GOOD]: "connected", [HOST]: "disconnected" });
    expect(row(HOST).getByText("Not answering. The app keeps trying about once a minute.")).toBeInTheDocument();
  });
});

describe("a relay whose sign-in was declined", () => {
  it("says so and offers to sign in", () => {
    h.refused.add(GOOD);
    show({ [GOOD]: "connected", [DEAD]: "connected" });
    expect(row(GOOD).getByText(/You declined to sign in/)).toBeInTheDocument();
    expect(row(DEAD).queryByText(/You declined to sign in/)).toBeNull();

    fireEvent.click(row(GOOD).getByRole("button", { name: "Sign in" }));
    expect(h.signIn).toHaveBeenCalledExactlyOnceWith(GOOD);
    expect(screen.queryByText(/You declined to sign in/)).toBeNull();
  });

  it("is asked again when the person turns the relay off and on", () => {
    show({ [GOOD]: "connected" }, { disabled: [DEAD] });
    fireEvent.click(row(GOOD).getByRole("switch")); // off
    expect(h.signIn).not.toHaveBeenCalled();
    fireEvent.click(row(DEAD).getByRole("switch")); // back on
    expect(h.signIn).toHaveBeenCalledExactlyOnceWith(DEAD);
    expect(h.setRelayDisabled).toHaveBeenLastCalledWith(DEAD, false);
  });
});
