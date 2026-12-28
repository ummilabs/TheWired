import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { spoolUpload } from "../../src/lib/spoolUpload.js";
import { sha256Hex } from "../helpers/media.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "spool-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const pieces = [Buffer.from("one "), Buffer.from("two "), Buffer.from("three")];
const whole = Buffer.concat(pieces);

describe("spoolUpload", () => {
  it("writes the body and reports its hash and size", async () => {
    const upload = await spoolUpload(Readable.from(pieces), dir, whole.length);
    expect(upload).toMatchObject({ sha256: sha256Hex(whole), size: whole.length });
    expect(await readFile(upload!.tempPath)).toEqual(whole);
  });

  it("takes an empty body", async () => {
    expect(await spoolUpload(Readable.from([]), dir, 10)).toMatchObject({ sha256: sha256Hex(""), size: 0 });
  });

  it("answers null for one byte too many, keeps nothing and reads past the rest", async () => {
    const body = Readable.from(pieces);
    expect(await spoolUpload(body, dir, whole.length - 1)).toBeNull();
    expect(await readdir(dir)).toEqual([]);
    await expect.poll(() => body.readableEnded).toBe(true);
  });

  it("throws what broke the body, and keeps nothing", async () => {
    async function* broken() {
      yield pieces[0];
      throw new Error("connection lost");
    }
    await expect(spoolUpload(Readable.from(broken()), dir, 100)).rejects.toThrow("connection lost");
    expect(await readdir(dir)).toEqual([]);
  });

  it("throws for a body that was gone before it was read", async () => {
    const body = Readable.from(pieces);
    body.destroy();
    await expect(spoolUpload(body, dir, 100)).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it("throws, instead of taking the process down, when the file can't be written", async () => {
    const body = Readable.from(pieces);
    await expect(spoolUpload(body, join(dir, "missing"), 100)).rejects.toMatchObject({ code: "ENOENT" });
    await expect.poll(() => body.readableEnded).toBe(true);
  });
});
