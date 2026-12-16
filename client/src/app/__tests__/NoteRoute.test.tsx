/**
 * `/note/:noteId` takes the forms a shared link carries: a hex id, `note1…`
 * and `nevent1…` (whose relay hints help find the note). An article `naddr`
 * goes to the article reader; anything else is "not found", never a REQ for a
 * garbage id.
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { nip19 } from "nostr-tools";
import { NoteRoute } from "../NoteRoute";
import { resolveNoteRoute } from "@/features/profile/noteRoute";

vi.mock("@/features/profile/NoteThreadPage", () => ({
  NoteThreadPage: ({ noteId, relayHints }: { noteId: string; relayHints?: string[] }) => (
    <div data-testid="thread" data-note-id={noteId} data-relays={(relayHints ?? []).join(",")} />
  ),
}));

const ID = "e".repeat(64);
const PK = "a".repeat(64);

function renderAt(path: string) {
  return render(
    <Provider store={createTestStore()}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="note/:noteId" element={<NoteRoute />} />
          <Route path="article/:id" element={<div data-testid="article" />} />
        </Routes>
      </MemoryRouter>
    </Provider>,
  );
}

describe("resolveNoteRoute", () => {
  it("accepts hex, note1 and nevent1", () => {
    expect(resolveNoteRoute(ID)).toEqual({ type: "note", id: ID, relays: [] });
    expect(resolveNoteRoute(nip19.noteEncode(ID))).toEqual({ type: "note", id: ID, relays: [] });
    expect(
      resolveNoteRoute(nip19.neventEncode({ id: ID, author: PK, relays: ["wss://nos.lol", "ws://localhost:7777"] })),
    ).toEqual({ type: "note", id: ID, relays: ["wss://nos.lol"] });
  });

  it("sends an article naddr to the reader, with only safe relay hints", () => {
    const naddr = nip19.naddrEncode({ kind: 30023, pubkey: PK, identifier: "x", relays: [] });
    expect(resolveNoteRoute(naddr)).toEqual({ type: "redirect", path: `/article/${naddr}` });
    const risky = nip19.naddrEncode({
      kind: 30023,
      pubkey: PK,
      identifier: "x",
      relays: ["ws://127.0.0.1:7777", "wss://nos.lol"],
    });
    const clean = nip19.naddrEncode({ kind: 30023, pubkey: PK, identifier: "x", relays: ["wss://nos.lol"] });
    expect(resolveNoteRoute(risky)).toEqual({ type: "redirect", path: `/article/${clean}` });
  });

  it("refuses anything else", () => {
    expect(resolveNoteRoute("garbage")).toBeNull();
    expect(resolveNoteRoute(nip19.npubEncode(PK))).toBeNull();
    expect(resolveNoteRoute(nip19.naddrEncode({ kind: 31683, pubkey: PK, identifier: "x", relays: [] }))).toBeNull();
  });
});

describe("NoteRoute", () => {
  it("opens a hex id", async () => {
    renderAt(`/note/${ID}`);
    expect((await screen.findByTestId("thread")).dataset.noteId).toBe(ID);
  });

  it("opens a note1 id", async () => {
    renderAt(`/note/${nip19.noteEncode(ID)}`);
    expect((await screen.findByTestId("thread")).dataset.noteId).toBe(ID);
  });

  it("opens an nevent1 with its relay hints", async () => {
    renderAt(`/note/${nip19.neventEncode({ id: ID, author: PK, relays: ["wss://relay.damus.io"] })}`);
    const thread = await screen.findByTestId("thread");
    expect(thread.dataset.noteId).toBe(ID);
    expect(thread.dataset.relays).toBe("wss://relay.damus.io");
  });

  it("sends an article naddr to the reader", async () => {
    renderAt(`/note/${nip19.naddrEncode({ kind: 30023, pubkey: PK, identifier: "x", relays: [] })}`);
    expect(await screen.findByTestId("article")).toBeTruthy();
  });

  it("says not found for a garbage id", () => {
    renderAt("/note/garbage");
    expect(screen.getByText("This note could not be found.")).toBeTruthy();
    expect(screen.queryByTestId("thread")).toBeNull();
  });
});
