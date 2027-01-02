import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { EmojiTab } from "../EmojiTab";

const server = vi.hoisted(() => ({ list: [] as { shortcode: string; url: string }[], add: vi.fn(), remove: vi.fn(), upload: vi.fn() }));
vi.mock("@/lib/api/spaceEmoji", () => ({
  fetchSpaceEmoji: async () => ({ data: [...server.list] }),
  addSpaceEmoji: server.add,
  removeSpaceEmoji: server.remove,
}));
vi.mock("@/lib/media/uploadPlan", () => ({ uploadWithContext: server.upload }));

const url = (name: string) => `https://emoji.test/${name}.png`;
const image = (name: string, bytes = 10) => new File([new Uint8Array(bytes)], name, { type: "image/png" });
const choose = (file: File) => fireEvent.change(screen.getByTestId("emoji-file"), { target: { files: [file] } });
const addButton = () => screen.getByRole("button", { name: "Add" }) as HTMLButtonElement;
const listed = () => screen.queryAllByRole("listitem").map((li) => li.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  URL.createObjectURL = () => "blob:preview";
  URL.revokeObjectURL = () => {};
  server.list = [{ shortcode: "door", url: url("door") }];
  server.upload.mockResolvedValue({ sha256: "a".repeat(64), url: url("a") });
  server.add.mockImplementation(async (_space: string, { shortcode }: { shortcode: string }) => {
    server.list.push({ shortcode, url: url(shortcode) });
  });
  server.remove.mockImplementation(async (_space: string, name: string) => {
    server.list = server.list.filter((e) => e.shortcode !== name);
  });
});

async function open() {
  renderWithProviders(<EmojiTab spaceId="s1" />, { store: createTestStore() });
  await screen.findByText(":door:");
}

describe("a space's emoji", () => {
  it("is named after its file, uploaded as the space's, and then listed", async () => {
    await open();
    choose(image("Party Cat!.png"));
    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveProperty("value", "party_cat"));
    fireEvent.click(addButton());
    await screen.findByText(":party_cat:");
    expect(server.upload).toHaveBeenCalledWith(expect.any(File), { kind: "spaceAsset" });
    expect(server.add).toHaveBeenCalledWith("s1", { shortcode: "party_cat", sha256: "a".repeat(64) });
  });

  it.each([
    ["DOOR", "This space already has"],
    ["soot_mine", "built-in pack"],
    ["a b", "letters, numbers"],
  ])("can't be called %s", async (name, why) => {
    await open();
    choose(image("x.png"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: name } });
    await waitFor(() => expect(screen.getByText(new RegExp(why))).toBeTruthy());
    expect(addButton().disabled).toBe(true);
  });

  it("refuses a file that is too big before it is sent, and says what the server refused", async () => {
    await open();
    choose(image("big.png", 256 * 1024 + 1));
    expect((await screen.findByRole("alert")).textContent).toContain("over 256 KB");
    expect(addButton().disabled).toBe(true);

    server.add.mockRejectedValueOnce(new Error("This space is full"));
    choose(image("ok.png"));
    await waitFor(() => expect(addButton().disabled).toBe(false));
    fireEvent.click(addButton());
    expect((await screen.findByText("This space is full")).getAttribute("role")).toBe("alert");
    expect(listed()).toEqual([":door:"]);
  });

  it("is removed once that is confirmed", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Remove :door:" }));
    expect(server.remove).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    await screen.findByText("No emoji yet.");
    expect(server.remove).toHaveBeenCalledWith("s1", "door");
  });
});
