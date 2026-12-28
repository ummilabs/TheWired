/**
 * Who is in the channel, for the eye: LiveKit lists devices, the sidebar and the
 * counts are about people (docs/VOICE_CONTRACT.md, "Identities").
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { Provider } from "react-redux";

vi.mock("@/features/profile/useProfile", () => ({
  useProfile: (pubkey: string) => ({ profile: { name: `name-${pubkey[0]}` } }),
}));

import { VoiceChannelPreview } from "../VoiceChannelPreview";
import { selectOtherPeopleCount } from "../voiceSelectors";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { addParticipant, setConnectedRoom } from "@/store/slices/voiceSlice";
import type { VoiceParticipant } from "@/types/calling";

const ME = "f".repeat(64);
const A = "a".repeat(64);
const B = "b".repeat(64);

const joins = (identity: string) =>
  store.dispatch(addParticipant({ identity, pubkey: identity.slice(0, 64), displayName: "x" } as VoiceParticipant));

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(
    setConnectedRoom({ room: { spaceId: "s", channelId: "c", roomName: "s:c" }, token: "t", serverUrl: "wss://sfu" }),
  );
});

describe("people in the channel", () => {
  it("someone with two devices is one person, and our own phone is not another", () => {
    for (const identity of [A, `${A}:phone`, B, `${ME}:phone`]) joins(identity);
    expect(selectOtherPeopleCount(store.getState())).toBe(2);

    render(
      <Provider store={store}>
        <VoiceChannelPreview spaceId="s" channelId="c" />
      </Provider>,
    );
    expect(screen.getAllByText(/^name-/).map((el) => el.textContent)).toEqual(["name-f", "name-a", "name-b"]);
  });

  it("a person is still there when the device that stays is not the first one", () => {
    joins(`${A}:phone`);
    expect(selectOtherPeopleCount(store.getState())).toBe(1);
  });
});
