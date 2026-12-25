import { describe, it, expect } from "vitest";
import { getSatoshisAmountFromBolt11 } from "nostr-tools/nip57";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { makeInvoice } from "@/__tests__/helpers/invoice";
import { bech32Bytes } from "../bech32";
import { invoiceLifetime, invoiceMsat, isPreimage } from "../bolt11";

/** The part after the amount: any bech32 characters, which "1" is not one of. */
const DATA = "p3unwfusp5t9r3yymhpfqculx78u027lxspgxcr2n2987qqqqqqqqqqqqqqqqqqqqqqqqqq";

describe("invoiceMsat", () => {
  it.each([
    ["1", 100_000_000_000],
    ["25m", 2_500_000_000],
    ["2500u", 250_000_000],
    ["10u", 1_000_000],
    ["11u", 1_100_000],
    ["210n", 21_000],
    ["1n", 100],
    ["70p", 7],
  ])("reads %s as nostr-tools does", (amount, msat) => {
    const invoice = `lnbc${amount}1${DATA}`;
    expect(invoiceMsat(invoice)).toBe(msat);
    expect(Math.round(getSatoshisAmountFromBolt11(invoice) * 1000)).toBe(msat);
  });

  it("reads an invoice in capitals, as QR codes have them", () => {
    expect(invoiceMsat(`lnbc10u1${DATA}`.toUpperCase())).toBe(1_000_000);
  });

  it.each([
    ["no amount", `lnbc1${DATA}`],
    ["an amount of zero", `lnbc0u1${DATA}`],
    ["less than a millisat", `lnbc15p1${DATA}`],
    ["more bitcoin than there is", `lnbc${"9".repeat(30)}m1${DATA}`],
    ["a test network", `lntb10u1${DATA}`],
    ["a private test network", `lnbcrt10u1${DATA}`],
    ["an unknown unit", `lnbc10x1${DATA}`],
    ["a sign", `lnbc-10u1${DATA}`],
    ["nothing after the amount", "lnbc10u1"],
    ["an empty string", ""],
  ])("answers 0 for %s", (_name, invoice) => {
    expect(invoiceMsat(invoice)).toBe(0);
  });

  it("does not read an amount where the wallet would find another one", () => {
    // The last "1" ends the amount. Reading only the start of the string would say 1000 sats.
    expect(invoiceMsat(`lnbc10u1${DATA}lnbc500m1${DATA}`)).toBe(0);
    expect(invoiceMsat(`lnbc10u1${DATA} lnbc500m1${DATA}`)).toBe(0);
  });
});

/** "Please send $3 for a cup of coffee to the same peer, within one minute", from BOLT-11. */
const COFFEE =
  "lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh";

describe("invoiceLifetime", () => {
  it("reads the example of the specification", () => {
    expect(invoiceLifetime(COFFEE)).toBe(60);
    expect(invoiceLifetime(COFFEE.toUpperCase())).toBe(60);
  });

  it.each([1, 31, 32, 600, 86_400, 2_592_000])("reads %i seconds", (lifetime) => {
    expect(invoiceLifetime(makeInvoice({ lifetime }).bolt11)).toBe(lifetime);
  });

  it("is an hour where the invoice does not say", () => {
    expect(invoiceLifetime(makeInvoice().bolt11)).toBe(3600);
  });

  it("is a year at most, whatever a provider writes", () => {
    expect(invoiceLifetime(makeInvoice({ lifetime: Number.MAX_SAFE_INTEGER }).bolt11)).toBe(31_536_000);
  });

  it.each([
    ["nothing", ""],
    ["a few characters", "lnbc10u1p3unwfusp5t9r3"],
    ["characters bech32 has not", `lnbc10u1${"b".repeat(300)}`],
    ["a field longer than the invoice", `lnbc10u1${"q".repeat(7)}xll${"q".repeat(120)}`],
    ["a field that is cut off", `lnbc10u1${"q".repeat(7)}xl${"q".repeat(110)}`],
  ])("comes to an end on %s", (_name, invoice) => {
    expect(invoiceLifetime(invoice)).toBeLessThanOrEqual(31_536_000);
  });
});

describe("isPreimage", () => {
  const { bolt11, preimage } = makeInvoice();

  it("knows the preimage that belongs to an invoice", () => {
    expect(isPreimage(preimage, bolt11)).toBe(true);
    expect(isPreimage(preimage.toUpperCase(), bolt11.toUpperCase())).toBe(true);
  });

  it("finds the payment hash where the specification's example has it", () => {
    // 0001020304050607080900010203040506070809000102030405060708090102, as BOLT-11 gives it.
    const hash = bech32Bytes(COFFEE.slice(COFFEE.indexOf("pp5") + 3).slice(0, 52));
    expect([...hash]).toEqual([...Array(32).keys()].map((i) => (i < 30 ? i % 10 : i - 29)));
  });

  it.each([
    ["another payment's", makeInvoice().preimage],
    ["zeros, as LND has them for a payment that failed", "0".repeat(64)],
    ["the payment hash itself", bytesToHex(sha256(hexToBytes(preimage)))],
    ["half of it", preimage.slice(32)],
    ["no hex", "z".repeat(64)],
    ["an empty string", ""],
    ["nothing", undefined],
    ["null", null],
    ["a number", 1],
  ])("does not take %s", (_name, other) => {
    expect(isPreimage(other, bolt11)).toBe(false);
  });

  it("passes over a payment hash of the wrong length, as every reader has to", () => {
    const at = bolt11.indexOf("pp5");
    // Type "p", length "qz" (2) and two characters.
    expect(isPreimage(preimage, `${bolt11.slice(0, at)}pqzqq${bolt11.slice(at)}`)).toBe(true);
  });

  it("proves nothing about an invoice that cannot be read", () => {
    expect(isPreimage(preimage, "lnbc10u1p3unwfusp5t9r3")).toBe(false);
    expect(isPreimage(preimage, bolt11.replace("pp5", "pb5"))).toBe(false);
  });
});
