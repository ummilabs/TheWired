/** What the author of a release reads when no relay has taken it. */
import { beforeEach, describe, expect, it } from "vitest";
import { makeAlbum, makeTrack } from "@/__tests__/fixtures/music";
import { resetAll, store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { addAlbum, addTrack } from "@/store/slices/musicSlice";
import { removeNotification } from "@/store/slices/notificationSlice";
import type { NostrEvent } from "@/types/nostr";
import { tellStillOnline, tellUnpublished } from "../unpublishedRelease";

const ME = "a".repeat(64);
const OTHER = "b".repeat(64);

/** The event behind a release, as the outbox holds it. */
const eventOf = (release: { addressableId: string; eventId: string; pubkey: string }): NostrEvent => {
  const [kind, , d] = release.addressableId.split(":");
  return {
    id: release.eventId,
    kind: Number(kind),
    pubkey: release.pubkey,
    created_at: 1,
    tags: [["d", d], ["title", "The title in the clear"]],
    content: "",
    sig: "",
  };
};
const said = () => store.getState().notifications.notifications;

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
});

describe("a release no relay has taken", () => {
  const track = makeTrack(ME, "night", { title: "Night Drive", eventId: "e1" });

  it("isn't published yet while the app keeps trying: a passing message", () => {
    store.dispatch(addTrack(track));
    tellUnpublished(eventOf(track), "waiting", undefined);
    expect(said()).toMatchObject([
      {
        title: "“Night Drive” isn't published yet",
        body: "No relay has answered. The app keeps trying for a day.",
        contextId: track.addressableId,
        ephemeral: true,
      },
    ]);
  });

  it("names the reason in words, and stays in the bell when it is final", () => {
    const album = makeAlbum(ME, "lp", { title: "LP", eventId: "e2" });
    store.dispatch(addAlbum(album));
    tellUnpublished(eventOf(album), "waiting", "auth-required: not a member of this group");
    tellUnpublished(eventOf(album), "refused", "invalid: too many h tags");
    tellUnpublished(eventOf(album), "expired", undefined);
    expect(said().map((n) => [n.title, n.body, n.ephemeral])).toEqual([
      ["“LP” isn't published yet", "The relay refused it: not a member of this group. The app keeps trying for a day.", true],
      ["“LP” wasn't published", "The relay refused it: too many h tags. This version is only on this device.", false],
      [
        "“LP” wasn't published",
        "No relay took it within a day. This version is only on this device: save it again to publish it.",
        false,
      ],
    ]);
  });

  it("is said once per version, however often the outbox tries", () => {
    store.dispatch(addTrack(track));
    tellUnpublished(eventOf(track), "waiting", undefined);
    store.dispatch(removeNotification(said()[0].id));
    tellUnpublished(eventOf(track), "waiting", undefined);
    expect(said()).toEqual([]);
  });

  it("isn't said of a version that was replaced, of a deleted release, or of someone else's", () => {
    tellUnpublished(eventOf(track), "refused", "blocked: no");
    store.dispatch(addTrack({ ...track, eventId: "e9" }));
    tellUnpublished(eventOf(track), "refused", "blocked: no");
    const theirs = makeTrack(OTHER, "night", { eventId: "e3" });
    store.dispatch(addTrack(theirs));
    tellUnpublished(eventOf(theirs), "refused", "blocked: no");
    tellStillOnline(theirs);
    expect(said()).toEqual([]);
  });
});
