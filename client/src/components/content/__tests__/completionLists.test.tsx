/** The lists that complete a half-typed `@name` or `:emoji`. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { setUserEmojis } from "@/store/slices/emojiSlice";
import { BUILTIN_EMOJI } from "@/features/emoji/customEmoji";
import { EmojiAutocomplete } from "../EmojiAutocomplete";
import { MentionAutocomplete } from "../MentionAutocomplete";

vi.mock("@/lib/nostr/profileCache", () => {
  const people = ["pat", "paul", "paula"].map((name) => ({ pubkey: `key of ${name}`, profile: { name } }));
  return { profileCache: { searchCached: (query: string) => people.filter((p) => p.profile.name.startsWith(query)) } };
});

const onSelect = vi.fn();
const onClose = vi.fn();
const heard = vi.fn();

const names = {
  list: "names",
  element: (query: string) => <MentionAutocomplete query={query} onSelect={onSelect} onClose={onClose} />,
  entries: ["pat", "paul", "paula"],
  marked: "bg-surface-hover",
  picked: (name: string) => [`key of ${name}`, name],
};
const emojis = {
  list: "emojis",
  element: (query: string) => <EmojiAutocomplete query={query} onSelect={onSelect} onClose={onClose} />,
  entries: [":pat:", ":paul:", ":paula:", ":soot_paw:"],
  marked: "bg-primary/10",
  picked: (code: string) => {
    const name = code.replaceAll(":", "");
    return [name, BUILTIN_EMOJI.find((e) => e.shortcode === name)?.url ?? `https://emoji.test/${name}`];
  },
};

const scrolledTo = vi.fn<(entry: string | null) => void>();

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = function (this: Element) { scrolledTo(this.textContent); };
});

describe.each([names, emojis])("the list of $list", ({ element, entries, marked, picked }) => {
  const [first, second] = entries;
  const last = entries[entries.length - 1];

  function show(query: string) {
    const store = createTestStore();
    store.dispatch(setUserEmojis(["pat", "paul", "paula"].map((shortcode) => ({ shortcode, url: `https://emoji.test/${shortcode}` }))));
    const page = (q: string) => (
      <>
        <textarea onKeyDown={(e) => heard(e.key)} />
        {element(q)}
      </>
    );
    const view = renderWithProviders(page(query), { store });
    return (next: string) => view.rerender(page(next));
  }
  const press = (key: string, more: object = {}) => fireEvent.keyDown(screen.getByRole("textbox"), { key, ...more });
  /** The entry that Enter would pick. */
  const active = () =>
    screen.getAllByRole("button").filter((b) => b.className.split(" ").includes(marked)).map((b) => b.textContent);

  it("is walked with the arrow keys, round and round", () => {
    show("pa");
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(entries);
    expect(active()).toEqual([first]);
    press("ArrowDown");
    expect(active()).toEqual([second]);
    expect(scrolledTo).toHaveBeenLastCalledWith(second);
    press("ArrowUp");
    press("ArrowUp");
    expect(active()).toEqual([last]);
    expect(scrolledTo).toHaveBeenLastCalledWith(last);
    press("ArrowDown");
    expect(active()).toEqual([first]);
  });

  it.each(["Enter", "Tab"])("gives the marked entry for %s, and starts at the top for another text", (key) => {
    const change = show("pa");
    press("ArrowUp");
    expect(press(key)).toBe(false);
    expect(onSelect.mock.calls).toEqual([picked(last)]);

    const list = screen.getAllByRole("button")[0].parentElement!;
    list.scrollTop = 40;
    act(() => change("p"));
    expect(active()).toEqual([first]);
    expect(list.scrollTop).toBe(0);
    press(key);
    expect(onSelect).toHaveBeenLastCalledWith(...picked(first));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("is left with Escape", () => {
    show("pa");
    expect(press("Escape")).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("keeps its keys from the text box, and no others", () => {
    show("pa");
    for (const key of ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"]) press(key);
    expect(heard).not.toHaveBeenCalled();
    expect(press("u")).toBe(true);
    expect(heard.mock.calls).toEqual([["u"]]);
  });

  // Enter accepts a Japanese or Chinese word, the arrows choose one.
  it.each([
    ["while a word is being converted", { isComposing: true }],
    ["in WebKit, which reports the last of them after that", { keyCode: 229 }],
  ])("leaves the keys of an input method alone %s", (_when, more) => {
    show("pa");
    for (const key of ["ArrowDown", "Enter", "Tab", "Escape"]) expect(press(key, more)).toBe(true);
    expect(active()).toEqual([first]);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("leaves every key to the text box when it has nothing to show", () => {
    show("noon");
    expect(screen.queryAllByRole("button")).toEqual([]);
    for (const key of ["ArrowDown", "Enter", "Tab", "Escape"]) expect(press(key)).toBe(true);
    expect(heard).toHaveBeenCalledTimes(4);
    expect(onClose).not.toHaveBeenCalled();
  });
});
