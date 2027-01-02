# Translating posts on the device

Under a public post in another language the desktop app shows a quiet line, "Translate from Spanish". A click swaps the text in place; "Show original" puts it back. The translation is made on the reader's computer and is never stored, published or written to the event.

Code: `client/src/features/translate/`, `client/src-tauri/src/translate.rs`, `tools/translation-catalog.mjs`.

## The engine

**Bergamot, the engine and the models that Firefox translates with**, as WASM in a worker. Measured on an M3 Max with macOS 27.2, short posts (one to three sentences):

| | Languages | Download | Time per post | Memory | Verdict |
|---|---|---|---|---|---|
| **Bergamot (WASM)** | 57, each way through English | 14–48 MB per language, engine 1.2 MB | 10–40 ms in WebKit, the first one 35–200 ms | 205 MB with one model, 461 MB with a large one | **chosen** |
| Apple Translation | about 20 (no Persian, no Czech) | by the system | 370–1,065 ms, the first 3.1 s | the system's | macOS only, and macOS 26 for use without a SwiftUI view |
| fxtranslate (Rust) | same models | same | 113–881 ms as WASM | not measured | slower; the native build picks its CPU code at compile time |
| OPUS-MT (ONNX) | per pair | 111–114 MB per language | 112–269 ms | about 600 MB | dropped a sentence, garbled mentions |

One engine for all three platforms, so nothing differs between them but the webview. Engine and models are MPL-2.0. The rest of the app knows only the `TranslationEngine` interface (`types.ts`); `engine/bergamot.ts` is the one file that implements it.

**The worker must stay a classic one, and Mozilla's script as it is.** In a module (strict mode) WebKit makes tail calls of the script's small functions between WASM and WASM, and spoils their arguments. The engine then answers with nothing, with one word over and over, or with a crash; the same code is right in Node and in every test here. So the script is loaded with `importScripts`, and `bergamot.test.ts` pins its digest and the worker's form. After any change to it, translate something in a built app.

## Which language a post is in

`eld` (the extra-small set, 281 kB gzipped, loaded with the first post that is drawn) after shortcuts for scripts that only one language uses. Compared on up to 400 Tatoeba sentences in each of 28 languages, and 40 posts in Nostr slang:

| | English taken for something else | Slang posts taken for something else | Right |
|---|---|---|---|
| **eld, extra small** | 0.0% | 1 of 40 | 89.2% |
| eld, large | 0.0% | 2 | 92.1% |
| tinyld | 0.3% | 2 | 83.2% |
| cld3 | 4.0% | 14 | 86.9% |
| franc | 47.8% | 30 | 64.7% |

A wrong offer is worse than none, so `detect.ts` wants 20 letters, and 60 where the guess is a neighbour of a language the reader knows. For a reader of English, no English sentence got an offer; of the foreign ones 76.1% got the right one, 0.5% a wrong one and 23.4% none, mostly because they were short.

## Rules

- **Public posts only.** `PostText` makes no offer for an event with an `h` or `visibility` tag. Messages, profiles, articles and poll options are not covered.
- **What is not language comes through unchanged** (`keep.ts`, `translateText.ts`): mentions, `nostr:` references, links, hashtags, emoji codes, code, invoices. The engine sees `@user0` in their place, the one form of stand-in that all eight languages tried left alone. A result that lost, repeated or made up one is thrown away and the words between are translated in pieces. A link or mention the model wrote itself never reaches the screen.
- **Nothing is fetched without a yes.** The line names the host and the size first. Every file is in `catalog.json` with its size and SHA-256, checked as downloaded and as unpacked, and again when it is read. The page names a language pair, never an address.
- **Off the startup path.** Only `PostText` is in the startup bundle (`bundleHygiene.test.ts`).
- The worker is stopped after a minute without work: WASM memory never shrinks.
- The reader's languages come from the system. Settings → App turns the offer off and removes downloaded languages.

## Before this is released

**The files come from Mozilla's server, which is paid for and sized for Firefox.** Copy them to a server of our own and change `MODEL_HOST` in `translate.rs`. `node tools/translation-catalog.mjs --urls` lists all of them (2.5 GB). Nothing else changes: the digests stay the same.

Not tried yet: Windows, Linux, Intel Macs, and macOS older than 27. Where the webview has no WASM SIMD, no offer is shown.

## New models

`node tools/translation-catalog.mjs` writes the catalogue anew. The engine is not updated by it: its binary and `engine/vendor/bergamot-translator.js` belong together and change together, with the digest in `bergamot.test.ts`.
