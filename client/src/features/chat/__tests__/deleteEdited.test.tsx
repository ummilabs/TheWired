import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import type { UnsignedEvent } from "@/types/nostr";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { addEvent, indexChatMessage } from "@/store/slices/eventsSlice";
import { setActiveChannel, setActiveSpace, setSpaces } from "@/store/slices/spacesSlice";
import { login } from "@/store/slices/identitySlice";

const sent = vi.hoisted(() => [] as UnsignedEvent[]);
const keep = vi.hoisted(() => async (e: unknown) => {
  sent.push(e as never);
  return { ...(e as object), id: `sent-${sent.length}`, sig: "" };
});
vi.mock("@/lib/nostr/publish", () => ({ signAndPublish: keep, signWithAccount: keep }));
vi.mock("@/lib/nostr/relayManager", () => ({
  relayManager: {
    onReconnect: vi.fn(),
    connect: vi.fn(),
    publishWithConfirmation: async (_: unknown, urls: string[]) => urls.map((url) => ({ relayUrl: url, url, success: true, message: "" })),
  },
}));

import { useChat } from "../useChat";

const ME = "a".repeat(64);
const OTHER = "b".repeat(64);
const NOW = Math.floor(Date.now() / 1000);

function Probe() {
  const { deleteMessageForEveryone, modDeleteMessage } = useChat();
  return (
    <>
      <button onClick={() => void deleteMessageForEveryone("mine")}>delete mine</button>
      <button onClick={() => void modDeleteMessage("theirs").catch(() => {})}>delete theirs</button>
    </>
  );
}

beforeEach(() => { sent.length = 0; });

describe("deleting a message that was changed", () => {
  const edit = (id: string, of: string, pubkey: string) => ({
    id, pubkey, created_at: NOW, kind: 9, tags: [["h", "space"], ["e", of, "", "edit"]], content: id, sig: "",
  });
  it.each([
    ["delete mine", 5, ["mine", "x1", "x2"]],
    ["delete theirs", 9005, ["theirs", "y1"]],
  ])("%s: names its author's edits too, nobody else's", async (button, kind, ids) => {
    const store = createTestStore();
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(setSpaces([{ id: "space", name: "s", hostRelay: "wss://r.example", mode: "read-write" } as never]));
    store.dispatch(setActiveSpace("space"));
    store.dispatch(setActiveChannel("space:general"));
    for (const [id, pubkey] of [["mine", ME], ["theirs", OTHER]]) {
      store.dispatch(addEvent({ id, pubkey, created_at: NOW - 60, kind: 9, tags: [["h", "space"]], content: id, sig: "" }));
      store.dispatch(indexChatMessage({ groupId: "space:general", eventId: id }));
    }
    for (const e of [edit("x1", "mine", ME), edit("x2", "mine", ME), edit("z1", "mine", OTHER), edit("y1", "theirs", OTHER)]) {
      store.dispatch(addEvent(e));
    }
    renderWithProviders(<Probe />, { store });
    await act(async () => void fireEvent.click(screen.getByText(button)));
    const deletion = sent.find((e) => e.kind === kind)!;
    expect(deletion.tags.filter((t) => t[0] === "e").map((t) => t[1])).toEqual(ids);
  });
});
