import { describe, it, expect } from "vitest";
import { APP_RELAY_URL as APP } from "../dmRelayList";
import { planAppRelayAppend, APP_RELAY_RECHECK_MS, type AppRelayListRecord } from "../dmRelayListEnsure";

// docs/DM_WIRE_CONTRACT.md §1, sender rule: keep the platform relay in the
// account's own kind 10050. Append it to a list that lacks it, re-check at most
// once a day, and never undo a list the user deliberately saved without it.
// What is published, and when: login/__tests__/dmRelayListUpkeep.test.ts.

const NOW = 1_800_000_000_000;
const DAMUS = "wss://relay.damus.io";
const NOS = "wss://nos.lol";

describe("planAppRelayAppend — the §1 own-list rule", () => {
  it("a list that already names the platform relay (any slash form) is kept and the check is stamped", () => {
    const plan = planAppRelayAppend({ list: [DAMUS, APP + "/"], listCreatedAt: 100, record: undefined, nowMs: NOW });
    expect(plan).toMatchObject({ action: "keep", record: { checkedAt: NOW, optOut: false } });
  });

  it("a list without it is appended to", () => {
    const plan = planAppRelayAppend({ list: [NOS, DAMUS], listCreatedAt: 100, record: undefined, nowMs: NOW });
    expect(plan).toEqual({ action: "append" });
  });

  it("re-checks at most once a day", () => {
    const fresh: AppRelayListRecord = { checkedAt: NOW - APP_RELAY_RECHECK_MS + 1 };
    expect(planAppRelayAppend({ list: [DAMUS], listCreatedAt: 100, record: fresh, nowMs: NOW }).action).toBe("skip");
    const stale: AppRelayListRecord = { checkedAt: NOW - APP_RELAY_RECHECK_MS - 1 };
    expect(planAppRelayAppend({ list: [DAMUS], listCreatedAt: 100, record: stale, nowMs: NOW }).action).toBe("append");
  });

  it("a list saved without it AFTER we appended it is the user's choice: opt out, never append again", () => {
    const appended: AppRelayListRecord = { checkedAt: NOW - 2 * APP_RELAY_RECHECK_MS, appendedAt: 1_000 };
    const plan = planAppRelayAppend({ list: [DAMUS], listCreatedAt: 1_500, record: appended, nowMs: NOW });
    expect(plan).toMatchObject({ action: "opt_out", record: { optOut: true } });
    const optedOut: AppRelayListRecord = { checkedAt: 0, optOut: true };
    expect(planAppRelayAppend({ list: [DAMUS], listCreatedAt: 2_000, record: optedOut, nowMs: NOW }).action).toBe("skip");
    // The user adding it back lifts the opt-out.
    const back = planAppRelayAppend({ list: [DAMUS, APP], listCreatedAt: 3_000, record: optedOut, nowMs: NOW });
    expect(back).toMatchObject({ action: "keep", record: { optOut: false } });
  });

  it("a removal made on another client BEFORE we ever appended is a choice too (presentAt)", () => {
    // Day 1: the list carries the relay (published by soot, say).
    const keep = planAppRelayAppend({ list: [DAMUS, APP], listCreatedAt: 1_000, record: undefined, nowMs: NOW });
    expect(keep).toMatchObject({ action: "keep", record: { presentAt: 1_000 } });
    // Day 2: a newer list without it — the user removed it elsewhere.
    const later = planAppRelayAppend({ list: [DAMUS], listCreatedAt: 1_500, record: keep.record, nowMs: NOW + APP_RELAY_RECHECK_MS + 1 });
    expect(later).toMatchObject({ action: "opt_out", record: { optOut: true } });
  });

  it("a list older than our own append is the stale copy we replaced, not a choice", () => {
    const appended: AppRelayListRecord = { checkedAt: NOW - 2 * APP_RELAY_RECHECK_MS, appendedAt: 2_000 };
    expect(planAppRelayAppend({ list: [DAMUS], listCreatedAt: 1_500, record: appended, nowMs: NOW }).action).toBe("append");
  });
});
