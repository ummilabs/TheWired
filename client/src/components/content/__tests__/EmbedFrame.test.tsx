import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { matchEmbed } from "@/lib/content/embedPatterns";
import { EmbedFrame } from "../EmbedFrame";

const props = { title: "t", className: "", onError: () => {} };

describe("EmbedFrame", () => {
  it("sandboxes every platform, YouTube included", () => {
    for (const url of ["https://youtu.be/dQw4w9WgXcQ", "https://x.com/jack/status/20"]) {
      const { container, unmount } = render(<EmbedFrame embed={matchEmbed(url)!} {...props} />);
      const sandbox = container.querySelector("iframe")!.getAttribute("sandbox")!;
      expect(sandbox.split(" ").sort()).toEqual(["allow-popups", "allow-same-origin", "allow-scripts"]);
      unmount();
    }
  });

  it("renders nothing for a host that is not on the list", () => {
    const embed = { ...matchEmbed("https://youtu.be/dQw4w9WgXcQ")!, embedUrl: "https://evil.example/" };
    const { container } = render(<EmbedFrame embed={embed} {...props} />);
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("is the only file that frames a page", () => {
    const sources = import.meta.glob<string>("/src/**/*.tsx", { query: "?raw", import: "default", eager: true });
    const framing = Object.keys(sources)
      .filter((f) => !f.includes("__tests__"))
      .filter((f) => /<iframe\s/.test(sources[f]));
    expect(framing).toEqual(["/src/components/content/EmbedFrame.tsx"]);
  });
});
