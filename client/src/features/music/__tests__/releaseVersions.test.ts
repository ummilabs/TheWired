/**
 * A new version of a release: what the person didn't touch comes out as it went
 * in, and a private release keeps the form it was published in.
 */
import { describe, it, expect, vi } from "vitest";

// Reversible stand-ins with the shape of a real payload, so a version built
// here can be read back by the parsers.
vi.mock("@/lib/nostr/nip44", () => ({
  nip44Encrypt: async (recipient: string, plaintext: string) => btoa(`\x02${recipient}${plaintext.padEnd(120)}`.padEnd(255)),
  nip44Decrypt: async (_counterparty: string, ciphertext: string) => atob(ciphertext).slice(65).trimEnd(),
}));

import type { MusicTrack } from "@/types/music";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { parseAlbumEvent, parsePrivateAlbumEvent } from "../albumParser";
import { parsePrivateTrackEvent, parseTrackEvent } from "../trackParser";
import {
  albumParamsFrom,
  buildAlbumVersion,
  buildTrackVersion,
  collaboratorsOf,
  editedArtists,
  editedSpaces,
  trackParamsFrom,
} from "../sharedKey/releaseEdit";
import { looksLikeNip44 } from "../nip44Shape";
import { buildPrivateAlbumEvent, buildPrivateTrackEvent } from "../musicEventBuilder";

const ME = "a".repeat(64);
const FRIEND = "b".repeat(64);
const EDITOR = "c".repeat(64);
const PROJECT = "e".repeat(64);
const SHA = "f".repeat(64);
const COVER = "d".repeat(64);

const signed = (unsigned: UnsignedEvent): NostrEvent => ({ ...unsigned, id: "1".repeat(64), sig: "" });

/** A private release with its details in clear tags. */
function clearPrivate(kind: 31683 | 33123, pubkey: string, ...extra: string[][]): NostrEvent {
  return {
    id: "2".repeat(64),
    pubkey,
    created_at: 1000,
    kind,
    tags: [
      ["d", "tape"],
      ["title", "Tape"],
      ["artist", "Spiral"],
      ["license", "CC-BY"],
      ["published_at", "900"],
      ...(kind === 31683 ? [["imeta", "url https://x/a.flac", "m audio/flac", `x ${SHA}`, "size 1234"]] : []),
      ["visibility", "private"],
      ...extra,
    ],
    content: "",
    sig: "",
  };
}

const rebuild = (track: MusicTrack, over: Partial<NonNullable<ReturnType<typeof trackParamsFrom>>> = {}, author = { pubkey: ME }) =>
  buildTrackVersion(author, track, { ...trackParamsFrom(track)!, ...over });

describe("a private release with clear tags", () => {
  it("stays in clear tags, names its file, and keeps every role", async () => {
    const before = await parsePrivateTrackEvent(
      clearPrivate(31683, ME, ["p", FRIEND, "", "contributor"], ["p", EDITOR, "", "editor"], ["revision_summary", "Remaster"]),
      ME,
    );
    const after = await rebuild(before!, { title: "Tape II" });

    expect(after.content).toBe("");
    expect(after.tags).toEqual(
      expect.arrayContaining([
        ["title", "Tape II"],
        ["visibility", "private"],
        ["license", "CC-BY"],
        ["revision_summary", "Remaster"],
        ["p", FRIEND, "", "contributor"],
        ["p", EDITOR, "", "editor"],
        ["imeta", "url https://x/a.flac", "m audio/flac", `x ${SHA}`, "size 1234"],
      ]),
    );
    expect(after.tags.some((t) => t[0] === "encrypted_content")).toBe(false);
  });

  it("is the form a public release takes when it is made private", async () => {
    const pub = clearPrivate(31683, ME);
    const before = parseTrackEvent({ ...pub, tags: pub.tags.filter((t) => t[0] !== "visibility") });
    const after = await rebuild(before, { visibility: "private" });
    expect(after.content).toBe("");
    expect(after.tags).toContainEqual(["visibility", "private"]);
  });

  it("holds for a project too", async () => {
    const before = await parsePrivateAlbumEvent(clearPrivate(33123, ME, ["p", EDITOR, "", "editor"], ["sharing", "disabled"]), ME);
    const after = await buildAlbumVersion({ pubkey: ME }, before!, albumParamsFrom(before!));
    expect(after.content).toBe("");
    expect(after.tags).toEqual(expect.arrayContaining([["p", EDITOR, "", "editor"], ["sharing", "disabled"], ["visibility", "private"]]));
  });

  it("turns a grant from before roles into the collaborator it amounts to", async () => {
    const before = await parsePrivateTrackEvent(clearPrivate(31683, ME, ["p", FRIEND]), ME);
    expect(collaboratorsOf(before!)).toEqual([FRIEND]);
    expect((await rebuild(before!)).tags).toContainEqual(["p", FRIEND, "", "collaborator"]);
  });
});

