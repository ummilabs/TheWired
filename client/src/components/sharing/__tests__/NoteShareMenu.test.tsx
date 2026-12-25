/**
 * "Copy link" copies a web link people can open anywhere (soot, a browser,
 * another nostr client); "Copy note ID" keeps the `nostr:` form. Neither ever
 * carries a ws:// dev relay.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { nip19 } from "nostr-tools";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { NoteShareMenu } from "../NoteShareMenu";
import { noteSeenOn, resetSeenOn } from "@/lib/nostr/seenOn";
import { PUBLIC_RELAY_HINT, PUBLIC_WEB_ORIGIN } from "@/lib/publicLinks";
import type { NostrEvent } from "@/types/nostr";

const copied = vi.hoisted(() => ({ text: [] as string[] }));
vi.mock("@/lib/clipboard", () => ({
  copyToClipboard: async (text: string) => {
    copied.text.push(text);
    return true;
  },
}));

const ID = "e".repeat(64);
const PK = "a".repeat(64);

function event(over: Partial<NostrEvent> = {}): NostrEvent {
  return { id: ID, pubkey: PK, kind: 1, created_at: 1, tags: [], content: "hi", sig: "f".repeat(128), ...over };
}

function openMenu(props: Partial<Parameters<typeof NoteShareMenu>[0]> = {}) {
  const anchor = document.createElement("button");
  document.body.appendChild(anchor);
  renderWithProviders(<NoteShareMenu event={event()} anchorEl={anchor} onClose={() => {}} {...props} />);
}

function decodeLast(prefix: string): nip19.DecodedResult {
  const text = copied.text[copied.text.length - 1];
  expect(text.startsWith(prefix)).toBe(true);
  return nip19.decode(text.slice(prefix.length));
}

beforeEach(() => {
  copied.text = [];
  resetSeenOn();
});

describe("NoteShareMenu", () => {
  it("copies a web link on the public origin", () => {
    openMenu();
    fireEvent.click(screen.getByText("Copy link"));
    const decoded = decodeLast(`${PUBLIC_WEB_ORIGIN}/`);
    expect(decoded.type).toBe("nevent");
    if (decoded.type !== "nevent") return;
    expect(decoded.data).toMatchObject({ id: ID, author: PK, kind: 1, relays: [PUBLIC_RELAY_HINT] });
  });

  it("puts the relay the note was seen on first", () => {
    noteSeenOn(event(), "wss://relay.damus.io/");
    openMenu();
    fireEvent.click(screen.getByText("Copy link"));
    const decoded = decodeLast(`${PUBLIC_WEB_ORIGIN}/`);
    expect(decoded.type === "nevent" && decoded.data.relays).toEqual(["wss://relay.damus.io", PUBLIC_RELAY_HINT]);
  });

  it("drops a ws:// space host relay from the link", () => {
    openMenu({ relays: ["ws://localhost:7777"] });
    fireEvent.click(screen.getByText("Copy link"));
    const decoded = decodeLast(`${PUBLIC_WEB_ORIGIN}/`);
    expect(decoded.type === "nevent" && decoded.data.relays).toEqual([PUBLIC_RELAY_HINT]);
  });

  it("links an article by its address", () => {
    const anchor = document.createElement("button");
    renderWithProviders(
      <NoteShareMenu event={event({ kind: 30023, tags: [["d", "post"]] })} anchorEl={anchor} onClose={() => {}} />,
    );
    fireEvent.click(screen.getByText("Copy link"));
    const decoded = decodeLast(`${PUBLIC_WEB_ORIGIN}/`);
    expect(decoded.type === "naddr" && decoded.data).toEqual({
      kind: 30023,
      pubkey: PK,
      identifier: "post",
      relays: [PUBLIC_RELAY_HINT],
    });
  });

  it("copies the nostr: ref for a kind the share page doesn't show, with no duplicate item", () => {
    openMenu({ event: event({ kind: 1068 }) });
    expect(screen.queryByText("Copy note ID")).toBeNull();
    fireEvent.click(screen.getByText("Copy link"));
    const decoded = decodeLast("nostr:");
    expect(decoded.type === "nevent" && decoded.data).toMatchObject({ id: ID, kind: 1068 });
  });

  it("copies the nostr: ref for a note posted in a space, with the space's relay", () => {
    openMenu({ event: event({ tags: [["h", "space-1"]] }), relays: ["ws://192.168.1.4:7787"] });
    expect(screen.queryByText("Copy note ID")).toBeNull();
    fireEvent.click(screen.getByText("Copy link"));
    const decoded = decodeLast("nostr:");
    expect(decoded.type === "nevent" && decoded.data).toMatchObject({
      id: ID,
      relays: ["ws://192.168.1.4:7787", PUBLIC_RELAY_HINT],
    });
  });

  it("keeps a space's host relay in the note id even when it isn't public", () => {
    openMenu({ relays: ["ws://192.168.1.4:7787"] });
    fireEvent.click(screen.getByText("Copy note ID"));
    const decoded = decodeLast("nostr:");
    expect(decoded.type === "nevent" && decoded.data.relays).toEqual(["ws://192.168.1.4:7787", PUBLIC_RELAY_HINT]);
  });

  it("copies the nostr: form as the note id", () => {
    openMenu();
    fireEvent.click(screen.getByText("Copy note ID"));
    const decoded = decodeLast("nostr:");
    expect(decoded.type === "nevent" && decoded.data).toMatchObject({ id: ID, relays: [PUBLIC_RELAY_HINT] });
  });

  it.each([
    ["Forward to DM", "Forward to"],
    ["Share to a space", "Share to Space"],
  ])("%s brings its dialog, which loads then, and Escape ends the whole thing", async (item, title) => {
    const onClose = vi.fn();
    openMenu({ onClose });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByText(item));
    expect(await screen.findByRole("dialog", { name: title })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onClose).toHaveBeenCalled();
  });
});
