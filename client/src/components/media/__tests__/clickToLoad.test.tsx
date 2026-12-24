/** "Load media automatically" off: nothing is asked of a media host before a click. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { loadSettings, saveSettings } from "@/features/settings/appSettingsStore";
import { imageCache } from "@/lib/cache/imageCache";
import { EmbedRenderer } from "@/components/content/EmbedRenderer";
import { matchEmbed } from "@/lib/content/embedPatterns";
import { AnnotationCard } from "@/features/music/AnnotationCard";
import type { MusicAnnotation } from "@/types/music";
import { MediaGallery, SmartImage, SmartVideo } from "..";
import { InlineAudio } from "../InlineAudio";

vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));

let n = 0;
const url = (ext: string) => `https://media.example/${n++}.${ext}`;
const loads = (c: HTMLElement) => c.querySelectorAll("img, video, audio, iframe").length;

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("with the setting on (the default)", () => {
  it("loads at once", () => {
    const { container } = renderWithProviders(<SmartImage url={url("png")} />);
    expect(loads(container)).toBeGreaterThan(0);
  });
});

describe("with the setting off", () => {
  beforeEach(() => saveSettings({ ...loadSettings(), autoLoadMedia: false }));

  it.each([
    ["image", () => <SmartImage url={url("png")} />],
    ["video", () => <SmartVideo url={url("mp4")} />],
    ["audio", () => <InlineAudio src={url("mp3")} />],
  ])("an %s names its host and waits for the click", (what, make) => {
    const { container } = renderWithProviders(make());
    expect(loads(container)).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: `Load ${what} from media.example` }));
    expect(loads(container)).toBeGreaterThan(0);
  });

  it("a gallery neither preloads nor shows its pictures, then shows them together", () => {
    const preload = vi.spyOn(imageCache, "preloadMany").mockImplementation(() => {});
    const media = [url("png"), url("png")].map((u) => ({ type: "image" as const, url: u, matchText: u }));
    const { container } = renderWithProviders(<MediaGallery media={media} />);
    expect(preload).not.toHaveBeenCalled();
    expect(loads(container)).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Load 2 images from media.example" }));
    expect(loads(container)).toBe(2);
  });

  it("does not follow a link the picture sits in", () => {
    renderWithProviders(
      <a href="https://site.example/">
        <SmartImage url={url("png")} />
      </a>,
    );
    // fireEvent answers false when the default action was prevented.
    expect(fireEvent.click(screen.getByRole("button", { name: /^Load image/ }))).toBe(false);
  });

  it("a picture in a music annotation waits too", () => {
    const src = url("png");
    const annotation = { eventId: "e", authorPubkey: "ab".repeat(32), content: `listen\n${src}`, createdAt: 1 };
    renderWithProviders(<AnnotationCard annotation={annotation as MusicAnnotation} isArtistNote={false} />);
    expect(document.body.innerHTML).not.toContain(`src="${src}"`);
    fireEvent.click(screen.getByRole("button", { name: "Load image from media.example" }));
    expect(document.body.innerHTML).toContain(`src="${src}"`);
  });

  it("an embed waits too", () => {
    const { container } = renderWithProviders(<EmbedRenderer embed={matchEmbed("https://youtu.be/dQw4w9WgXcQ")!} />);
    expect(loads(container)).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: /^Load YouTube embed/ }));
    expect(container.querySelector("iframe")).not.toBeNull();
  });

  it("a decrypted attachment is already here and does not wait", () => {
    const { container } = renderWithProviders(<SmartImage url="blob:http://localhost/1" />);
    expect(loads(container)).toBeGreaterThan(0);
  });
});