describe("an encrypted private release", () => {
  const track = {
    title: "Secret",
    artist: "Spiral",
    slug: "k3j9",
    audioUrl: "https://x/secret.flac",
    audioHash: SHA,
    audioSize: 1234,
    audioMime: "audio/flac",
    license: "CC-BY",
    sharingDisabled: true,
    inCatalog: false,
    members: [
      { pubkey: FRIEND, role: "contributor" as const },
      { pubkey: EDITOR, role: "editor" as const },
    ],
  };

  it("stays encrypted, for the same people, with nothing lost", async () => {
    const event = signed(await buildPrivateTrackEvent(ME, track));
    const before = await parsePrivateTrackEvent(event, ME);
    const after = await rebuild(before!, { title: "Secret II" });

    expect(looksLikeNip44(after.content)).toBe(true);
    expect(JSON.stringify(after.tags)).not.toContain("Secret II");
    expect(after.tags).toEqual(
      expect.arrayContaining([["sharing", "disabled"], ["catalog", "none"], ["p", FRIEND, "", "contributor"], ["p", EDITOR, "", "editor"]]),
    );
    expect(after.tags.filter((t) => t[0] === "encrypted_content").map((t) => t[2])).toEqual([FRIEND, EDITOR]);

    // The contributor opens it with their own copy.
    const read = await parsePrivateTrackEvent(signed(after), FRIEND);
    expect(read).toMatchObject({ title: "Secret II", license: "CC-BY", encrypted: true });
    expect(read!.variants[0]).toEqual({ url: track.audioUrl, mimeType: "audio/flac", hash: SHA, size: 1234 });
  });

  it("can be read by a credited artist, before and after an edit", async () => {
    const event = signed(await buildPrivateTrackEvent(ME, { ...track, artistPubkeys: [FRIEND], members: undefined }));
    expect((await parsePrivateTrackEvent(event, FRIEND))?.title).toBe("Secret");
    const after = await rebuild((await parsePrivateTrackEvent(event, ME))!, { title: "Secret II" });
    expect((await parsePrivateTrackEvent(signed(after), FRIEND))?.title).toBe("Secret II");
  });

  // The server keeps a file for the people of the private releases that name
  // its hash. The type and the hash are all a relay gets to see.
  it("names its files by type and hash, for the check on them, and so does an edit", async () => {
    const files = [["imeta", "m audio/flac", `x ${SHA}`], ["imeta", "m image/*", `x ${COVER}`]];
    const imetas = (event: UnsignedEvent) => event.tags.filter((t) => t[0] === "imeta");

    const event = await buildPrivateTrackEvent(ME, { ...track, imageUrl: `https://x/${COVER}.jpg` });
    expect(imetas(event)).toEqual(files);
    expect(JSON.stringify(event.tags)).not.toContain("https://");
    const before = await parsePrivateTrackEvent(signed(event), ME);
    expect(imetas(await rebuild(before!, { title: "Secret II" }))).toEqual(files);

    const project = await buildPrivateAlbumEvent(ME, { title: "LP", artist: "Spiral", slug: "q8", imageUrl: `https://x/${COVER}.jpg` });
    expect(imetas(project)).toEqual([files[1]]);
    const album = await parsePrivateAlbumEvent(signed(project), ME);
    expect(imetas(await buildAlbumVersion({ pubkey: ME }, album!, albumParamsFrom(album!)))).toEqual([files[1]]);
  });

  it("finds a missing hash in the file's address, and names no file without one", async () => {
    const named = async (over: object) =>
      (await buildPrivateTrackEvent(ME, { ...track, audioHash: undefined, ...over })).tags.filter((t) => t[0] === "imeta");
    expect(await named({ audioUrl: `https://x/${SHA}.flac` })).toEqual([["imeta", "m audio/flac", `x ${SHA}`]]);
    expect(await named({ imageUrl: "https://x/cover.png" })).toEqual([]);
  });

  it("stays encrypted as a project", async () => {
    const event = signed(
      await buildPrivateAlbumEvent(ME, { title: "Secret LP", artist: "Spiral", slug: "q8", sharingDisabled: true, members: track.members }),
    );
    const before = await parsePrivateAlbumEvent(event, ME);
    const after = await buildAlbumVersion({ pubkey: ME }, before!, albumParamsFrom(before!));
    expect(looksLikeNip44(after.content)).toBe(true);
    expect(after.tags).toEqual(expect.arrayContaining([["sharing", "disabled"], ["p", EDITOR, "", "editor"]]));
    expect((await parsePrivateAlbumEvent(signed(after), EDITOR))?.title).toBe("Secret LP");
  });

  it("is never written with a project's key, which can't encrypt for anyone", async () => {
    const before = await parsePrivateTrackEvent(signed(await buildPrivateTrackEvent(ME, track)), ME);
    const signer = { pubkey: PROJECT, getPublicKey: async () => PROJECT, signEvent: async () => ({}) as NostrEvent };
    const after = await buildTrackVersion({ pubkey: PROJECT, signer } as never, before!, trackParamsFrom(before!)!);
    expect(after.content).toBe("");
  });
});

