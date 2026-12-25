import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { addEvent, indexChatMessage } from "@/store/slices/eventsSlice";
import { setActiveChannel, setActiveSpace } from "@/store/slices/spacesSlice";
import { login } from "@/store/slices/identitySlice";
import { useChat } from "../useChat";

vi.mock("@/lib/nostr/publish", () => ({ signAndPublish: vi.fn(), signWithAccount: vi.fn() }));
vi.mock("@/lib/nostr/relayManager", () => ({ relayManager: { onReconnect: vi.fn() } }));

const ME = "a".repeat(64);
const START = 1_760_000_000;

function Probe() {
  const { messages, canEdit } = useChat();
  return <p>{messages.map(({ event }) => `${event.id}:${canEdit(event)}`).join(" ")}</p>;
}

beforeEach(() => { vi.useFakeTimers({ now: START * 1000 }); });
afterEach(() => { vi.useRealTimers(); });

describe("the 15 minute edit window", () => {
  it("closes on time for each own message in a channel where nothing else happens", () => {
    const store = createTestStore();
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(setActiveSpace("space"));
    store.dispatch(setActiveChannel("space:general"));
    const send = (id: string, created_at: number, pubkey = ME) => {
      store.dispatch(addEvent({ id, pubkey, created_at, kind: 9, tags: [], content: id, sig: "" }));
      store.dispatch(indexChatMessage({ groupId: "space:general", eventId: id }));
    };
    send("old", START - 3600);
    send("theirs", START - 700, "b".repeat(64));
    send("first", START - 600);
    send("second", START - 60);
    renderWithProviders(<Probe />, { store });
    expect(screen.getByText("old:false theirs:false first:true second:true")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(302_000); });
    expect(screen.getByText("old:false theirs:false first:false second:true")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(540_000); });
    expect(screen.getByText("old:false theirs:false first:false second:false")).toBeInTheDocument();
  });
});
