/**
 * Pictures a post brings along without being its media: custom emoji, music
 * covers, invite and link cards. With "Load media automatically" off none of
 * them is asked for; the card keeps its placeholder.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { loadSettings, saveSettings } from "@/features/settings/appSettingsStore";
import { addTrack } from "@/store/slices/musicSlice";
import { PollTrackChip } from "@/features/polls/PollTrackChip";
import type { MusicTrack } from "@/types/music";
import { InviteCard } from "../InviteCard";
import { MusicEmbedCard } from "../MusicEmbedCard";
import { RichContent } from "../RichContent";

const COVER = "https://covers.example/c.png";
const PUBKEY = "ab".repeat(32);

vi.mock("@/lib/api/invites", () => ({
  getInviteWithPreview: async () => ({
    data: { spaceId: "s", space: { name: "Some space", picture: "https://covers.example/c.png", memberCount: 2 } },
  }),
}));

const track = {
  addressableId: `31683:${PUBKEY}:t`,
  eventId: "e",
  pubkey: PUBKEY,
  title: "Some song",
  artist: "Someone",
  artistPubkeys: [],
  featuredArtists: [],
  collaborators: [],
  hashtags: [],
  imageUrl: COVER,
  visibility: "public",
  variants: [{ url: "https://audio.example/a.mp3" }],
  createdAt: 1,
} as unknown as MusicTrack;

function withTrack() {
  const store = createTestStore();
  store.dispatch(addTrack(track));
  return { store };
}

const cases: [string, string, string, () => void][] = [
  [
    "custom emoji",
    COVER,
    ":blob:",
    () => void renderWithProviders(<RichContent content="hi :blob: there" emojiTags={[["emoji", "blob", COVER]]} />),
  ],
  [
    "music card row",
    COVER,
    "Some song",
    () => void renderWithProviders(<MusicEmbedCard kind={31683} pubkey={PUBKEY} identifier="t" variant="row" />, withTrack()),
  ],
  [
    "music card poster",
    COVER,
    "Some song",
    () => void renderWithProviders(<MusicEmbedCard kind={31683} pubkey={PUBKEY} identifier="t" variant="poster" />, withTrack()),
  ],
  [
    "poll track chip",
    COVER,
    "Some song",
    () =>
      void renderWithProviders(
        <PollTrackChip trackRef={{ kind: 31683, pubkey: PUBKEY, identifier: "t" } as never} fallbackLabel="x" />,
        withTrack(),
      ),
  ],
  ["invite card", COVER, "Some space", () => void renderWithProviders(<InviteCard code="abc" />)],
  [
    "live video link",
    "https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    "YouTube",
    () => void renderWithProviders(<RichContent content="https://www.youtube.com/live/dQw4w9WgXcQ" />),
  ],
];

beforeEach(() => {
  localStorage.clear();
  saveSettings({ ...loadSettings(), autoLoadMedia: true });
});

describe.each(cases)("%s", (_name, src, text, show) => {
  it("shows its picture while media loads automatically", async () => {
    show();
    await vi.waitFor(() => expect(document.querySelector(`img[src="${src}"]`)).not.toBeNull());
  });

  it("asks for nothing with the setting off, and still says what it is", async () => {
    saveSettings({ ...loadSettings(), autoLoadMedia: false });
    show();
    expect(await screen.findByText(new RegExp(text))).toBeTruthy();
    expect(document.querySelector("img")).toBeNull();
    expect(document.body.innerHTML).not.toContain(src);
  });
});
