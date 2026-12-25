/**
 * Auto-focus follows whoever talks, except ourselves: our own voice must not put
 * us on our own stage, whichever of our devices it comes from.
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("@/hooks/useElementSize", () => ({ useElementSize: () => ({ ref: { current: null }, width: 1200, height: 800 }) }));
vi.mock("../MediaTile", () => ({
  MediaTile: ({ tile, isOnStage }: { tile: { id: string }; isOnStage?: boolean }) => (
    <div data-testid={isOnStage ? "stage" : "strip"}>{tile.id}</div>
  ),
}));

import { MediaStage } from "../MediaStage";
import { tileId, type MediaTileModel } from "../types";

const ME = "f".repeat(64);
const MY_PHONE = `${ME}:phone`;
const A = "a".repeat(64);

const tile = (identity: string): MediaTileModel => ({
  id: tileId(identity, "camera"),
  identity,
  pubkey: identity.slice(0, 64),
  source: "camera",
  isLocal: identity === ME,
  displayName: "x",
  isSpeaking: false,
  isMuted: false,
  hasVideo: true,
  handRaised: false,
  connectionQuality: "good",
  videoPaused: false,
});

function stageWith(activeSpeakers: string[]): string | null {
  const noop = () => {};
  const { unmount } = render(
    <MediaStage
      tiles={[tile(ME), tile(MY_PHONE), tile(A)]}
      layout={{ mode: "focus", focusedTileId: null, pinnedTileId: null, autoFocusSpeaker: true, fitOverrides: {} }}
      activeSpeakers={activeSpeakers}
      localPubkey={ME}
      onFocusTile={noop}
      onPinTile={noop}
      onSetLayoutMode={noop}
      onToggleAutoFocusSpeaker={noop}
      onSetFit={noop}
    />,
  );
  const id = screen.queryByTestId("stage")?.textContent ?? null;
  unmount();
  return id;
}

describe("MediaStage auto-focus", () => {
  it("puts the person who talks on stage, not our own phone talking louder", () => {
    expect(stageWith([A])).toBe(`${A}:camera`);
    expect(stageWith([MY_PHONE, A])).toBe(`${A}:camera`);
    const silent = stageWith([]);
    expect(stageWith([MY_PHONE])).toBe(silent);
  });
});
