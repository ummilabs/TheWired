/** What the full-size players offer: a real Like, and a way out of a failed source. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EnhancedVideoPlayer } from "../EnhancedVideoPlayer";
import { VideoPlayer } from "../VideoPlayer";

const SRC = "https://cdn.example/clip.mp4";

describe("EnhancedVideoPlayer controls", () => {
  it("offers no control that has nothing behind it", () => {
    render(<EnhancedVideoPlayer src={SRC} />);
    for (const title of ["Like", "Dislike", "Favorite", "Add to Playlist", "Zap author"]) {
      expect(screen.queryByTitle(title)).toBeNull();
    }
  });

  it("Like shows the state it is given and calls the action once while it is running", async () => {
    let finish!: () => void;
    const onLike = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const { rerender } = render(<EnhancedVideoPlayer src={SRC} onLike={onLike} />);
    const button = screen.getByRole("button", { name: "Like" });
    expect(button).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onLike).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    // Pressing it changed nothing by itself: the state is the store's.
    expect(button).toHaveAttribute("aria-pressed", "false");
    rerender(<EnhancedVideoPlayer src={SRC} onLike={onLike} liked />);
    expect(button).toHaveAttribute("aria-pressed", "true");
  });

  it("says so when the like could not be sent", async () => {
    render(<EnhancedVideoPlayer src={SRC} onLike={() => Promise.reject(new Error("refused"))} />);
    fireEvent.click(screen.getByRole("button", { name: "Like" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Not sent");
    expect(screen.getByRole("button", { name: "Like" })).toBeEnabled();
  });
});

describe.each([
  ["EnhancedVideoPlayer", EnhancedVideoPlayer],
  ["VideoPlayer", VideoPlayer],
])("%s with a source that fails", (_name, Player) => {
  const play = vi.fn(() => Promise.resolve());
  const realPlay = HTMLMediaElement.prototype.play;
  beforeEach(() => {
    play.mockClear();
    HTMLMediaElement.prototype.play = play;
  });
  afterEach(() => {
    HTMLMediaElement.prototype.play = realPlay;
  });

  it("shows a message; Try again attaches the source again and carries on from the same place", async () => {
    const { container } = render(<Player src={SRC} />);
    const video = container.querySelector("video")!;
    Object.defineProperty(video, "duration", { configurable: true, get: () => 60 });
    video.currentTime = 12;
    fireEvent.timeUpdate(video);
    fireEvent.error(video);
    expect(screen.getByRole("alert")).toHaveTextContent("This video could not be played.");

    video.removeAttribute("src");
    video.currentTime = 0;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(video.getAttribute("src")).toBe(SRC));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(12);
    expect(play).toHaveBeenCalled();
  });

  it("another video starts without the previous one's message", () => {
    const { container, rerender } = render(<Player src={SRC} />);
    fireEvent.error(container.querySelector("video")!);
    rerender(<Player src="https://cdn.example/other.mp4" />);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
