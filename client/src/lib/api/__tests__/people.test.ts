import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { resetNip05States, useNip05Handle } from "../../nip05State";
import { parsePeople, searchPeople } from "../people";

const ROW = {
  name: "Gothic Monk",
  display_name: "Gothic Monk",
  nip05: "gothicmonk@thewired.app",
  about: "Biochemical -9",
  pubkey: "6a3ee522af4a80a75a078a1db529e74af757a145bda596fdc1ec2bb5a53a86e5",
  picture: "https://blossom.primal.net/ee38.png",
  note_count: 4,
  has_nip05: true,
};

describe("parsePeople", () => {
  it("parses the {data:{people,total}} envelope into camelCase", () => {
    const [person] = parsePeople({ data: { people: [ROW], total: 1 } });
    expect(person).toEqual({
      pubkey: ROW.pubkey,
      name: "Gothic Monk",
      displayName: "Gothic Monk",
      nip05: "gothicmonk@thewired.app",
      about: "Biochemical -9",
      picture: "https://blossom.primal.net/ee38.png",
      noteCount: 4,
      hasNip05: true,
    });
  });

  it("also accepts the unwrapped {people,total} object the api() wrapper yields", () => {
    expect(parsePeople({ people: [ROW], total: 1 })).toHaveLength(1);
  });

  it("degrades to [] on shape changes rather than throwing", () => {
    expect(parsePeople(null)).toEqual([]);
    expect(parsePeople("nope")).toEqual([]);
    expect(parsePeople({ data: [ROW] })).toEqual([]); // array, not {people}
    expect(parsePeople({ data: { people: "nope" } })).toEqual([]);
  });

  it("drops rows with no pubkey — the only field a row is useless without", () => {
    const rows = parsePeople({
      data: { people: [ROW, { name: "ghost" }, { pubkey: "" }, null] },
    });
    expect(rows).toHaveLength(1);
  });

  it("never reports verified without an actual handle", () => {
    // has_nip05 is derived server-side; if the handle is missing the claim
    // would be one we can't back.
    const [person] = parsePeople({
      data: { people: [{ ...ROW, nip05: null, has_nip05: true }] },
    });
    expect(person.hasNip05).toBe(false);
  });

  it("defaults an absent note_count to 0 rather than NaN", () => {
    const [person] = parsePeople({
      data: { people: [{ ...ROW, note_count: undefined }] },
    });
    expect(person.noteCount).toBe(0);
  });

  it("normalizes empty strings to null so callers can just check truthiness", () => {
    const [person] = parsePeople({
      data: { people: [{ ...ROW, about: "", picture: "" }] },
    });
    expect(person.about).toBeNull();
    expect(person.picture).toBeNull();
  });
});

describe("searchPeople", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    resetNip05States();
  });

  it("keeps what the server says about the addresses in the answer", async () => {
    const people = [
      { ...ROW, pubkey: "a".repeat(64), nip05_state: "confirmed" },
      { ...ROW, pubkey: "b".repeat(64), nip05_state: "mismatch" },
      { ...ROW, pubkey: "c".repeat(64) }, // an older server
      { ...ROW, pubkey: "d".repeat(64), nip05: null, nip05_state: null },
    ];
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: { people, total: 4 } })));
    const { data } = await searchPeople({ q: "gothic" });
    expect(data.map((p) => p.nip05State)).toEqual(["confirmed", "mismatch", undefined, null]);

    const seen = data.map((p) => renderHook(() => useNip05Handle(p.pubkey, p.nip05)).result.current);
    expect(seen.map((s) => s && s.confirmed)).toEqual([true, null, false, null]);
  });

  it("leaves an address nobody has checked to its row, which has it checked", async () => {
    vi.useFakeTimers();
    const pubkey = "e".repeat(64);
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") asked.push(...(JSON.parse(String(init.body)) as { pubkeys: string[] }).pubkeys);
      return new Response(JSON.stringify({ data: { people: [{ ...ROW, pubkey, nip05_state: "unknown" }], total: 1 } }));
    });
    const { data } = await searchPeople({ q: "gothic" });
    renderHook(() => useNip05Handle(data[0].pubkey, data[0].nip05));
    await vi.advanceTimersByTimeAsync(100);
    expect(asked).toEqual([pubkey]);
  });
});
