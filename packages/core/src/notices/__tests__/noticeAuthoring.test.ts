import { describe, it, expect } from "vitest";
import {
  PROJECT_NOTICE_MAX_LIFETIME_SECS,
  type ProjectNotice,
  type ProjectNoticeLinks,
} from "@ishtarservices/shared-types/notices";
import {
  AUDIENCE_COLUMNS,
  audienceMatrix,
  crowdedAudiences,
  describeTarget,
  draftNotice,
  keepNotices,
  latestDate,
  newestPerKey,
  parseLifetime,
  putNotice,
  removeNotice,
  sortVersions,
} from "../noticeAuthoring";
import { checkNoticeDocument, noticesFor, type ReadNoticeDocument } from "../projectNotices";

const NOW = 1_800_000_000;
const DAY = 86_400;

const LINKS: ProjectNoticeLinks = {
  site: { host: "thewired.app", paths: ["/", "/support"] },
  spaces: { host: "thewired.app", ids: ["wired-hq"] },
  releases: { host: "github.com", path: "/ummilabs/TheWired/releases" },
};

function notice(id: string, over: Partial<ProjectNotice> = {}): ProjectNotice {
  return { id, severity: "info", text: `Text of ${id}.`, expires_at: NOW + DAY, ...over };
}

const column = (label: string) => AUDIENCE_COLUMNS.findIndex((c) => c.label === label);

/** A document as an app holds it once its envelope has checked out. */
function held(notices: ProjectNotice[]): ReadNoticeDocument {
  return {
    event: { id: "", pubkey: "", created_at: NOW, kind: 30078, tags: [], content: "", sig: "" },
    author: "",
    createdAt: NOW,
    entries: notices,
    revokes: [],
  };
}

describe("parseLifetime", () => {
  it("reads minutes, hours and days", () => {
    expect(parseLifetime("90m")).toBe(5_400);
    expect(parseLifetime("36h")).toBe(129_600);
    expect(parseLifetime("14d")).toBe(14 * DAY);
  });

  it("refuses everything else", () => {
    for (const text of ["", "0d", "14", "d", "1.5d", "-1d", "14 d", "2w", "1d2h", "014d", "1e3d", "999999d"]) {
      expect(parseLifetime(text), text).toBeNull();
    }
  });
});

describe("draftNotice", () => {
  const base = { id: "update-0-8-3", severity: "warning", text: "Install 0.8.3 by hand.", lifetime: "14d" };

  it("builds the notice the app will read", () => {
    const draft = draftNotice(
      {
        ...base,
        actionUrl: "https://github.com/ummilabs/TheWired/releases/latest",
        actionLabel: "update",
        platforms: ["windows"],
        arch: ["x64"],
        from: "0.8.1",
        below: "0.8.3",
      },
      NOW,
      LINKS,
    );
    expect(draft).toEqual({
      ok: true,
      notice: {
        id: "update-0-8-3",
        severity: "warning",
        text: "Install 0.8.3 by hand.",
        expires_at: NOW + 14 * DAY,
        action: { url: "https://github.com/ummilabs/TheWired/releases/latest", label: "update" },
        target: { platforms: ["windows"], arch: ["x64"], versions: { from: "0.8.1", below: "0.8.3" } },
      },
    });
  });

  it("leaves out what was not asked for", () => {
    const draft = draftNotice(base, NOW, LINKS);
    expect(draft.ok && Object.keys(draft.notice).sort()).toEqual(["expires_at", "id", "severity", "text"]);
  });

  it("what it accepts, the document check accepts at the same moment", () => {
    const draft = draftNotice({ ...base, lifetime: "90d" }, NOW, LINKS);
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    expect(draft.notice.expires_at).toBe(NOW + PROJECT_NOTICE_MAX_LIFETIME_SECS);
    expect(checkNoticeDocument({ notices: [draft.notice] }, { createdAt: NOW, links: LINKS }).ok).toBe(true);
  });

  it("refuses with a reason", () => {
    const refused = (over: Record<string, unknown>) => {
      const draft = draftNotice({ ...base, ...over }, NOW, LINKS);
      return draft.ok ? "accepted" : draft.reason;
    };
    expect(refused({ lifetime: "soon" })).toMatch(/lifetime/);
    expect(refused({ lifetime: "91d" })).toMatch(/90 days/);
    expect(refused({ actionLabel: "update" })).toMatch(/needs an action link/);
    expect(refused({ id: "Has Spaces" })).not.toBe("accepted");
    expect(refused({ severity: "fatal" })).not.toBe("accepted");
    expect(refused({ text: "two\nlines" })).not.toBe("accepted");
    expect(refused({ actionUrl: "https://evil.example/update" })).not.toBe("accepted");
    expect(refused({ actionUrl: "https://thewired.app/space/someone-elses" })).not.toBe("accepted");
    expect(refused({ actionUrl: "https://thewired.app/support", actionLabel: "Click here" })).not.toBe("accepted");
    expect(refused({ platforms: ["windows", "beos"] })).not.toBe("accepted");
    expect(refused({ arch: ["x86"] })).not.toBe("accepted");
    expect(refused({ from: "0.8" })).not.toBe("accepted");
    expect(refused({ from: "0.9.0", below: "0.8.0" })).not.toBe("accepted");
  });
});

