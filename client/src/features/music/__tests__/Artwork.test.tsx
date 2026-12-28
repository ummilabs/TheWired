import { beforeEach, describe, it, expect, vi } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { makeAlbum, makeTrack } from "@/__tests__/fixtures/music";
import { ownBlossomOrigin } from "@/lib/api/blossom";
import { addAlbum, addTrack } from "@/store/slices/musicSlice";
import type { MusicAlbum, MusicTrack } from "@/types/music";

const h = vi.hoisted(() => ({ grant: "v1.me" as string | null }));
vi.mock("@/lib/media/mediaGrant", () => ({
  useMediaGrant: () => h.grant,
  getMediaGrant: () => h.grant,
  ensureMediaGrant: async () => h.grant,
  forceRefreshMediaGrant: async () => h.grant,
}));

import { Artwork } from "../Artwork";
import { CoverImage } from "../CoverImage";
import { FolderCover } from "../FolderCover";

const image = (container: HTMLElement) => container.querySelector("img");
const address = (container: HTMLElement) => image(container)?.getAttribute("src");

beforeEach(() => {
  h.grant = "v1.me";
});

describe("Artwork", () => {
  it("renders the cover when there is one", () => {
    renderWithProviders(<Artwork src="https://example.test/cover.jpg" title="concrete psalms" />);
    const img = screen.getByRole("img", { name: "concrete psalms" }) as HTMLImageElement;
    expect(img.tagName).toBe("IMG");
    expect(img.getAttribute("src")).toBe("https://example.test/cover.jpg");
  });

  it("prints the title on a blank sleeve when there is no cover", () => {
    renderWithProviders(<Artwork src={undefined} title="basement two" />);
    expect(screen.queryByRole("img", { name: "basement two" })?.tagName).toBe("DIV");
    expect(screen.getByText("basement two")).toBeTruthy();
  });

  it("falls back to the sleeve when the image fails to load", async () => {
    const { container } = renderWithProviders(<Artwork src="https://example.test/dead.jpg" title="b project" />);
    fireEvent.error(image(container)!);
    expect(image(container)).toBeNull();
    expect(screen.getByText("b project")).toBeTruthy();
  });

  it("retries when the cover URL changes after a failure", () => {
    const { container, rerender } = renderWithProviders(<Artwork src="https://example.test/dead.jpg" title="t" />);
    fireEvent.error(image(container)!);
    rerender(<Artwork src="https://example.test/new.jpg" title="t" />);
    expect(address(container)).toBe("https://example.test/new.jpg");
  });

  it("keeps the title off thumbnails too small to hold it", () => {
    renderWithProviders(<Artwork src={null} title="tiny" compact />);
    expect(screen.queryByText("tiny")).toBeNull();
  });
});

describe("the cover of a release that isn't public", () => {
  const ME = "a".repeat(64);
  const cover = `${ownBlossomOrigin()}/${"c".repeat(64)}.jpg`;
  const draw = (release: MusicTrack | MusicAlbum, ui: React.ReactElement) => {
    const view = renderWithProviders(ui);
    view.store.dispatch("trackRefs" in release ? addAlbum(release) : addTrack(release));
    return view;
  };

  it.each([
    ["Artwork", <Artwork key="a" src={cover} title="t" />],
    ["CoverImage", <CoverImage key="c" src={cover} alt="t" />],
    ["FolderCover", <FolderCover key="f" uri={cover} className="h-4" />],
  ])("is asked for in the viewer's name by %s", async (_name, ui) => {
    const { container } = draw(makeTrack(ME, "secret", { visibility: "private", imageUrl: cover }), ui);
    await waitFor(() => expect(address(container)).toBe(`${cover}?tk=v1.me`));
  });

  it("covers a members-only project's, whichever of its tracks shows it", async () => {
    const { container } = draw(
      makeAlbum(ME, "lp", { visibility: "space", spaceIds: ["s"], imageUrl: cover }),
      <Artwork src={cover} title="t" />,
    );
    await waitFor(() => expect(address(container)).toBe(`${cover}?tk=v1.me`));
  });

  it("is asked for once the viewer's grant is there", async () => {
    h.grant = null;
    const { container, rerender, store } = renderWithProviders(<CoverImage src={cover} alt="t" />);
    store.dispatch(addTrack(makeTrack(ME, "secret", { visibility: "private", imageUrl: cover })));
    h.grant = "v1.me";
    rerender(<CoverImage src={cover} alt="t" />);
    await waitFor(() => expect(address(container)).toBe(`${cover}?tk=v1.me`));
  });

  it("leaves a public cover's address alone, and never names the viewer to another server", () => {
    const open = draw(makeTrack(ME, "open", { imageUrl: cover }), <Artwork src={cover} title="t" />);
    expect(address(open.container)).toBe(cover);
    const elsewhere = `https://other.example/${"c".repeat(64)}.jpg`;
    const foreign = draw(
      makeTrack(ME, "secret", { visibility: "private", imageUrl: elsewhere }),
      <Artwork src={elsewhere} title="t" />,
    );
    expect(address(foreign.container)).toBe(elsewhere);
  });
});
