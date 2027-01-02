import { expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { addEmojiSet, setEmojiSetRefs, setSpaceEmoji, setUserEmojis } from "@/store/slices/emojiSlice";
import { useOfferedEmoji } from "../useCustomEmojis";

const emoji = (shortcode: string) => ({ shortcode, url: `https://emoji.test/${shortcode}.png` });
const pack = (pubkey: string, dTag: string) =>
  addEmojiSet({ addressableId: `30030:${pubkey}:${dTag}`, pubkey, dTag, title: dTag, emojis: [emoji("x")], createdAt: 1, eventId: dTag });

function Names({ spaceId }: { spaceId: string | null }) {
  return <p data-testid="names">{useOfferedEmoji(spaceId).map((g) => g.name).join(" | ")}</p>;
}
const offered = () => screen.getByTestId("names").textContent;

it("offers the open space's emoji, the person's own and the packs they chose, never a stranger's", () => {
  const store = createTestStore();
  store.dispatch(setSpaceEmoji({ spaceId: "here", emojis: [emoji("door")] }));
  store.dispatch(setSpaceEmoji({ spaceId: "there", emojis: [emoji("window")] }));
  store.dispatch(setUserEmojis([emoji("mine")]));
  store.dispatch(pack("friend", "chosen"));
  store.dispatch(pack("stranger", "seen in passing"));
  store.dispatch(setEmojiSetRefs(["30030:friend:chosen"]));

  const view = renderWithProviders(<Names spaceId="here" />, { store });
  expect(offered()).toBe("This space | My emoji | chosen | soot");
  view.rerender(<Names spaceId={null} />);
  expect(offered()).toBe("My emoji | chosen | soot");
});