describe("audienceMatrix", () => {
  it("covers every platform with both architectures, and the web app with none", () => {
    expect(AUDIENCE_COLUMNS.map((c) => c.label)).toEqual([
      "Windows x64",
      "Windows arm64",
      "macOS x64",
      "macOS arm64",
      "Linux x64",
      "Linux arm64",
      "Web",
    ]);
    expect(AUDIENCE_COLUMNS[column("Web")].arch).toBeNull();
  });

  it("an untargeted notice is shown everywhere", () => {
    const rows = audienceMatrix(notice("a"), ["0.8.3", "0.9.0"], NOW);
    expect(rows.map((r) => r.version)).toEqual(["0.8.3", "0.9.0"]);
    for (const row of rows) expect(row.sees.every(Boolean)).toBe(true);
  });

  it("the version range includes its start and stops before its end", () => {
    const target = { platforms: ["windows" as const], versions: { from: "0.8.1", below: "0.8.3" } };
    const rows = audienceMatrix(notice("a", { target }), ["0.8.0", "0.8.1", "0.8.2", "0.8.3-rc.1", "0.8.3"], NOW);
    const win = column("Windows x64");
    expect(rows.map((r) => r.sees[win])).toEqual([false, true, true, true, false]);
    expect(rows.every((r) => !r.sees[column("macOS arm64")] && !r.sees[column("Web")])).toBe(true);
    expect(rows[1].sees[column("Windows arm64")]).toBe(true);
  });

  it("a notice for one architecture never reaches the web app", () => {
    const [row] = audienceMatrix(notice("a", { target: { arch: ["arm64"] } }), ["0.9.0"], NOW);
    expect(row.sees).toEqual([false, true, false, true, false, true, false]);
  });

  it("an expired notice is shown nowhere", () => {
    const [row] = audienceMatrix(notice("a"), ["0.9.0"], NOW + DAY);
    expect(row.sees.some(Boolean)).toBe(false);
  });

  it("agrees with what an app shows", () => {
    const list = [
      notice("a", { target: { platforms: ["linux"], versions: { below: "0.9.0" } } }),
      notice("b", { target: { arch: ["x64"] } }),
    ];
    for (const version of ["0.8.3", "0.9.0"]) {
      AUDIENCE_COLUMNS.forEach(({ platform, arch }, i) => {
        const shown = noticesFor(held(list), { platform, arch, version }, NOW, { links: LINKS }).map((n) => n.id);
        for (const entry of list) {
          const [row] = audienceMatrix(entry, [version], NOW);
          expect(row.sees[i], `${entry.id} ${platform} ${arch} ${version}`).toBe(shown.includes(entry.id));
        }
      });
    }
  });
});

describe("describeTarget", () => {
  it("says who a notice is for", () => {
    expect(describeTarget(notice("a"))).toBe("every platform, every architecture, every version");
    expect(describeTarget(notice("a", { target: { platforms: ["windows", "linux"] } }))).toBe(
      "platforms: windows, linux; every architecture; every version",
    );
    expect(describeTarget(notice("a", { target: { arch: ["x64"] } }))).toContain("never the web app");
    expect(describeTarget(notice("a", { target: { versions: { from: "0.8.1", below: "0.8.3" } } }))).toContain(
      "versions from 0.8.1 up to, not including, 0.8.3",
    );
    expect(describeTarget(notice("a", { target: { versions: { from: "0.8.1" } } }))).toContain("versions from 0.8.1 on");
    expect(describeTarget(notice("a", { target: { versions: { below: "0.8.3" } } }))).toContain("versions before 0.8.3");
  });
});

describe("sortVersions", () => {
  it("orders by version, not by text, drops what is no version, and repeats", () => {
    expect(sortVersions(["0.10.0", "0.9.0", "0.8.3", "nightly", "0.9.0", "0.9.0-beta.1", "v1.0.0", "1.0"])).toEqual([
      "0.8.3",
      "0.9.0-beta.1",
      "0.9.0",
      "0.10.0",
    ]);
  });
});

describe("crowdedAudiences", () => {
  it("is silent while every app can show all that applies", () => {
    const list = [notice("a"), notice("b"), notice("c"), notice("d", { target: { platforms: ["web"] } })];
    const crowded = crowdedAudiences(list, ["0.9.0"], NOW);
    expect(crowded.map((c) => c.label)).toEqual(["Web 0.9.0"]);
    expect(crowded[0].cut).toEqual(["d"]);
  });

  it("names what falls off: the least severe, then the last in the document", () => {
    const list = [
      notice("info-1"),
      notice("info-2"),
      notice("warn", { severity: "warning" }),
      notice("crit", { severity: "critical" }),
      notice("info-3"),
    ];
    const crowded = crowdedAudiences(list, ["0.9.0"], NOW);
    expect(crowded).toHaveLength(AUDIENCE_COLUMNS.length);
    for (const entry of crowded) expect(entry.cut).toEqual(["info-2", "info-3"]);
    // The same three an app keeps.
    const shown = noticesFor(held(list), { platform: "web", arch: null, version: "0.9.0" }, NOW, { links: LINKS });
    expect(shown.map((n) => n.id)).toEqual(["crit", "warn", "info-1"]);
  });

  it("does not count what has expired", () => {
    const list = [notice("a"), notice("b"), notice("c"), notice("old", { expires_at: NOW })];
    expect(crowdedAudiences(list, ["0.9.0"], NOW)).toEqual([]);
  });
});

