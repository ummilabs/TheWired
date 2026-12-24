import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { nip19 } from "nostr-tools";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from "react-router-dom";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { login } from "@/store/slices/identitySlice";

const publish = vi.hoisted(() => ({ signAndPublish: vi.fn() }));
vi.mock("@/lib/nostr/publish", () => publish);

const AUTHOR = "ab".repeat(32);
const addressOf = (dTag: string) => nip19.naddrEncode({ kind: 30023, pubkey: AUTHOR, identifier: dTag });
/** Two articles by the signed-in author, each titled after its `d` tag. */
vi.mock("../useArticle", async () => {
  const { nip19: decoder } = await import("nostr-tools");
  return {
    useArticle: (id: string) => {
      const { identifier: dTag } = decoder.decode(id).data as { identifier: string };
      return { article: { pubkey: "ab".repeat(32), dTag, title: dTag }, raw: null, loading: false, notFound: false };
    },
  };
});
vi.mock("../ArticleReader", () => ({
  ArticleReader: ({ article, onDelete }: { article: { title: string }; onDelete?: () => void }) => (
    <>
      <p>the article {article.title}</p>
      <button onClick={onDelete}>remove</button>
    </>
  ),
}));

import { ArticlePage } from "../ArticlePage";

let navigate: NavigateFunction;
function Router() {
  navigate = useNavigate();
  return null;
}

function openDeleteDialog() {
  const store = createTestStore();
  store.dispatch(login({ pubkey: AUTHOR, signerType: "nip07" }));
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={["/", `/article/${addressOf("my-first")}`]}>
        <Router />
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
    expect(screen.getByText("the article my-first")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("names the article, and does not take the question to the next one a link opens", async () => {
    openDeleteDialog();
    expect(screen.getByRole("alertdialog", { name: 'Delete "my-first"?' })).toBeInTheDocument();

    act(() => void navigate(`/article/${addressOf("my-second")}`));
    expect(screen.getByText("the article my-second")).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("leaves the page alone that a link opened while the signer was still asked", async () => {
    let signed = () => {};
    publish.signAndPublish.mockReturnValue(new Promise<void>((resolve) => (signed = resolve)));
    openDeleteDialog();
    fireEvent.click(screen.getByRole("button", { name: "Delete article" }));

    act(() => void navigate(`/article/${addressOf("my-second")}`));
    await act(async () => signed());
    expect(publish.signAndPublish.mock.calls[0][0].tags).toContainEqual(["a", `30023:${AUTHOR}:my-first`]);
    expect(screen.getByText("the article my-second")).toBeInTheDocument();
  });
});
