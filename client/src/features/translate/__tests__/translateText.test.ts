import { describe, expect, it, vi } from "vitest";
import { keep, references, wordsOf } from "../keep";
import { translateText } from "../translateText";

const NPUB = "nostr:npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6";

/** An engine that turns the words into capitals and copies names, as the real one does. */
const shout = vi.fn(async (texts: string[]) => texts.map((text) => text.replace(/@user\d+|\p{L}+/gu, (w) => (w[0] === "@" ? w : w.toUpperCase()))));
const answering = (change: (text: string) => string) => async (texts: string[]) => texts.map(change);

describe("what a translation leaves alone", () => {
  it.each([
    ["a mention", NPUB],
    ["a link", "https://example.com/some/page?a=b&c=d#e"],
    ["a link without a dot in its host", "http://localhost:9080/abc"],
    ["a relay", "wss://relay.example.com"],
    ["a bare domain", "example.com/page"],
    ["a hashtag", "#bitcoin"],
    ["a hashtag in another script", "#музыка"],
    ["a custom emoji", ":party_parrot:"],
    ["code", "`npm install foo`"],
    ["an address", "someone@example.com"],
    ["a name", "@jack"],
    ["an invoice", `lnbc10u1p${"3k5x7".repeat(12)}`],
  ])("%s", async (_, kept) => {
    expect(await translateText(`hola ${kept} amigo`, shout)).toBe(`HOLA ${kept} AMIGO`);
    expect(wordsOf(`hola ${kept} amigo`)).toBe("hola amigo");
  });

  it("lines, lists, quotes and code blocks", async () => {
    const post = "# uno\n\n- dos\n- tres  \n> cuatro\n1. cinco\n```js\nlet seis = 7;\n```\n   siete";
    expect(await translateText(post, shout)).toBe("# UNO\n\n- DOS\n- TRES  \n> CUATRO\n1. CINCO\n```js\nlet seis = 7;\n```\n   SIETE");
  });

  it("a spoiler stays a spoiler, and is translated inside", async () => {
    expect(await translateText(`fin: ||muere ${NPUB}|| ya`, shout)).toBe(`FIN: ||MUERE ${NPUB}|| YA`);
  });

  it("does not ask the engine about what has no words", async () => {
    shout.mockClear();
    expect(await translateText(`${NPUB} 🎸 21:00 https://example.com`, shout)).toBe(`${NPUB} 🎸 21:00 https://example.com`);
    expect(shout).not.toHaveBeenCalled();
  });

  it("marks of ours that are in the post already", async () => {
    const post = "hola \uE0000\uE001 amigo \uE001 https://example.com";
    const result = await translateText(post, shout);
    expect(result.replace(/\s/g, "")).toBe("HOLA\uE0000\uE001AMIGO\uE001https://example.com");
  });
});

describe("when the engine does not copy a name", () => {
  const post = `mira ${NPUB} en https://example.com/x hoy`;

  it.each([
    ["loses one", (text: string) => text.replace("@user1", "")],
    ["repeats one", (text: string) => text.replace("@user0", "@user0 @user0")],
    ["makes one up", (text: string) => `${text} @user7`],
    ["changes one", (text: string) => text.replace("@user0", "@usuario0")],
    ["answers with nothing but signs", () => " . . . . @user0 @user1"],
  ])("and %s, the words around them are translated in pieces", async (_, change) => {
    const engine = async (texts: string[]) =>
      texts.map((text) => (/@user/.test(text) ? change(text) : text.toUpperCase()));
    expect(await translateText(post, engine)).toBe(`MIRA ${NPUB} EN https://example.com/x HOY`);
  });

  it("puts them where the engine moved them", async () => {
    const engine = answering(() => "On @user1 look at @user0 today");
    expect(await translateText(post, engine)).toBe(`On https://example.com/x look at ${NPUB} today`);
  });

  it("keeps a link and a tag apart from the words that come next to them", async () => {
    const engine = answering(() => "On@user1today @user0s");
    const result = await translateText("mira #bitcoin en https://example.com/x hoy", engine);
    expect(references(result)).toEqual(["#bitcoin", "https://example.com/x"]);
  });
});

describe("what the engine writes is not trusted", () => {
  it.each(["visit https://evil.example now", "see #ad", `ask ${NPUB}`, "run `rm`", "||hidden||", "[a](b) c"])(
    "%j does not get into the post",
    async (answer) => expect(await translateText("hola amigo", answering(() => answer))).toBe("hola amigo"),
  );

  it("nor an answer to fewer texts than were asked", async () => {
    await expect(translateText("hola\namigo", async () => ["one"])).rejects.toThrow("failed");
  });

  it("bold that came back broken is dropped, and the words stay", async () => {
    const engine = answering((text) => (text.includes("**") ? "this is ** very important**" : "this is very important"));
    expect(await translateText("esto es **muy importante**", engine)).toBe("this is very important");
    expect(await translateText("es **muy** importante", shout)).toBe("ES **MUY** IMPORTANTE");
  });
});

describe("a post made to be slow", () => {
  it.each(["a", "_", "*", "`", "|", " ", "@", "#", ":", "](", "a.", "a@", "http://a", "_a ", "\uE000", "\n"])(
    "%j over and over",
    async (bit) => {
      const post = bit.repeat(Math.floor(10_000 / bit.length));
      const start = performance.now();
      keep(`${post}x`);
      await translateText(`${post}x`, async (texts) => texts).catch(() => {});
      expect(performance.now() - start).toBeLessThan(1_000);
    },
  );
});
