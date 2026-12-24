/**
 * An identity key is deleted from the keystore only when the person asks for
 * it, through one file, from three places:
 *
 *  - the question asked at logout ("also remove the key from this computer"),
 *  - Settings › Security › Delete Key,
 *  - the list of stored keys on the login screen and in Add Account ("remove
 *    from this computer"), for an account that is not signed in.
 *
 * All three sit behind a second step and the backup warning, and none says
 * "removed" unless the keystore did. Logging out used to delete the key
 * silently, which ended the account for anyone without a backup. This reads
 * the source and fails on any other caller, naming the file.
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
/** The one file that sends it. */
const REMOVER = "features/identity/removeKeysOnLogout.ts";
/**
 * The functions in that file that send it, and the only files allowed to use
 * each: one that removes a key as part of a logout, one for a key whose
 * account is not signed in.
 */
const REMOVERS: Record<string, string[]> = {
  logOutRemovingKeys: ["features/identity/LogoutKeyDialog.tsx", "features/settings/SecuritySettingsTab.tsx"],
  removeStoredKey: ["features/identity/RemoveStoredKeyDialog.tsx"],
};
const used = (name: string) => new RegExp(`\\b${name}\\b`);

const filesMatching = (pattern: RegExp) => FILES.filter(({ text }) => pattern.test(text)).map(({ rel }) => rel);

describe("keystore_delete_key callers", () => {
  it("is sent from one file", () => {
    expect(filesMatching(DELETE_KEY_COMMAND)).toEqual([REMOVER]);
  });

  // A third function there would be a third way to delete a key that the
  // lists below know nothing about.
  it("which exports the two functions that send it, their error, and nothing else", () => {
    const remover = FILES.find((f) => f.rel === REMOVER);
    expect(remover, REMOVER).toBeDefined();
    const exported = [...remover!.text.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class)\s+(\w+)/gm)].map((m) => m[1]);
    expect(exported.sort()).toEqual(["KeyNotRemovedError", ...Object.keys(REMOVERS)].sort());
    // Nothing re-exported under another name either.
    expect(/^export\s*(\{|\*)/m.test(remover!.text)).toBe(false);
  });

  it.each(Object.entries(REMOVERS))("%s is used by the files listed for it, and by nothing else", (name, users) => {
    expect(filesMatching(used(name)).sort()).toEqual([...users, REMOVER].sort());
  });

  it("the plain logout path never deletes a key", () => {
    for (const rel of ["lib/nostr/login/accounts.ts", "lib/nostr/login/cleanup.ts", "lib/nostr/tauriSigner.ts"]) {
      const file = FILES.find((f) => f.rel === rel);
      // Guards the glob too: a misrooted match would pass the checks above for the wrong reason.
      expect(file, rel).toBeDefined();
      expect(DELETE_KEY_COMMAND.test(file!.text), rel).toBe(false);
      for (const name of Object.keys(REMOVERS)) expect(used(name).test(file!.text), `${rel}: ${name}`).toBe(false);
    }
  });

  // The list of stored keys opens its dialog; the dialog is the caller. A row
  // that removed a key by itself would skip the warning.
  it("the list of stored keys never removes a key itself", () => {
    const list = FILES.find((f) => f.rel === "features/identity/StoredKeys.tsx");
    expect(list).toBeDefined();
    for (const name of Object.keys(REMOVERS)) expect(used(name).test(list!.text), name).toBe(false);
  });
});
