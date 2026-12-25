import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { addRelay, setDisabledRelays } from "@/store/slices/relaysSlice";
import { login, relayListAnswered, setRelayList } from "@/store/slices/identitySlice";
import { BOOTSTRAP_RELAYS, INDEXER_RELAYS, RECONNECT } from "@/lib/nostr/constants";
import type { RelayListEntry, RelayStatus } from "@/types/relay";

const h = vi.hoisted(() => ({
  strikes: {} as Record<string, number>,
  refused: new Set<string>(),
  signIn: vi.fn(),
  setRelayDisabled: vi.fn(async () => {}),
  publishRelayList: vi.fn(async (_seen: unknown, _wanted: unknown) => {}),
  ownRelaysKnown: vi.fn(async (_list: { pubkey: string; kind: number }) => {}),
  tellNotSaved: vi.fn(),
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: {
    isSignInRefused: (url: string) => h.refused.has(url),
    signIn: h.signIn,
    getAllConnections: () => new Map(Object.entries(h.strikes).map(([url, n]) => [url, { getStrikes: () => n }])),
  },
}));
vi.mock("@/lib/nostr/ownListRelays", () => ({ ownRelaysKnown: h.ownRelaysKnown }));
vi.mock("@/lib/nostr/loginFlow", () => ({}));
vi.mock("@/lib/nostr/tellNotSaved", () => ({ tellNotSaved: h.tellNotSaved }));
vi.mock("@/lib/nostr/relayListEdit", async (original) => ({
  ...(await original<typeof import("@/lib/nostr/relayListEdit")>()),
  publishRelayList: h.publishRelayList,
  setRelayDisabled: h.setRelayDisabled,
}));

import { RelaySettingsTab } from "../RelaySettingsTab";

const GOOD = "wss://good.example";
const DEAD = "wss://dead.example";
const HOST = "wss://space-host.example";
const NEW = "wss://new.example";
const ME = "a".repeat(64);
const relays = (...urls: string[]): RelayListEntry[] => urls.map((url) => ({ url, mode: "read+write" }));

let view: ReturnType<typeof renderWithProviders>;

