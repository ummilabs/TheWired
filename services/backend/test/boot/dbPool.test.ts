/** The pool's limits reach Postgres. */
import { describe, it, expect } from "vitest";
import { sql } from "drizzle-orm";
import { db, POOL_OPTIONS } from "../../src/db/connection.js";

const setting = async (name: string) =>
  (await db.execute(sql`SELECT setting FROM pg_settings WHERE name = ${name}`))[0].setting;

describe("database pool", () => {
  it("is bounded and does not wait for good on a database that is away", () => {
    expect(POOL_OPTIONS.max).toBe(20);
    expect(POOL_OPTIONS.connect_timeout).toBeGreaterThan(0);
    expect(POOL_OPTIONS.max_lifetime).toBeGreaterThan(0);
  });

  it("sets the session limits on its connections", async () => {
    expect(await setting("statement_timeout")).toBe("300000");
    expect(await setting("idle_in_transaction_session_timeout")).toBe("60000");
    expect(await setting("application_name")).toBe("thewired-backend");
  });
});
