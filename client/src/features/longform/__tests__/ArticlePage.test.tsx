import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { nip19 } from "nostr-tools";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { login } from "@/store/slices/identitySlice";

const publish = vi.hoisted(() => ({ signAndPublish: vi.fn() }));
vi.mock("@/lib/nostr/publish", () => publish);

const AUTHOR = "ab".repeat(32);
vi.mock("../useArticle", () => ({
  useArticle: () => ({
    article: { pubkey: "ab".repeat(32), dTag: "my-first" },
    raw: null,
    loading: false,
    notFound: false,
  }),
}));
vi.mock("../ArticleReader", () => ({
  ArticleReader: ({ onDelete }: { onDelete?: () => void }) => (
    <>
      <p>the article</p>
      <button onClick={onDelete}>remove</button>
    </>
  ),
}));

import { ArticlePage } from "../ArticlePage";

function openDeleteDialog() {
  const store = createTestStore();
  store.dispatch(login({ pubkey: AUTHOR, signerType: "nip07" }));
  const address = nip19.naddrEncode({ kind: 30023, pubkey: AUTHOR, identifier: "my-first" });
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={["/", `/article/${address}`]}>
        <Routes>
          <Route path="/" element={<p>where I came from</p>} />
          <Route path="/article/:id" element={<ArticlePage />} />
        </Routes>
      </MemoryRouter>
    </Provider>,
  );
  fireEvent.click(screen.getByText("remove"));
}

beforeEach(() => {
  publish.signAndPublish.mockReset();
});

describe("deleting an article", () => {
  it("asks first, publishes one deletion of its address, and goes back", async () => {
    publish.signAndPublish.mockResolvedValue({});
    openDeleteDialog();
    expect(publish.signAndPublish).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete article" }));
    expect(await screen.findByText("where I came from")).toBeInTheDocument();
    expect(publish.signAndPublish).toHaveBeenCalledTimes(1);
    const [event] = publish.signAndPublish.mock.calls[0];
    expect(event.kind).toBe(5);
    expect(event.tags).toContainEqual(["a", `30023:${AUTHOR}:my-first`]);
  });

  it("says why when it did not work, and stays", async () => {
    publish.signAndPublish.mockRejectedValue(new Error("The signer said no"));
    openDeleteDialog();

    fireEvent.click(screen.getByRole("button", { name: "Delete article" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The signer said no");
    expect(screen.getByText("the article")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });
});