function show(statuses: Record<string, RelayStatus>, opts: { disabled?: string[]; list?: string[]; createdAt?: number } = {}) {
  const store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(setRelayList({ entries: relays(...(opts.list ?? [GOOD, DEAD])), createdAt: opts.createdAt ?? 5 }));
  for (const [url, status] of Object.entries(statuses)) {
    store.dispatch(addRelay({ url, status, mode: "read+write", latencyMs: 0, eventCount: 0 }));
  }
  if (opts.disabled) store.dispatch(setDisabledRelays(opts.disabled));
  view = renderWithProviders(<RelaySettingsTab />, { store });
  return store;
}
const nameOf = (url: string) => url.replace(/^wss?:\/\//, "");
const row = (url: string) => within(screen.getByText(nameOf(url)).parentElement!);
const takeOff = (url: string) => fireEvent.click(row(url).getByTitle(/^Remove relay/));
const saveButton = () => screen.getByRole("button", { name: "Save & Publish" });
/** What was started gets done. */
const settle = () => act(() => vi.advanceTimersByTimeAsync(0));

beforeEach(() => {
  vi.useFakeTimers();
  h.strikes = {};
  h.refused.clear();
  h.signIn.mockReset().mockImplementation((url: string) => h.refused.delete(url));
  h.setRelayDisabled.mockClear();
  h.publishRelayList.mockReset().mockResolvedValue();
  h.ownRelaysKnown.mockReset().mockResolvedValue();
  h.tellNotSaved.mockReset();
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

  it("is named among the other relays too, with what can be done there", () => {
    const [indexer] = INDEXER_RELAYS;
    h.strikes = { [HOST]: 5, [indexer]: 5 };
    show({ [GOOD]: "connected", [HOST]: "disconnected", [indexer]: "disconnected" });
    const text = "Not answering. The app keeps trying about once a minute.";
    expect(row(HOST).getByText(text)).toBeInTheDocument();
    expect(row(indexer).getByText(`${text} Turn it off if it is gone for good.`)).toBeInTheDocument();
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

describe("the relay list while nobody knows whether there is a newer one", () => {
  const PROBLEM = "No answer from indexer.example about your relay list.";
  const fails = () => h.ownRelaysKnown.mockRejectedValue(new Error(PROBLEM));

  it("cannot be saved, and the tab says who has not answered", async () => {
    let fail!: () => void;
    h.ownRelaysKnown.mockReturnValue(new Promise((_, reject) => (fail = () => reject(new Error(PROBLEM)))));
    show({ [GOOD]: "connected" });
    takeOff(DEAD);
    expect(screen.queryByText(/Syncing/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(screen.getByText("Syncing relay list from relays…")).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    fail();
    await settle();
    expect(h.ownRelaysKnown).toHaveBeenCalledExactlyOnceWith({ pubkey: ME, kind: 10002 });
    expect(screen.getByRole("status")).toHaveTextContent(PROBLEM);
    expect(saveButton()).toBeDisabled();
  });

  it("is searched for again on a click", async () => {
    fails();
    const store = show({ [GOOD]: "connected" }, { createdAt: 0 });
    await settle();
    h.ownRelaysKnown.mockImplementation(async () => {
      store.dispatch(setRelayList({ entries: relays(NEW), createdAt: 7 }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText(nameOf(NEW))).toBeInTheDocument();
  });

  it("is searched for again when a relay is turned off or on", async () => {
    const store = show({ [GOOD]: "connected" });
    await settle();
    expect(h.ownRelaysKnown).toHaveBeenCalledOnce();
    act(() => void store.dispatch(setDisabledRelays([DEAD])));
    await settle();
    fails();
    act(() => void store.dispatch(setDisabledRelays([])));
    await settle();
    expect(h.ownRelaysKnown).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("status")).toHaveTextContent(PROBLEM);
  });

  it("can be saved although a relay is turned off, and the tab says that it was not asked", async () => {
    const [indexer, other] = INDEXER_RELAYS;
    const store = show({ [GOOD]: "connected" }, { list: [], createdAt: 0, disabled: [indexer!, DEAD] });
    await settle();
    const hint = (names: string) => screen.queryByText(`${names} not asked. A newer list there would be replaced.`);
    // Next to the offer to save a first one.
    expect(screen.getByText(/^No relay list published yet/)).toBeInTheDocument();
    expect(hint(`${nameOf(indexer!)} is turned off and was`)).toBeInTheDocument();
    expect(saveButton()).toBeEnabled();

    act(() => void store.dispatch(setDisabledRelays([indexer!, other!])));
    await settle();
    expect(hint(`${nameOf(indexer!)}, ${nameOf(other!)} are turned off and were`)).toBeInTheDocument();
    for (const url of [indexer!, other!]) act(() => void store.dispatch(relayListAnswered(url)));
    expect(screen.queryByText(/not asked/)).toBeNull();
  });
});

describe("the relay list", () => {
  it("has nothing to save until something was changed", async () => {
    show({ [GOOD]: "connected" });
    await settle();
    expect(saveButton()).toBeDisabled();
    takeOff(DEAD);
    expect(saveButton()).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(saveButton()).toBeDisabled();
  });

  it("can be saved as it is by somebody who has none yet, and reset to the default one", async () => {
    show({}, { list: [], createdAt: 0 });
    await settle();
    for (const url of BOOTSTRAP_RELAYS) expect(screen.getByText(nameOf(url))).toBeInTheDocument();
    expect(saveButton()).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Reset" })).toBeNull();
    takeOff(BOOTSTRAP_RELAYS[3]!);
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.getByText(nameOf(BOOTSTRAP_RELAYS[3]!))).toBeInTheDocument();
  });

  it("is not called published while only this computer has it, and can be saved as it is", async () => {
    show({ [GOOD]: "connected" }, { createdAt: 0 });
    await settle();
    expect(screen.getByText("No relay has this list, only this computer. Save to publish it.")).toBeInTheDocument();
    fireEvent.click(saveButton());
    await settle();
    expect(h.publishRelayList).toHaveBeenCalledExactlyOnceWith(relays(GOOD, DEAD), relays(GOOD, DEAD));
  });

  it("is saved together with the list that the changes were made to", async () => {
    show({ [GOOD]: "connected" });
    await settle();
    takeOff(DEAD);
    fireEvent.click(saveButton());
    await settle();
    expect(h.publishRelayList).toHaveBeenCalledExactlyOnceWith(relays(GOOD, DEAD), relays(GOOD));
    expect(screen.getByText("Relay list published!")).toBeInTheDocument();
  });

  it("cannot be changed while it is saved", async () => {
    let done!: () => void;
    h.publishRelayList.mockReturnValue(new Promise((resolve) => (done = resolve)));
    show({ [GOOD]: "connected" });
    await settle();
    takeOff(DEAD);
    fireEvent.click(saveButton());
    await settle();
    const controls = () => [
      row(GOOD).getByTitle(/^Remove relay/),
      ...screen.getAllByRole("combobox"),
      screen.getByRole("textbox"),
      screen.getByRole("button", { name: "Reset" }),
    ];
    for (const control of controls()) expect(control).toBeDisabled();
    done();
    await settle();
    for (const control of controls()) expect(control).toBeEnabled();
  });

  it("says why it was not saved, and keeps the changes", async () => {
    h.publishRelayList.mockRejectedValue(new Error("No relay took the change."));
    show({ [GOOD]: "connected" });
    await settle();
    takeOff(DEAD);
    fireEvent.click(saveButton());
    await settle();
    expect(screen.getByText("No relay took the change.")).toBeInTheDocument();
    expect(screen.queryByText(nameOf(DEAD))).toBeNull();
    expect(saveButton()).toBeEnabled();
    expect(h.tellNotSaved).not.toHaveBeenCalled();
  });

  it.each([
    ["is told to somebody who has left the tab when it was not saved", ME, 1],
    ["is not told to the account they have switched to", "b".repeat(64), 0],
  ])("%s", async (_name, signedIn, times) => {
    const failure = new Error("No relay took the change.");
    let fail!: () => void;
    h.publishRelayList.mockReturnValue(new Promise((_, reject) => (fail = () => reject(failure))));
    const store = show({ [GOOD]: "connected" });
    await settle();
    takeOff(DEAD);
    fireEvent.click(saveButton());
    await settle();
    view.unmount();
    store.dispatch(login({ pubkey: signedIn, signerType: "nip07" }));
    fail();
    await settle();
    expect(h.tellNotSaved).toHaveBeenCalledTimes(times);
    if (times > 0) expect(h.tellNotSaved).toHaveBeenCalledWith("Your relay list was not changed", failure);
  });

  it("gets unsaved changes again when it has changed on another device", async () => {
    const store = show({ [GOOD]: "connected" });
    await settle();
    takeOff(DEAD);
    act(() => void store.dispatch(setRelayList({ entries: relays(DEAD, GOOD, NEW), createdAt: 9 })));
    expect(screen.queryByText(nameOf(DEAD))).toBeNull();
    expect(screen.getByText(nameOf(NEW))).toBeInTheDocument();

    fireEvent.click(saveButton());
    await settle();
    expect(h.publishRelayList).toHaveBeenCalledExactlyOnceWith(relays(DEAD, GOOD, NEW), relays(GOOD, NEW));
  });
});

describe("the other relays", () => {
  const [indexer] = INDEXER_RELAYS;

  it("can be turned off where the person's lists are looked up, and nowhere else", () => {
    show({ [GOOD]: "connected", [HOST]: "connected", [indexer]: "disconnected" });
    expect(row(HOST).queryByRole("switch")).toBeNull();
    fireEvent.click(row(indexer).getByRole("switch", { checked: true }));
    expect(h.setRelayDisabled).toHaveBeenCalledExactlyOnceWith(indexer, true);
  });

  it("are where the default relays stand that the list does not name", () => {
    const [, second, third] = BOOTSTRAP_RELAYS;
    show({ [GOOD]: "connected", [second!]: "connected", [third!]: "connected" }, { list: [GOOD, third!] });
    expect(row(second!).getByText("Default")).toBeInTheDocument();
    expect(row(second!).queryByTitle(/^Remove relay/)).toBeNull();
    expect(row(third!).getByTitle(/^Remove relay/)).toBeInTheDocument();
  });

  it("stay there once they are turned off, to be turned on again", () => {
    show({ [GOOD]: "connected" }, { disabled: [indexer, DEAD] });
    fireEvent.click(row(indexer).getByRole("switch", { checked: false }));
    expect(h.setRelayDisabled).toHaveBeenCalledExactlyOnceWith(indexer, false);
    expect(screen.getAllByText(nameOf(DEAD))).toHaveLength(1); // it is on the list
  });

  it("show it when the app is connected to one for something else", () => {
    show({ [GOOD]: "connected", [indexer]: "connected" }, { disabled: [indexer] });
    expect(row(indexer).getByRole("switch")).not.toBeChecked();
    expect(row(indexer).getByTitle("connected")).toBeInTheDocument();
  });
});
