import { describe, it, expect, vi } from "vitest";
import { screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { BUILTIN_EMOJI } from "@/features/emoji/customEmoji";
import { RichContent } from "../RichContent";

vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));

const A = "https://cdn.example.com/a.jpg";
const B = "https://cdn.example.com/b.jpg";

describe("RichContent message layout", () => {
  it("draws the text first and its images below as one grid", () => {
    const { container } = renderWithProviders(
      <RichContent content={`Three from the trip:\n${A}\n${B}`} layout="message" />,
    );
    const text = container.querySelector(".whitespace-pre-wrap") as HTMLElement;
    expect(text.textContent).toBe("Three from the trip:");
    // The text comes before the media.
    const grid = container.querySelector(".grid") as HTMLElement;
    expect(text.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Two images → the grid (tiles are buttons that open the lightbox).
    const tiles = container.querySelectorAll("button img");
    expect([...tiles].map((i) => i.getAttribute("src"))).toEqual([A, B]);
    expect(container.querySelector(".grid")).not.toBeNull();
  });

  it("reserves a single image's box from its imeta dim", () => {
    const event = { tags: [["imeta", `url ${A}`, "m image/jpeg", "dim 1080x1920"]], pubkey: "a".repeat(64) };
    const { container } = renderWithProviders(<RichContent content={A} event={event} layout="message" />);
    const card = container.querySelector("img")?.parentElement as HTMLElement;
    // Portrait: as tall as the chat box allows, width from the shape.
    expect(card.style.width).toBe(`${Math.round(352 * (1080 / 1920))}px`);
    expect(parseFloat(card.style.aspectRatio)).toBeCloseTo(1080 / 1920);
  });

  it("draws custom emoji big only when a few of them are the whole message", () => {
    const tags = [["emoji", "cat", A], ["emoji", "dog", B]];
    const big = (content: string, layout: "message" | "flow" = "message") => {
      const { container, unmount } = renderWithProviders(<RichContent content={content} emojiTags={tags} layout={layout} />);
      const sizes = [...container.querySelectorAll("img")].map((i) => i.classList.contains("h-11"));
      unmount();
      return sizes;
    };
    expect(big(":cat: :dog:")).toEqual([true, true]);
    expect(big(":cat::dog:")).toEqual([true, true]);
    expect(big("hi :cat:")).toEqual([false]);
    expect(big(":cat: :nobody:")).toEqual([false]);
    expect(big(Array(7).fill(":cat:").join(" "))).not.toContain(true);
    expect(big(":cat:", "flow")).toEqual([false]);
  });

  it("a big built-in emoji moves once, for people who didn't ask for less motion", () => {
    const { shortcode, url } = BUILTIN_EMOJI[0];
    const motion = (content: string, tags: string[][]) => {
      const { container, unmount } = renderWithProviders(<RichContent content={content} emojiTags={tags} layout="message" />);
      const source = container.querySelector("source");
      unmount();
      return source && [source.srcset, source.media];
    };
    const ours = [["emoji", shortcode, url]];
    expect(motion(`:${shortcode}:`, ours)).toEqual([
      expect.stringMatching(/^\/emoji\/soot\/motion\/\w+\.webp$/),
      "(prefers-reduced-motion: no-preference)",
    ]);
    expect(motion(`hi :${shortcode}:`, ours)).toBeNull();
    expect(motion(`:${shortcode}:`, [["emoji", shortcode, B]])).toBeNull();
  });

  it("flow layout keeps media in place", () => {
    renderWithProviders(<RichContent content={`hi ${A} there`} />);
    expect(screen.getByText(/there/)).toBeTruthy();
    expect(document.querySelectorAll(".grid")).toHaveLength(0);
  });
});
