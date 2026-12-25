import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../client", () => ({ api: vi.fn().mockResolvedValue({ data: [] }) }));

import { api } from "../client";
import { getTrending } from "../feeds";
import { searchPosts } from "../search";

describe("public posts", () => {
  beforeEach(() => vi.mocked(api).mockClear());

  it("asks for one kind of post, unsigned: the gateway compares the signed URL without its query", async () => {
    await getTrending({ type: "media", limit: 30 });
    expect(api).toHaveBeenLastCalledWith("/feeds/trending?type=media&limit=30", { auth: false });
    await searchPosts("a & b", { type: "article", limit: 30 });
    expect(api).toHaveBeenLastCalledWith("/search?q=a+%26+b&type=article&limit=30", { auth: false });
  });
});
