import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { getDB } from "@/lib/db/database";
import { getDraftsForAccount } from "@/lib/db/articleDraftStore";
import { AIPublishMenu } from "@/features/ai/publish/AIPublishMenu";
import { ArticleEditorPage } from "../ArticleEditorPage";

vi.mock("../RichArticleEditor", () => ({
  RichArticleEditor: ({ value }: { value: string }) => <div>{value}</div>,
}));

const PK = "1".repeat(64);

/** The page for a new article, reached from another one, with two answers of the assistant beside it. */
function openPage() {
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={["/profile", "/write"]}>
        <Routes>
          <Route path="/profile" element={<p>Profile page</p>} />
          <Route path="/write" element={<ArticleEditorPage />} />
        </Routes>
        <AIPublishMenu title="First answer" text="One" />
        <AIPublishMenu title="Second answer" text="Two" />
      </MemoryRouter>
    </Provider>,
  );
}

function handOver(answer: 0 | 1) {
  fireEvent.click(screen.getAllByRole("button", { name: "Publish AI output" })[answer]);
  fireEvent.click(screen.getAllByText("Edit & publish as article")[answer]);
}

const title = () => screen.getByPlaceholderText<HTMLInputElement>("Article title");
const typeTitle = (value: string) => fireEvent.change(title(), { target: { value } });
const question = () => screen.queryByRole("alertdialog", { name: "Leave without saving?" });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(async () => {
  localStorage.clear();
  await (await getDB()).clear("articleDrafts");
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: PK, signerType: "nip07" }));
});

describe("a text from the assistant while an article is open", () => {
  it("takes the place of a new article, which is a draft by then, to the last word", async () => {
    openPage();
    typeTitle("Mine");
    fireEvent.click(screen.getByTitle("Markdown"));
    fireEvent.change(screen.getByPlaceholderText(/Write your article here/), { target: { value: "Just typed" } });
    handOver(0);
    expect(title().value).toBe("First answer");
    expect(await screen.findByText("One")).toBeTruthy();
    expect((await getDraftsForAccount(PK)).map((d) => [d.title, d.content])).toEqual([["Mine", "Just typed"]]);

    press("Back");
    expect(screen.getByText("Profile page")).toBeTruthy();
  });

  it("asks first when the one before it was changed", () => {
    openPage();
    handOver(0);
    typeTitle("Better title");
    handOver(1);
    expect(question()).toBeTruthy();
    press("Cancel");
    expect(question()).toBeNull();
    expect(title().value).toBe("Better title");

    handOver(1);
    press("Leave");
    expect(title().value).toBe("Second answer");
    expect(question()).toBeNull();
  });

  it("takes the place of one nobody changed", () => {
    openPage();
    handOver(0);
    handOver(1);
    expect(title().value).toBe("Second answer");
  });
});
