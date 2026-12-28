import { describe, it, expect } from "vitest";
import { buildTiles } from "../buildTiles";
import type { VoiceParticipant } from "@/types/calling";

const ME = "f".repeat(64);
const A = "a".repeat(64);
const B = "b".repeat(64);

function participant(pubkey: string, over: Partial<VoiceParticipant> = {}): VoiceParticipant {
  return {
    identity: pubkey,
    pubkey,
    displayName: pubkey.slice(0, 4),
    isSpeaking: false,
    isMuted: false,
    isDeafened: false,
    hasVideo: false,
    isScreenSharing: false,
    connectionQuality: "good",
    handRaised: false,
    audioLevel: 0,
    ...over,
  };
}

describe("buildTiles — encryption flag", () => {
  it("carries the local and per-participant encrypted state onto every tile", () => {
    const tiles = buildTiles({
      myPubkey: ME,
      local: { muted: false, videoEnabled: false, screenSharing: true, encrypted: true },
      participants: {
        [A]: participant(A, { encrypted: true, isScreenSharing: true }),
        [B]: participant(B, { encrypted: false }),
      },
      order: [A, B],
      activeSpeakers: [],
    });
    const byId = Object.fromEntries(tiles.map((t) => [t.id, t.encrypted]));
    expect(byId[`${ME}:camera`]).toBe(true);
    expect(byId[`${ME}:screenshare`]).toBe(true);
    expect(byId[`${A}:camera`]).toBe(true);
    expect(byId[`${A}:screenshare`]).toBe(true);
    expect(byId[`${B}:camera`]).toBe(false);
  });

  it("leaves the flag undefined when nothing is known yet", () => {
    const tiles = buildTiles({
      myPubkey: ME,
      local: { muted: false, videoEnabled: false, screenSharing: false },
      participants: { [A]: participant(A) },
      order: [A],
      activeSpeakers: [],
    });
    expect(tiles.every((t) => t.encrypted === undefined)).toBe(true);
  });
});

describe("buildTiles — a person with two devices", () => {
  const A_PHONE = `${A}:phone`;

  it("shows each device as a tile of its own, both as that person", () => {
    const tiles = buildTiles({
      myPubkey: ME,
      local: { muted: false, videoEnabled: false, screenSharing: false },
      participants: {
        [A]: participant(A, { isScreenSharing: true }),
        [A_PHONE]: participant(A, { identity: A_PHONE, hasVideo: true }),
      },
      order: [A, A_PHONE],
      activeSpeakers: [A_PHONE],
    });
    const remote = tiles.filter((t) => !t.isLocal);
    expect(remote.map((t) => [t.id, t.identity, t.pubkey, t.hasVideo, t.isSpeaking])).toEqual([
      [`${A}:camera`, A, A, false, false],
      [`${A_PHONE}:camera`, A_PHONE, A, true, true],
      [`${A}:screenshare`, A, A, true, false],
    ]);
  });

  it("our own phone is another tile next to our own", () => {
    const tiles = buildTiles({
      myPubkey: ME,
      local: { muted: false, videoEnabled: false, screenSharing: false },
      participants: { [`${ME}:phone`]: participant(ME, { identity: `${ME}:phone` }) },
      order: [`${ME}:phone`],
      activeSpeakers: [`${ME}:phone`],
    });
    expect(tiles.map((t) => [t.id, t.isLocal, t.isSpeaking])).toEqual([
      [`${ME}:camera`, true, false],
      [`${ME}:phone:camera`, false, true],
    ]);
  });
});

describe("buildTiles — connection and paused video", () => {
  it("the local tile shows our real link quality instead of a hard-coded good", () => {
    const base = { muted: false, videoEnabled: true, screenSharing: false };
    const tile = (connectionQuality?: "poor") =>
      buildTiles({ myPubkey: ME, local: { ...base, connectionQuality }, participants: {}, order: [], activeSpeakers: [] })[0];
    expect(tile("poor").connectionQuality).toBe("poor");
    expect(tile().connectionQuality).toBe("unknown");
  });

  it("a paused stream is flagged only on a camera that is on", () => {
    const tiles = buildTiles({
      myPubkey: ME,
      local: { muted: false, videoEnabled: false, screenSharing: false },
      participants: {
        [A]: participant(A, { hasVideo: true, videoPaused: true, isScreenSharing: true }),
        [B]: participant(B, { hasVideo: false, videoPaused: true }),
      },
      order: [A, B],
      activeSpeakers: [],
    });
    const byId = Object.fromEntries(tiles.map((t) => [t.id, t.videoPaused]));
    expect(byId[`${A}:camera`]).toBe(true);
    expect(byId[`${B}:camera`]).toBe(false);
    expect(byId[`${A}:screenshare`]).toBe(false);
  });
});
