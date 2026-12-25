/**
 * Cover previews in the upload form. The browser keeps an image in memory for
 * as long as an object URL made from it is not revoked, so there is one per
 * cover, and none is left when the form is gone.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { login } from "@/store/slices/identitySlice";

const picture = { format: "image/png", data: new Uint8Array([1, 2, 3]), type: "Cover (front)" };
vi.mock("music-metadata", () => ({
  parseBlob: async () => ({ common: { title: "Night Drive", picture: [picture] }, format: { duration: 201 } }),
}));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));

import { cleanupTrackCovers, parseTrackFiles, readAudioMetadata } from "../trackFileParser";
import { UploadTrackModal } from "../UploadTrackModal";

const mp3 = () => new File([new Uint8Array([1])], "01 - Night Drive.mp3", { type: "audio/mpeg" });
const png = (name: string) => new File([new Uint8Array([1])], name, { type: "image/png" });

let made = 0;
const live = new Set<string>();
URL.createObjectURL = () => {
  const url = `blob:cover-${++made}`;
  live.add(url);
  return url;
};
URL.revokeObjectURL = (url) => void live.delete(url);

function renderForm() {
  const view = renderWithProviders(<UploadTrackModal open onClose={() => {}} />);
  act(() => void view.store.dispatch(login({ pubkey: "e".repeat(64), signerType: "nip07" })));
  return view;
}
const pick = (accept: string, file: File) =>
  fireEvent.change(document.body.querySelector(`input[type="file"][accept*="${accept}"]`)!, { target: { files: [file] } });
const shown = () => screen.getByAltText("Cover").getAttribute("src");

beforeEach(() => {
  made = 0;
  live.clear();
});

describe("the cover preview of the upload form", () => {
  it("is one URL however often the form renders, and goes when another cover is chosen", () => {
    const view = renderForm();
    pick("image/", png("one.png"));
    for (const title of ["N", "Ni", "Nig"]) {
      fireEvent.change(screen.getByPlaceholderText("Track title"), { target: { value: title } });
    }
    expect([made, shown()]).toEqual([1, "blob:cover-1"]);

    pick("image/", png("two.png"));
    expect([shown(), [...live]]).toEqual(["blob:cover-2", ["blob:cover-2"]]);
    view.unmount();
    expect([...live]).toEqual([]);
  });

  it("leaves nothing behind for a cover that came with the audio file", async () => {
    const view = renderForm();
    pick(".mp3", mp3());
    await screen.findByAltText("Cover");
    expect(screen.getByText("Embedded cover (click to replace)")).toBeTruthy();
    expect([...live]).toEqual([shown()]);
    view.unmount();
    expect([...live]).toEqual([]);
  });
});

describe("the tag reader", () => {
  it("makes no preview for a caller that shows none, and one per file for the project form", async () => {
    expect((await readAudioMetadata(mp3())).coverArt).toMatchObject({ name: "cover-01 - Night Drive.png", type: "image/png" });
    expect(made).toBe(0);
    const tracks = await parseTrackFiles([mp3(), mp3()]);
    expect(tracks.map((t) => t.embeddedCover?.objectUrl)).toEqual([...live]);
    cleanupTrackCovers(tracks);
    expect([...live]).toEqual([]);
  });
});