describe("what an edit keeps of the credits and the spaces", () => {
  it("keeps the other artists when I am one of them", () => {
    expect(editedArtists([FRIEND, ME], ME, true, [])).toEqual([FRIEND, ME]);
    expect(editedArtists([FRIEND], ME, true, [])).toEqual([ME]);
    expect(editedArtists([ME], ME, false, [FRIEND])).toEqual([FRIEND]);
  });

  it("keeps the other spaces until another one is picked", () => {
    const before = { spaceId: "one", spaceIds: ["one", "two"] };
    expect(editedSpaces(before, "space", "one")).toEqual(["one", "two"]);
    expect(editedSpaces(before, "space", "three")).toEqual(["three"]);
    expect(editedSpaces(before, "public", "one")).toEqual([]);
    expect(editedSpaces(undefined, "space", "one")).toEqual(["one"]);
  });

  it("keeps both on a project that is republished as it was", async () => {
    const event = clearPrivate(33123, ME, ["h", "one"], ["h", "two"], ["p", ME, "", "artist"], ["p", FRIEND, "", "artist"]);
    const album = parseAlbumEvent({ ...event, tags: event.tags.filter((t) => t[0] !== "visibility") });
    const after = await buildAlbumVersion({ pubkey: ME }, album, albumParamsFrom(album));
    expect(after.tags.filter((t) => t[0] === "h")).toEqual([["h", "one"], ["h", "two"]]);
    expect(after.tags.filter((t) => t[3] === "artist").map((t) => t[1])).toEqual([ME, FRIEND]);
  });
});
