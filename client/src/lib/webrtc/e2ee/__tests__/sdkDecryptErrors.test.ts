/**
 * What asking for a lost key relies on in livekit-client, checked against its
 * real encryption worker (docs/E2EE_CALLS.md §4.1).
 *
 * Somebody who leaves and comes back starts again at index 0 with a new key.
 * The worker has no way to drop a key, so it still holds their old one there.
 * If the new one was lost it has to say that it cannot decrypt them, and it has
 * to take the new key when that comes. An SDK update that changes this fails
 * here instead of in a voice channel.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { NostrKeyProvider } from "../NostrKeyProvider";

const TALKER = "f".repeat(64);
const THEM = "a".repeat(64);

interface Frame {
  data: ArrayBuffer;
  timestamp: number;
  getMetadata: () => { synchronizationSource: number };
}

const provider = new NostrKeyProvider();
let errors: string[] = [];
let acks: Array<() => void> = [];

function tell(kind: string, data: object): void {
  (globalThis as unknown as { onmessage: (e: { data: unknown }) => void }).onmessage({ data: { kind, data } });
}
/** The worker takes its messages one after the other and answers this one. */
const handled = () =>
  new Promise<void>((resolve) => {
    acks.push(resolve);
    tell("enable", { enabled: true, local: true });
  });

beforeAll(async () => {
  // jsdom brings an ArrayBuffer and a Uint8Array of its own, which Node's
  // WebCrypto refuses. TextEncoder is Node's, and so is what it returns.
  const bytes = new TextEncoder().encode("x");
  vi.stubGlobal("ArrayBuffer", bytes.buffer.constructor);
  vi.stubGlobal("Uint8Array", bytes.constructor);
  vi.stubGlobal("self", globalThis);
  vi.stubGlobal("onmessage", null);
  vi.stubGlobal("postMessage", (m: { kind: string; data: { error: Error; participantIdentity: string } }) => {
    if (m.kind === "enable") acks.shift()?.();
    if (m.kind === "error") errors.push(`${m.data.error.message.split(":")[0]} ${m.data.participantIdentity}`);
  });
  await import("livekit-client/e2ee-worker");
  tell("init", { loglevel: "silent", keyProviderOptions: provider.getOptions() });
  provider.on("setKey" as never, ((info: object) => tell("setKey", { ...info, updateCurrentKeyIndex: true })) as never);
  await handled();
}, 30_000);
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  errors = [];
  acks = [];
});

async function setKey(identity: string, fill: number, idx = 0): Promise<void> {
  await provider.setSenderKey(identity, new Uint8Array(32).fill(fill), idx);
  await handled();
}

/** One audio track through the worker: frames go in at `send`, come out in `out`. */
async function track(kind: "encode" | "decode", participantIdentity: string, trackId: string) {
  const out: Frame[] = [];
  const pipe = new TransformStream<Frame, Frame>();
  const writer = pipe.writable.getWriter();
  tell(kind, {
    participantIdentity,
    trackId,
    encrypted: true,
    hasPacketTrailer: false,
    readableStream: pipe.readable,
    writableStream: new WritableStream<Frame>({ write: (frame) => void out.push(frame) }),
  });
  await handled();
  return { out, send: (frame: Frame) => writer.write({ ...frame, data: frame.data.slice(0) }) };
}

/** A frame as it leaves somebody who encodes with this key. */
async function frameUnder(fill: number, idx = 0): Promise<Frame> {
  await setKey(TALKER, fill, idx);
  const mic = await track("encode", TALKER, `mic-${fill}-${idx}`);
  await mic.send({
    data: new Uint8Array(40).fill(9).buffer,
    timestamp: 1,
    getMetadata: () => ({ synchronizationSource: 1 }),
  });
  await vi.waitFor(() => expect(mic.out).toHaveLength(1));
  return mic.out[0];
}

describe("the encryption worker of the SDK", () => {
  it("reports a new key 0 it does not have, although it holds the old one, and takes it when it comes", async () => {
    const frame = await frameUnder(2);
    await setKey(THEM, 1); // from before they left
    const ear = await track("decode", THEM, "back again");
    await ear.send(frame);
    await vi.waitFor(() => expect(errors).toEqual([`InvalidKey ${THEM}`]));
    expect(ear.out).toHaveLength(0);

    await setKey(THEM, 2);
    await ear.send(frame);
    await vi.waitFor(() => expect(ear.out).toHaveLength(1));
    expect([...new Uint8Array(ear.out[0].data)]).toEqual(new Array(40).fill(9));
  });

  it("reports an index it has no key for a few times, then says nothing for a minute", async () => {
    const frame = await frameUnder(3, 7);
    const ear = await track("decode", THEM, "missed a change");
    const start = Date.now();
    const reportedAt: number[] = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let s = 0; s <= 66; s++) {
      vi.setSystemTime(start + s * 1000);
      const before = errors.length;
      await ear.send(frame);
      await handled();
      if (errors.length > before) reportedAt.push(s);
    }
    expect(new Set(errors)).toEqual(new Set([`MissingKey ${THEM}`]));
    expect(reportedAt).toEqual([0, 1, 2, 3, 4, 5, 66]);
  });
});
