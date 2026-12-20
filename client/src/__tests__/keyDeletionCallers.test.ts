/**
 * An identity key is deleted from the keystore in ONE place: Settings ›
 * Security › Delete Key, behind its confirm step and backup warning.
 *
 * Logging out and removing an account used to delete it too, silently, which
 * ended the account for anyone without a backup. This reads the source and
 * fails on a second caller, naming the file.
 */
import { describe, it, expect } from "vitest";

// Every source file as text (tests and type declarations excluded).
const RAW = import.meta.glob<string>(
  ["../**/*.{ts,tsx}", "!../**/__tests__/**", "!../**/*.test.{ts,tsx}", "!../**/*.d.ts"],
  { query: "?raw", import: "default", eager: true },
);

const FILES = Object.entries(RAW).map(([key, text]) => ({ rel: key.replace(/^\.\.\//, ""), text }));

const DELETE_KEY_CALL = /invoke(<[^>]*>)?\(\s*["'`]keystore_delete_key["'`]/;

describe("keystore_delete_key callers", () => {
  it("is called only from the Delete Key action in Settings › Security", () => {
    const callers = FILES.filter(({ text }) => DELETE_KEY_CALL.test(text)).map(({ rel }) => rel);
    expect(callers).toEqual(["features/settings/SecuritySettingsTab.tsx"]);
  });

  it("reads the files that log an account out", () => {
    // Guards the glob: a misrooted match would pass the check above for the wrong reason.
    const rels = FILES.map(({ rel }) => rel);
    expect(rels).toContain("lib/nostr/login/accounts.ts");
    expect(rels).toContain("lib/nostr/login/cleanup.ts");
  });
});
