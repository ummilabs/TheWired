/**
 * Logging out and switching accounts take the whole shell away, and the
 * assistant has to end with it: its keys, its turns and the engine's process.
 *
 * Renders the real App (router and auth gate) with the shell reduced to the
 * part that loads the assistant. A test that mounts `AIProvider` by itself
 * cannot show this, because there it outlives the account, and in the app it
 * never does.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { Outlet } from "react-router-dom";
import type { ReactNode } from "react";

vi.mock("../engine/llmManager", () => ({
  loadProvidersForAccount: vi.fn(async () => {}),
  resetLLMManager: vi.fn(),
}));
vi.mock("../conversationActions", () => ({ loadConversationsForAccount: vi.fn(async () => {}) }));
vi.mock("../tools/webSearch", () => ({
  loadWebSearchKey: vi.fn(async () => {}),
  resetWebSearch: vi.fn(),
}));
vi.mock("../engine/streamRunner", () => ({ abortAllTurns: vi.fn() }));
vi.mock("../engine/managedEngine", () => ({
  initManagedEngine: vi.fn(async () => {}),
  teardownManagedEngine: vi.fn(),
}));

vi.mock("@/app/Layout", async () => {
  const { AIRoot } = await import("../AIRoot");
  return {
    Layout: () => (
      <div data-testid="shell">
        <AIRoot />
        <Outlet />
      </div>
    ),
  };
});
vi.mock("@/features/identity/LoginScreen", () => ({ LoginScreen: () => <div data-testid="login" /> }));
vi.mock("@/features/spaces/SpaceView", () => ({ SpaceView: () => null }));
vi.mock("@/lib/nostr/loginFlow", () => ({ tryRestoreSession: () => Promise.resolve() }));
vi.mock("@/features/settings/useEmbeddedRelayAutostart", () => ({ useEmbeddedRelayAutostart: () => {} }));
vi.mock("@/hooks/useAppUpdater", () => ({
  useAppUpdater: () => ({ status: "idle", version: null, progress: 0, error: null }),
  updateScreenIsDue: () => false,
}));
vi.mock("@/hooks/useZoomShortcuts", () => ({ useZoomShortcuts: () => {} }));
vi.mock("@/components/ZoomIndicator", () => ({ ZoomIndicator: () => null }));
vi.mock("@/contexts/ThemeContext", () => ({ ThemeProvider: ({ children }: { children: ReactNode }) => <>{children}</> }));

import App from "@/app/App";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { login, setSwitchingAccount } from "@/store/slices/identitySlice";
import { setEnabledFeatures, FEATURE_AI } from "@/store/slices/featuresSlice";
import { loadProvidersForAccount, resetLLMManager } from "../engine/llmManager";
import { resetWebSearch } from "../tools/webSearch";
import { abortAllTurns } from "../engine/streamRunner";
import { teardownManagedEngine } from "../engine/managedEngine";

const ME = "a".repeat(64);
const OTHER = "b".repeat(64);

const teardown = { abortAllTurns, resetLLMManager, resetWebSearch, teardownManagedEngine };
const timesEnded = () =>
  Object.fromEntries(Object.entries(teardown).map(([name, fn]) => [name, vi.mocked(fn).mock.calls.length]));
const ended = (times: number) => Object.fromEntries(Object.keys(teardown).map((name) => [name, times]));

/** The app with somebody signed in who has the assistant on, and running. */
async function appWithTheAssistant() {
  const base = createTestStore().getState();
  const store = createTestStore({
    identity: { ...base.identity, pubkey: ME },
    features: { ...base.features, enabled: [FEATURE_AI] },
  });
  render(
    <Provider store={store}>
      <App />
    </Provider>,
  );
  await waitFor(() => expect(loadProvidersForAccount).toHaveBeenCalledWith(ME));
  expect(timesEnded()).toEqual(ended(0));
  return store;
}

beforeEach(() => {
  window.history.pushState({}, "", "/");
  vi.clearAllMocks();
});

describe("the assistant ends with the shell", () => {
  it("logging out stops the turns, drops the keys and ends the engine", async () => {
    const store = await appWithTheAssistant();
    act(() => {
      store.dispatch({ type: "store/RESET_ALL" });
    });
    expect(screen.getByTestId("login")).toBeInTheDocument();
    expect(screen.queryByTestId("shell")).toBeNull();
    expect(timesEnded()).toEqual(ended(1));
  });

  it("switching accounts ends it before the next account is signed in", async () => {
    const store = await appWithTheAssistant();
    // The first thing `switchAccount` does, with the old account still in place.
    act(() => {
      store.dispatch(setSwitchingAccount(true));
    });
    expect(screen.queryByTestId("shell")).toBeNull();
    expect(timesEnded()).toEqual(ended(1));

    act(() => {
      store.dispatch({ type: "store/RESET_ALL" });
      store.dispatch(login({ pubkey: OTHER, signerType: "nip07" }));
      store.dispatch(setEnabledFeatures([FEATURE_AI]));
      store.dispatch(setSwitchingAccount(false));
    });
    await waitFor(() => expect(loadProvidersForAccount).toHaveBeenLastCalledWith(OTHER));
    expect(timesEnded()).toEqual(ended(1));
  });

  it("the next account has nothing of it when it has the assistant off", async () => {
    const store = await appWithTheAssistant();
    act(() => {
      store.dispatch(setSwitchingAccount(true));
      store.dispatch({ type: "store/RESET_ALL" });
      store.dispatch(login({ pubkey: OTHER, signerType: "nip07" }));
      store.dispatch(setSwitchingAccount(false));
    });
    expect(await screen.findByTestId("shell")).toBeInTheDocument();
    expect(timesEnded()).toEqual(ended(1));
    expect(loadProvidersForAccount).toHaveBeenCalledTimes(1);
  });
});
