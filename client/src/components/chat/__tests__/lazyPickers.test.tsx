import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { resetCrashLogForTests } from "@/lib/crash/crashLog";
import { setLazyImportsFailingForTests } from "@/lib/lazyWithRetry";

vi.mock("../GifPicker", () => ({ GifPicker: () => <p>gifs</p> }));
vi.mock("../EmojiPicker", () => ({ EmojiPicker: () => <p>emoji</p> }));
vi.mock("@/features/polls/PollComposer", () => ({ PollComposer: () => <p>poll</p> }));

import { LazyEmojiPicker, LazyGifPicker, LazyPollComposer } from "../lazyPickers";

const nothing = () => {};

beforeEach(() => {
  localStorage.clear();
  resetCrashLogForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  setLazyImportsFailingForTests(false);
  vi.restoreAllMocks();
});

describe("the pickers of a composer", () => {
  it.each([
    ["gifs", <LazyGifPicker key="g" onSelect={nothing} onClose={nothing} />],
    ["emoji", <LazyEmojiPicker key="e" onEmojiSelect={nothing} onClose={nothing} />],
    ["poll", <LazyPollComposer key="p" onSubmit={nothing} onClose={nothing} />],
  ])("one that does not load can be loaded again, and the message stays: %s", async (content, picker) => {
    setLazyImportsFailingForTests(true);
    render(
      <ErrorBoundary label="center">
        <textarea defaultValue="half a message" />
        {picker}
      </ErrorBoundary>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("This part of the app didn't load");
    expect(screen.getByRole("textbox")).toHaveValue("half a message");

    setLazyImportsFailingForTests(false);
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));

    expect(await screen.findByText(content)).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("half a message");
  });
});
