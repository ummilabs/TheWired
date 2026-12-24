import { describe, it, expect } from "vitest";
import { getSatoshisAmountFromBolt11 } from "nostr-tools/nip57";
import { invoiceMsat } from "../bolt11";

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
