/**
 * An identity key is deleted from the keystore only when the person asks for
 * it, through one function, from two places:
 *
 *  - the question asked at logout ("also remove the key from this computer"),
 *  - Settings › Security › Delete Key.
 *
 * Both sit behind a second step and the backup warning, and both keep the
 * account signed in when the key could not be removed. Logging out used to
 * delete the key silently, which ended the account for anyone without a
 * backup. This reads the source and fails on any other caller, naming the file.
 */
import { describe, it, expect } from "vitest";

// Every source file as text (tests and type declarations excluded).
const RAW = import.meta.glob<string>(
  ["../**/*.{ts,tsx}", "!../**/__tests__/**", "!../**/*.test.{ts,tsx}", "!../**/*.d.ts"],
  { query: "?raw", import: "default", eager: true },
);

const FILES = Object.entries(RAW).map(([key, text]) => ({ rel: key.replace(/^\.\.\//, ""), text }));

/** The keystore command, however it is spelled out. */
const DELETE_KEY_COMMAND = /["'`]keystore_delete_key["'`]/;
/** The one function that sends it. */
const REMOVER = "features/identity/removeKeysOnLogout.ts";
const REMOVER_USE = /\blogOutRemovingKeys\b/;

const filesMatching = (pattern: RegExp) => FILES.filter(({ text }) => pattern.test(text)).map(({ rel }) => rel);

describe("keystore_delete_key callers", () => {
  it("is sent from one function", () => {
    expect(filesMatching(DELETE_KEY_COMMAND)).toEqual([REMOVER]);
  });

  it("which is used by the logout question and by Delete Key, and by nothing else", () => {
    expect(filesMatching(REMOVER_USE).sort()).toEqual([
      "features/identity/LogoutKeyDialog.tsx",
      REMOVER,
      "features/settings/SecuritySettingsTab.tsx",
    ]);
  });

  it("the plain logout path never deletes a key", () => {
    for (const rel of ["lib/nostr/login/accounts.ts", "lib/nostr/login/cleanup.ts", "lib/nostr/tauriSigner.ts"]) {
      const file = FILES.find((f) => f.rel === rel);
      // Guards the glob too: a misrooted match would pass the checks above for the wrong reason.
      expect(file, rel).toBeDefined();
      expect(DELETE_KEY_COMMAND.test(file!.text), rel).toBe(false);
      expect(REMOVER_USE.test(file!.text), rel).toBe(false);
    }
  });
});
