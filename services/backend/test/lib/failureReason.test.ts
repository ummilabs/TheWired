import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { MARCUS } from "../helpers/testUsers.js";
import { db } from "../../src/db/connection.js";
import { failureReason } from "../../src/lib/failureReason.js";

describe("failureReason", () => {
  it("is what the database says about a failed query, without the statement and its parameters", async () => {
    const err = await db.execute(sql`SELECT * FROM app.no_such_table WHERE pubkey = ${MARCUS.pubkey}`).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain(MARCUS.pubkey);
    expect(failureReason(err)).toBe('relation "app.no_such_table" does not exist');
  });

  it("cuts keys and event ids short, wherever they come from", () => {
    const err = new Error(`Request to http://search/indexes/profiles/documents/${MARCUS.pubkey} has failed`);
    expect(failureReason(err)).toBe(
      `Request to http://search/indexes/profiles/documents/${MARCUS.pubkey.slice(0, 12)}… has failed`,
    );
  });

  it("is the message of any other error, and the code of one that has none", () => {
    expect(failureReason(new Error("away"))).toBe("away");
    expect(failureReason(Object.assign(new Error(""), { code: "ECONNREFUSED" }))).toBe("ECONNREFUSED");
    expect(failureReason(undefined)).toBe("unknown error");
  });
});
