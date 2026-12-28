/** A space we were removed from goes away, and we are told why, as far as the server tells. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";

vi.mock("@/lib/api/moderation", () => ({ fetchMyStanding: vi.fn() }));
vi.mock("@/lib/api/spaces", async (orig) => ({ ...(await orig<typeof import("@/lib/api/spaces")>()), getSpace: vi.fn() }));
vi.mock("@/lib/nostr/groupSubscriptions", () => ({ leaveClientSpace: vi.fn(), closeBgChatSub: vi.fn() }));

import { store, resetAll } from "@/store";
import { addSpace } from "@/store/slices/spacesSlice";
import { login } from "@/store/slices/identitySlice";
import { ApiRequestError } from "@/lib/api/client";
import { fetchMyStanding } from "@/lib/api/moderation";
import { getSpace } from "@/lib/api/spaces";
import { storedStateLoading } from "@/lib/nostr/storedState";
import type { Space } from "@/types/space";
import { leaveRemovedSpace } from "../leaveRemovedSpace";

const ID = "sp";
const space = (over: Partial<Space> = {}): Space => ({
  id: ID,
  name: "Night School",
  hostRelay: "wss://relay.test",
  mode: "read-write",
  isPrivate: false,
  adminPubkeys: [],
  memberPubkeys: ["a".repeat(64)],
  feedPubkeys: [],
  creatorPubkey: "b".repeat(64),
  createdAt: 1,
  ...over,
});

const server = (answer: Awaited<ReturnType<typeof fetchMyStanding>> | null) =>
  answer
    ? vi.mocked(fetchMyStanding).mockResolvedValue(answer)
    : vi.mocked(fetchMyStanding).mockRejectedValue(new Error("404"));
const listed = () => store.getState().spaces.list.length === 1;
const said = () => store.getState().notifications.notifications.map((n) => [n.title, n.body]);

const notFound = () => new ApiRequestError(404, "NOT_FOUND", "Space not found");

beforeEach(() => {
  vi.mocked(fetchMyStanding).mockReset();
  vi.mocked(getSpace).mockReset().mockRejectedValue(new Error("offline"));
  store.dispatch(resetAll());
  store.dispatch(addSpace(space()));
});

describe("leaveRemovedSpace", () => {
  it("a ban with an end says until when", async () => {
    server({ member: false, ban: { expiresAt: Date.UTC(2031, 4, 6, 12) / 1000 } });
    await leaveRemovedSpace(ID);
    expect(listed()).toBe(false);
    expect(said()).toEqual([
      ["Removed from space", expect.stringMatching(/^You are banned from Night School until .*2031.*\.$/)],
    ]);
  });

  it("a ban without one says no time", async () => {
    server({ member: false, ban: {} });
    await leaveRemovedSpace(ID);
    expect(said()).toEqual([["Removed from space", "You are banned from Night School."]]);
  });

  it("someone who was kicked, or left on another device, is no longer a member", async () => {
    server({ member: false, ban: null });
    await leaveRemovedSpace(ID);
    expect(listed()).toBe(false);
    expect(said()).toEqual([["Removed from space", "You are no longer a member of Night School."]]);
  });

  it("a member keeps the space, whatever the caller saw", async () => {
    server({ member: true, ban: null });
    await leaveRemovedSpace(ID);
    await leaveRemovedSpace(ID, "refused");
    await leaveRemovedSpace(ID, "hidden");
    expect(listed()).toBe(true);
    expect(said()).toEqual([]);
  });

  it("without the server's word the space stays, unless there is other proof", async () => {
    server(null);
    await leaveRemovedSpace(ID);
    expect(listed()).toBe(true);
    await leaveRemovedSpace(ID, "refused");
    expect(listed()).toBe(false);
    expect(said()).toEqual([["Removed from space", "You are no longer a member of Night School."]]);
  });

  it("'not found' may be a deleted space or a closed one, and claims neither", async () => {
    for (const answer of [null, { member: false, ban: null }]) {
      store.dispatch(resetAll());
      store.dispatch(addSpace(space()));
      server(answer);
      await leaveRemovedSpace(ID, "hidden");
      expect(listed()).toBe(false);
      expect(said()).toEqual([["Space removed", "Night School no longer exists, or you are no longer in it."]]);
    }
  });

  it("'not found' because of a ban says so", async () => {
    server({ member: false, ban: {} });
    await leaveRemovedSpace(ID, "hidden");
    expect(said()).toEqual([["Removed from space", "You are banned from Night School."]]);
  });

  it("'not found' of a space that is still there means we are out of it; of one that isn't, that it is gone", async () => {
    server({ member: false, ban: null });
    vi.mocked(getSpace).mockResolvedValue({ data: {} } as Awaited<ReturnType<typeof getSpace>>);
    await leaveRemovedSpace(ID, "hidden");
    expect(said()).toEqual([["Removed from space", "You are no longer a member of Night School."]]);

    store.dispatch(resetAll());
    store.dispatch(addSpace(space()));
    vi.mocked(getSpace).mockRejectedValue(notFound());
    await leaveRemovedSpace(ID, "hidden");
    expect(said()).toEqual([["Space removed", "Night School no longer exists."]]);
  });

  it("the notice carries the time it came, in the unit the bell reads", async () => {
    server({ member: false, ban: null });
    const before = Date.now();
    await leaveRemovedSpace(ID);
    const [notice] = store.getState().notifications.notifications;
    expect(notice.timestamp).toBeGreaterThanOrEqual(before);
    expect(notice.timestamp).toBeLessThanOrEqual(Date.now());
  });

  it("while the client starts, it waits for what the device stored", async () => {
    server({ member: false, ban: null });
    const storedStateIsIn = storedStateLoading();
    const leaving = leaveRemovedSpace(ID);
    await new Promise((done) => setTimeout(done, 20));
    expect(listed()).toBe(true);
    expect(said()).toEqual([]);
    storedStateIsIn();
    await leaving;
    expect(listed()).toBe(false);
    expect(said()).toHaveLength(1);
  });

  it("another account that came in meanwhile keeps the space, and hears nothing", async () => {
    const [mine, theirs] = ["a".repeat(64), "c".repeat(64)];
    const signIn = (pubkey: string) => { store.dispatch(resetAll()); store.dispatch(login({ pubkey, signerType: "nip07" })); store.dispatch(addSpace(space())); };
    signIn(mine);
    let answer: (a: Awaited<ReturnType<typeof fetchMyStanding>>) => void = () => {};
    vi.mocked(fetchMyStanding).mockReturnValue(new Promise((done) => { answer = done; }));
    const leaving = leaveRemovedSpace(ID);
    await vi.waitFor(() => expect(fetchMyStanding).toHaveBeenCalled());
    signIn(theirs);
    answer({ member: false, ban: {} });
    await leaving;
    expect(listed()).toBe(true);
    expect(said()).toEqual([]);
  });

  it("two checks at once tell once", async () => {
    server({ member: false, ban: null });
    await Promise.all([leaveRemovedSpace(ID), leaveRemovedSpace(ID, "refused")]);
    expect(said()).toHaveLength(1);
  });

  it("a space that isn't on the list, or that only its relay knows, isn't asked about", async () => {
    server({ member: false, ban: null });
    await leaveRemovedSpace("elsewhere", "refused");
    expect(said()).toEqual([]);
    store.dispatch(resetAll());
    store.dispatch(addSpace(space({ spaceType: "nip29-native" })));
    await leaveRemovedSpace(ID);
    expect(listed()).toBe(true);
    await leaveRemovedSpace(ID, "refused");
    expect(listed()).toBe(false);
    expect(fetchMyStanding).not.toHaveBeenCalled();
  });
});
