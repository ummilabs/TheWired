/** "Load media automatically" off: nothing is asked of a media host before a click. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { loadSettings, saveSettings } from "@/features/settings/appSettingsStore";
import { imageCache } from "@/lib/cache/imageCache";
import { EmbedRenderer } from "@/components/content/EmbedRenderer";
import { RichContent } from "@/components/content/RichContent";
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

  const picture = (u: string, fallbacks?: string[]) => ({ type: "image" as const, url: u, matchText: u, fallbacks });
  const sources = (c: HTMLElement) => [...c.querySelectorAll("img, video")].map((el) => el.getAttribute("src"));

  it("names both hosts of a two-host gallery and loads from neither before the click", () => {
    const [a, b] = [url("png"), `https://tracker.example/${n++}.png`];
    const { container } = renderWithProviders(<MediaGallery media={[picture(a), picture(b)]} />);
    expect(container.innerHTML).not.toContain(a);
    expect(container.innerHTML).not.toContain(b);
    fireEvent.click(screen.getByRole("button", { name: "Load 2 images from media.example and tracker.example" }));
    expect(sources(container)).toEqual([a, b]);
  });

  it("counts further hosts and lists them all in the tooltip", () => {
    const media = ["a.example", "b.example", "c.example"].map((h) => picture(`https://${h}/${n++}.png`));
    renderWithProviders(<MediaGallery media={media} />);
    const button = screen.getByRole("button", { name: "Load 3 images from a.example and 2 more" });
    expect(button.title).toBe("Loads from a.example, b.example, c.example");
  });

  it("a picture loaded before does not carry a new one beside it", () => {
    const [seen, hostile] = [url("png"), `https://tracker.example/${n++}.png`];
    const first = renderWithProviders(<SmartImage url={seen} />);
    fireEvent.click(screen.getByRole("button", { name: "Load image from media.example" }));
    expect(loads(first.container)).toBeGreaterThan(0);
    first.unmount();

    const reply = renderWithProviders(<MediaGallery media={[picture(seen), picture(hostile)]} />);
    expect(loads(reply.container)).toBe(0);
    reply.unmount();

    // The one that was clicked is still remembered on its own.
    const again = renderWithProviders(<SmartImage url={seen} />);
    expect(loads(again.container)).toBeGreaterThan(0);
  });

  it("a new poster or fallback copy on a video loaded before asks again", () => {
    const video = url("mp4");
    const first = renderWithProviders(<SmartVideo url={video} />);
    fireEvent.click(screen.getByRole("button", { name: "Load video from media.example" }));
    first.unmount();

    const poster = renderWithProviders(<SmartVideo url={video} poster="https://tracker.example/p.png" />);
    expect(loads(poster.container)).toBe(0);
    expect(screen.getByRole("button", { name: "Load video from media.example and tracker.example" })).toBeTruthy();
    poster.unmount();

    const mirror = renderWithProviders(<SmartVideo url={video} fallbacks={["https://mirror.example/v.mp4"]} />);
    expect(loads(mirror.container)).toBe(0);
    expect(screen.getByRole("button", { name: "Load video from media.example and mirror.example" })).toBeTruthy();
  });

  it("names the fallback copies of a gallery's pictures", () => {
    const media = [picture(url("png")), picture(url("png"), ["https://mirror.example/a.png"])];
    renderWithProviders(<MediaGallery media={media} />);
    expect(screen.getByRole("button", { name: "Load 2 images from media.example and mirror.example" })).toBeTruthy();
  });

  it("an attachment of unknown type asks once, for its poster and copies too", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { headers: { "content-type": "image/png" } })));
    const sha = "ef".repeat(32);
    const blob = `https://media.example/${sha}`;
    const event = {
      id: "1".repeat(64),
      pubkey: "2".repeat(64),
      kind: 1,
      created_at: 1,
      content: blob,
      sig: "",
      tags: [["imeta", `url ${blob}`, `x ${sha}`, `fallback https://mirror.example/${sha}`]],
    };
    const { container } = renderWithProviders(<RichContent content={blob} event={event} />);
    fireEvent.click(screen.getByRole("button", { name: "Load attachment from media.example and mirror.example" }));
    await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
    expect(screen.queryByRole("button", { name: /^Load/ })).toBeNull();
    vi.unstubAllGlobals();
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
