/**
 * The music a note ends with is drawn as its music in a space thread and in
 * the parent shown above a reply, as on every other note: a card of its own,
 * never an address in the text.
 */
import { fireEvent, screen } from "@testing-library/react";
import { nip19 } from "nostr-tools";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeTrack } from "@/__tests__/fixtures/music";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { NostrEvent } from "@/types/nostr";

vi.mock("@/lib/api/music", () => ({ resolveMusic: vi.fn(() => new Promise(() => {})) }));
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("@/features/music/useAudioPlayer", () => ({
  useAudioPlayer: () => ({
    play: vi.fn(), playQueue: vi.fn(), togglePlay: vi.fn(), player: { currentTrackId: null, isPlaying: false },
  }),
}));

import { ProfileNoteCard } from "@/features/profile/NoteCard";
import { ThreadView } from "@/features/spaces/notes/ThreadView";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { addEvent, indexReply } from "@/store/slices/eventsSlice";
import { addTrack } from "@/store/slices/musicSlice";
import { createTestStore } from "@/__tests__/helpers/createTestStore";

const LUNA = "a".repeat(64);
const night = makeTrack(LUNA, "night", { title: "Night Drive", artist: "Luna", duration: 65 });
const ref = `nostr:${nip19.naddrEncode({ kind: 31683, pubkey: LUNA, identifier: "night" })}`;
const note = (id: string, content: string, tags: string[][] = []): NostrEvent => ({
  id: id.repeat(64), pubkey: LUNA, created_at: 1_700_000_000, kind: 1, tags, content, sig: "",
});

function storeWith(...events: NostrEvent[]) {
  const store = createTestStore();
  store.dispatch(addTrack(night));
  for (const event of events) store.dispatch(addEvent(event));
  return store;
}

beforeEach(() => {
  vi.spyOn(subscriptionManager, "subscribe").mockReturnValue("sub");
  vi.spyOn(subscriptionManager, "close").mockImplementation(() => {});
});

describe("music in a note", () => {
  it("is a card under the words of a reply in a space thread", () => {
    const root = note("1", "What are you playing?");
    const reply = note("2", `On repeat all week\n\n${ref}`, [["e", root.id, "", "root"]]);
    const store = storeWith(root, reply);
    store.dispatch(indexReply({ parentEventId: root.id, eventId: reply.id }));
    renderWithProviders(<ThreadView eventId={root.id} expanded onToggle={() => {}} />, { store });

    const words = screen.getByText("On repeat all week").closest(".text-body")!;
    expect(words.textContent).toBe("On repeat all week");
    expect(words.contains(screen.getByText("Night Drive"))).toBe(false);
  });

  it("is a compact card below the shortened text of a reply's parent", () => {
    // Long enough that cutting the raw content short would cut the address in two
    const parent = note("3", `${"la ".repeat(80)}\n\n${ref}`);
    const reply = note("4", "Same here", [["e", "1".repeat(64), "", "root"], ["e", parent.id, "", "reply"]]);
    renderWithProviders(
      <ProfileNoteCard item={{ event: reply, repostedEventId: null, reposterPubkey: null }} showThreadContext />,
      { store: storeWith(parent, reply) },
    );
    fireEvent.click(screen.getByText("View parent post"));

    // The artist and the kind on one line is the compact shape
    expect(screen.getByText("Luna · Track · 1:05").closest(".line-clamp-4")).toBeNull();
    expect(document.body.textContent).not.toContain("naddr1");
  });
});
