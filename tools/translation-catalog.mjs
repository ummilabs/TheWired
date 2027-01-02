#!/usr/bin/env node
/**
 * Writes client/src-tauri/src/translate/catalog.json: every file the
 * translation feature may download, with its size and SHA-256. The app fetches
 * nothing that is not in there (docs/TRANSLATION.md).
 *
 *   node tools/translation-catalog.mjs          ask Mozilla what there is, write the catalogue
 *   node tools/translation-catalog.mjs --urls   print each file's URL, size and digest (to mirror them)
 *
 * The engine is not picked up by itself. Its glue code (client/src/features/
 * translate/engine/vendor/) has to fit the binary, so both are changed
 * together, by hand.
 */
import { readFileSync, writeFileSync } from "node:fs";

const OUT = new URL("../client/src-tauri/src/translate/catalog.json", import.meta.url);
const RECORDS = "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models-v2/records";
const HOST = "https://firefox-settings-attachments.cdn.mozilla.net/";

if (process.argv.includes("--urls")) {
  const { engine, pairs } = JSON.parse(readFileSync(OUT, "utf8"));
  for (const file of [engine, ...Object.values(pairs).flatMap((pair) => pair.files)]) {
    console.log(`${HOST}${file.path}\t${file.size}\t${file.sha256}`);
  }
  process.exit(0);
}

const ENGINE = {
  kind: "engine",
  path: "main-workspace/translations-wasm-v2/a76f9efe-b185-4a7f-9c3b-5f5d216d12e6.zst",
  size: 1211955,
  sha256: "327fcfc7b7e9d95f6fa0844ebf899cfc05469872ef02d3aef5783182839a6255",
  rawSize: 4960506,
  rawSha256: "f38ef807636a7c994afedaab7ff8ffe0d590d21897f05139f747b80fd7bbe926",
};

const answer = await fetch(RECORDS);
if (!answer.ok) throw new Error(`The model list answered with HTTP ${answer.status}`);
const { data } = await answer.json();

/** Phones get smaller variants, and some pairs are still being tried out. */
const released = data.filter(({ filter_expression: only = "" }) => only === "" || only === "env.appinfo.OS != 'Android'");
const newestFirst = (a, b) => b.localeCompare(a, "en", { numeric: true });
const KINDS = ["model", "lex", "vocab", "srcvocab", "trgvocab"];

const pairs = {};
const names = [...new Set(released.map((r) => `${r.sourceLanguage}>${r.targetLanguage}`))].sort();
for (const name of names) {
  const all = released.filter((r) => `${r.sourceLanguage}>${r.targetLanguage}` === name);
  // A newer version can be there in part: take the newest that is complete.
  const sets = [...new Set(all.map((r) => r.version))].sort(newestFirst).flatMap((version) =>
    [...new Set(all.filter((r) => r.version === version).map((r) => r.architecture))]
      .sort((a, b) => rank(b) - rank(a))
      .map((architecture) => all.filter((r) => r.version === version && r.architecture === architecture)),
  );
  const files = sets.find(isComplete);
  if (!files) {
    console.warn(`left out, files are missing: ${name}`);
    continue;
  }
  pairs[name] = {
    // Which arithmetic the model was made for; the engine has to be told.
    precision: files.find((f) => f.fileType === "model").name.endsWith("intgemm8.bin") ? "int8shiftAll" : "int8shiftAlphaAll",
    files: files
      .sort((a, b) => KINDS.indexOf(a.fileType) - KINDS.indexOf(b.fileType))
      .map((f) => ({
        kind: f.fileType,
        path: f.attachment.location,
        size: f.attachment.size,
        sha256: f.attachment.hash,
        rawSize: f.decompressedSize,
        rawSha256: f.decompressedHash,
      })),
  };
}

function rank(architecture) {
  return ["tiny", "base", "base-memory"].indexOf(architecture);
}

function isComplete(files) {
  const kinds = files.map((f) => f.fileType);
  const vocabs = kinds.includes("vocab") ? 1 : kinds.includes("srcvocab") && kinds.includes("trgvocab") ? 2 : 0;
  return kinds.includes("model") && kinds.includes("lex") && vocabs > 0 && kinds.length === 2 + vocabs;
}

writeFileSync(OUT, `${JSON.stringify({ engine: ENGINE, pairs }, null, 1)}\n`);
const sizes = Object.values(pairs).map((pair) => pair.files.reduce((sum, f) => sum + f.size, 0));
console.log(
  `${sizes.length} pairs, ${(Math.min(...sizes) / 1e6).toFixed(0)}-${(Math.max(...sizes) / 1e6).toFixed(0)} MB each, ${(sizes.reduce((a, b) => a + b) / 1e9).toFixed(2)} GB in all`,
);
