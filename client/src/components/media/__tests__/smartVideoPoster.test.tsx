import { describe, it, expect, vi } from "vitest";
import { render } from "@testing-library/react";

const attach = vi.hoisted(() => vi.fn(() => () => {}));
vi.mock("@/lib/media/hls", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/media/hls")>()),
  attachVideoSource: attach,
}));
import { SmartVideo } from "../SmartVideo";

describe("SmartVideo poster", () => {
  it("a poster whose URL is renewed does not load the video again", () => {
    const url = "https://cdn.example/clip.mp4";
    const { rerender } = render(<SmartVideo url={url} poster="https://img.example/p.jpg?tk=1" />);
    expect(attach).toHaveBeenCalledTimes(1);
    rerender(<SmartVideo url={url} poster="https://img.example/p.jpg?tk=2" />);
    expect(attach).toHaveBeenCalledTimes(1);
  });
});