describe("putNotice", () => {
  it("adds a new notice at the end", () => {
    const put = putNotice([notice("a")], notice("b"), NOW);
    expect(put.notices.map((n) => n.id)).toEqual(["a", "b"]);
    expect(put).toMatchObject({ replaced: false, expired: [] });
  });

  it("replaces the one with the same id, in its place", () => {
    const put = putNotice([notice("a"), notice("b"), notice("c")], notice("b", { text: "New words." }), NOW);
    expect(put.notices.map((n) => n.id)).toEqual(["a", "b", "c"]);
    expect(put.notices[1].text).toBe("New words.");
    expect(put.replaced).toBe(true);
  });

  it("leaves out what has expired, and says so", () => {
    const put = putNotice([notice("old", { expires_at: NOW }), notice("a")], notice("b"), NOW);
    expect(put.notices.map((n) => n.id)).toEqual(["a", "b"]);
    expect(put.expired).toEqual(["old"]);
  });

  it("an expired notice published again is new, not reported as left out", () => {
    const put = putNotice([notice("a", { expires_at: NOW - 1 })], notice("a"), NOW);
    expect(put.notices).toEqual([notice("a")]);
    expect(put).toMatchObject({ replaced: false, expired: [] });
  });

  it("does not change the list it was given", () => {
    const current = [notice("a")];
    putNotice(current, notice("a", { text: "Other." }), NOW);
    expect(current).toEqual([notice("a")]);
  });
});

describe("removeNotice", () => {
  it("takes one notice out and keeps the order of the rest", () => {
    const gone = removeNotice([notice("a"), notice("b"), notice("c")], "b", NOW);
    expect(gone.notices.map((n) => n.id)).toEqual(["a", "c"]);
    expect(gone).toMatchObject({ found: true, expired: [] });
  });

  it("says when there was no such notice", () => {
    const gone = removeNotice([notice("a")], "zzz", NOW);
    expect(gone.found).toBe(false);
    expect(gone.notices.map((n) => n.id)).toEqual(["a"]);
  });

  it("withdrawing the last notice leaves an empty list, which is still a document", () => {
    const gone = removeNotice([notice("a")], "a", NOW);
    expect(gone.notices).toEqual([]);
    expect(checkNoticeDocument({ notices: gone.notices }, { createdAt: NOW, links: LINKS }).ok).toBe(true);
  });

  it("an expired notice can still be withdrawn by name", () => {
    const gone = removeNotice([notice("old", { expires_at: NOW - 1 }), notice("a")], "old", NOW);
    expect(gone).toMatchObject({ found: true, expired: [] });
    expect(gone.notices.map((n) => n.id)).toEqual(["a"]);
  });
});

describe("keepNotices", () => {
  it("carries over only what is named, and says what it leaves out and what it cannot find", () => {
    const list = [notice("a"), notice("b"), notice("over", { expires_at: NOW })];
    expect(keepNotices(list, [], NOW)).toMatchObject({ notices: [], left: [notice("a"), notice("b")], missing: [], expired: ["over"] });
    expect(keepNotices(list, ["b"], NOW)).toMatchObject({ notices: [notice("b")], left: [notice("a")], missing: [] });
    // One that has expired cannot be carried over, and is not passed over in silence.
    expect(keepNotices(list, ["b", "over", "nope"], NOW).missing).toEqual(["over", "nope"]);
  });
});

describe("the documents at hand", () => {
  const doc = (author: string, createdAt: number, id = `${author}-${createdAt}`): ReadNoticeDocument => {
    const base = held([]);
    return { ...base, author, createdAt, event: { ...base.event, id, pubkey: author, created_at: createdAt } };
  };

  it("a revoked key's date does not count, so it cannot push a revocation out of reach", () => {
    const docs = [doc("leaked", NOW + 900), doc("recovery", NOW - 500), doc("other", NOW - 100)];
    expect(latestDate(docs, [])).toBe(NOW + 900);
    expect(latestDate(docs, ["leaked"])).toBe(NOW - 100);
    expect(latestDate([], [])).toBe(0);
  });

  it("a mirror file holds the newest document of each key, and none of a revoked one", () => {
    const docs = [doc("a", NOW - 9), doc("b", NOW - 5), doc("a", NOW - 1), doc("leaked", NOW), doc("b", NOW - 5, "a-lower-id")];
    expect(newestPerKey(docs, ["leaked"]).map((d) => d.event.id)).toEqual([`a-${NOW - 1}`, "a-lower-id"]);
  });
});
