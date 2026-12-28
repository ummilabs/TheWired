import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import type { Space } from "@/types/space";

// A standalone NIP-29 group is made by its relay: what the relay answers decides
// whether there is a space at all.

const sign = vi.hoisted(() => vi.fn());
vi.mock("@/lib/nostr/publish", () => ({
  signWithAccount: (e: unknown) => sign(e),
  signAndPublish: (e: unknown) => sign(e),
}));
vi.mock("@/lib/nostr/relayInfo", () => ({ probeRelayNip11: async () => ({ pubkey: "f".repeat(64), supportedNips: [29, 42] }) }));

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { FEATURE_DECENTRALIZED_SPACES, setFeatureEnabled } from "@/store/slices/featuresSlice";
import { BOOTSTRAP_RELAYS } from "@/lib/nostr/constants";
import { publishOutbox } from "@/lib/nostr/publishOutbox";
import { relayManager } from "@/lib/nostr/relayManager";
import { CreateSpaceModal } from "../CreateSpaceModal";

const HOST = BOOTSTRAP_RELAYS[0];
type Verdict = { relayUrl: string; success: boolean; message: string };
const answer = (success: boolean, message = ""): Verdict[] => [{ relayUrl: HOST, success, message }];
const publish = vi.spyOn(relayManager, "publishWithConfirmation");
const signIn = vi.spyOn(relayManager, "signIn");

function create(about = "") {
  const onCreate = vi.fn<(space: Space) => void>();
  render(
    <Provider store={store}>
      <CreateSpaceModal open onClose={vi.fn()} onCreate={onCreate} />
    </Provider>,
  );
  fireEvent.change(screen.getByPlaceholderText("My Space"), { target: { value: "Night Shift" } });
  if (about) fireEvent.change(screen.getByPlaceholderText(/about/i), { target: { value: about } });
  fireEvent.click(screen.getByRole("button", { name: "Decentralized" }));
  fireEvent.click(screen.getByRole("button", { name: "Standalone NIP-29" }));
  const press = () => fireEvent.click(screen.getByRole("button", { name: /create space/i }));
  press();
  return { onCreate, press };
}
/** The group ids the relay was asked to make. */
const asked = () => publish.mock.calls.map(([e]) => e.tags.find((t) => t[0] === "h")?.[1]);

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: "a".repeat(64), signerType: "nip07" }));
  store.dispatch(setFeatureEnabled({ feature: FEATURE_DECENTRALIZED_SPACES, enabled: true }));
  let n = 0;
  sign.mockReset().mockImplementation(async (e: UnsignedEvent): Promise<NostrEvent> => ({ ...e, id: String(++n).padStart(64, "0"), sig: "0".repeat(128) }));
  publish.mockReset().mockResolvedValue(answer(true));
  signIn.mockReset();
  vi.spyOn(relayManager, "connect").mockImplementation(() => undefined as never);
  vi.spyOn(relayManager, "isSignInRefused").mockReturnValue(false);
  vi.spyOn(publishOutbox, "record").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); });

describe("CreateSpaceModal (standalone NIP-29 group)", () => {
  it("asks to sign in to the relay again, whatever was answered before", async () => {
    const { onCreate } = create();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(signIn).toHaveBeenCalledWith(HOST);
    expect(signIn).toHaveBeenCalledTimes(1);
  });

  it("shows the relay's refusal and leaves no space behind", async () => {
    publish.mockResolvedValueOnce(answer(false, "restricted: only members can create groups"));
    const { onCreate, press } = create();
    expect((await screen.findByRole("alert")).textContent).toContain("restricted: only members can create groups");
    expect(onCreate).not.toHaveBeenCalled();

    press(); // the relay made nothing, so the next try is a new group
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(asked()).toHaveLength(2);
    expect(asked()[1]).not.toBe(asked()[0]);
  });

  it("sends the same signed event again once the person has signed in", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 200 });
    publish.mockResolvedValueOnce(answer(false, "auth-required: sign in first"));
    const { onCreate } = create();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1][0]).toBe(publish.mock.calls[0][0]);
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it("says what is missing when the sign-in is declined", async () => {
    vi.mocked(relayManager.isSignInRefused).mockReturnValue(true);
    publish.mockResolvedValue(answer(false, "auth-required: sign in first"));
    const { onCreate } = create();
    expect((await screen.findByRole("alert")).textContent).toMatch(/sign in to it.*try again/i);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("makes nothing when the person does not sign the group", async () => {
    sign.mockRejectedValueOnce(new Error("User rejected"));
    const { onCreate } = create();
    expect((await screen.findByRole("alert")).textContent).toContain("User rejected");
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("keeps the space, and the event for later, when the relay does not answer", async () => {
    publish.mockResolvedValue([]);
    const { onCreate } = create();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(publishOutbox.record).toHaveBeenCalledWith(expect.objectContaining({ kind: 9007 }), [HOST]);
  });

  it("keeps a group that the relay made when only its details fail", async () => {
    sign.mockImplementationOnce(async (e: UnsignedEvent) => ({ ...e, id: "1".repeat(64), sig: "0".repeat(128) }))
      .mockRejectedValueOnce(new Error("User rejected"));
    const { onCreate } = create("late hours");
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(sign).toHaveBeenCalledTimes(2);
  });
});
