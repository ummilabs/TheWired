/**
 * Asking a domain whether it vouches for a NIP-05 address. The domain is a
 * stranger's word for where this server should connect to, so most of this
 * file is about what the request may NOT do. `checkNip05` runs against a local
 * http server: `ask` hands its https request to that server's port, after
 * noting where it was meant to go.
 */
import { describe, it, expect, vi } from "vitest";
import { Resolver } from "node:dns/promises";
import { createSocket } from "node:dgram";
import { createServer, type RequestListener } from "node:http";
import { gzipSync } from "node:zlib";
import { checkNip05, MAX_NOSTR_JSON_BYTES, parseNip05, resolveHost, type Nip05Network } from "../../src/lib/nip05Check.js";
import { pinnedGet } from "../../src/lib/pinnedGet.js";
import { LUNA, MARCUS } from "../helpers/testUsers.js";

const cp = (...points: number[]) => String.fromCodePoint(...points);
const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
const LOOPBACK = [{ address: "127.0.0.1", family: 4 }];
/** In no DNS: whatever is reached through it was reached at a given address. */
const HOST = "nip05.pinned.invalid";
const BOB = { local: "bob", domain: HOST };

async function withServer<T>(onRequest: RequestListener, run: (port: number) => Promise<T>): Promise<T> {
  const http = createServer(onRequest);
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  try {
    return await run((http.address() as { port: number }).port);
  } finally {
    http.closeAllConnections();
    await new Promise<void>((r) => http.close(() => r()));
  }
}

/** Run a whole check of `bob@HOST` for LUNA against a local server. */
async function ask(onRequest: RequestListener, network: Partial<Nip05Network> = {}) {
  const get = vi.fn<typeof pinnedGet>();
  const outcome = await withServer(onRequest, (port) => {
    get.mockImplementation((url, _addresses, opts) => {
      const local = new URL(url);
      local.protocol = "http:";
      local.port = String(port);
      return pinnedGet(local, LOOPBACK, opts);
    });
    return checkNip05(BOB, LUNA.pubkey, { resolve: async () => PUBLIC, get, ...network });
  });
  return { outcome, get };
}

const answering =
  (body: unknown, status = 200): RequestListener =>
  (_req, res) =>
    void res.writeHead(status).end(typeof body === "string" ? body : JSON.stringify(body));
const outcomeOf = async (body: unknown, status?: number) => (await ask(answering(body, status))).outcome;

describe("parseNip05", () => {
  it("reads a name and a domain, in lower case", () => {
    expect(parseNip05("Bob@Example.COM")).toEqual({ local: "bob", domain: "example.com" });
    expect(parseNip05(" a.b-c_9@sub.example.co.uk\n")).toEqual({ local: "a.b-c_9", domain: "sub.example.co.uk" });
  });

  it("takes a domain alone for its root name", () => {
    expect(parseNip05("_@example.com")).toEqual({ local: "_", domain: "example.com" });
    expect(parseNip05("example.com")).toEqual({ local: "_", domain: "example.com" });
  });

  it("asks a domain in another script by its ASCII name, never by the name it looks like", () => {
    expect(parseNip05(`bob@b${cp(0xfc)}cher.de`)?.domain).toBe("xn--bcher-kva.de");
    expect(parseNip05(`bob@g${cp(0x456)}thub.com`)?.domain).toBe("xn--gthub-n2e.com");
    expect(parseNip05("bob@пример.рф")?.domain).toBe("xn--e1afmkfd.xn--p1ai");
  });

  const impossible: Record<string, string> = {
    "no domain": "bob@",
    "no name": "@example.com",
    "a name of one label": "bob@localhost",
    "two @": "bob@example.com@evil.example",
    "a sub-address": "bob+news@example.com",
    "a space in the name": "bob smith@example.com",
    "a letter that lower-cases to ASCII": `${cp(0x212a)}evin@example.com`,
    "a direction override in the name": `${cp(0x202e)}bob@example.com`,
    "a direction override in the domain": `bob@${cp(0x202e)}moc.elpmaxe`,
    "a zero-width space in the domain": `bob@exam${cp(0x200b)}ple.com`,
    "a port": "bob@example.com:8443",
    "a path": "bob@example.com/a",
    "a query": "bob@example.com?a",
    "a fragment": "bob@example.com#a",
    "a percent sign": "bob@example%2ecom",
    "a backslash": "bob@example.com\\a",
    "a tab": "bob@exam\tple.com",
    "a trailing dot": "bob@example.com.",
    "an empty label": "bob@example..com",
    "an underscore": "bob@_dmarc.example.com",
    "a URL": "https://example.com",
    "an IPv4 address": "bob@93.184.216.34",
    "an IPv4 address in hex": "bob@0x7f.1",
    "an IPv4 address as a number": "bob@2130706433",
    "an IPv6 address": "bob@[::1]",
    "a domain longer than one can be": `bob@${"a.".repeat(130)}com`,
    "more than an address can hold": `${"a".repeat(309)}@example.com`,
  };
  for (const [what, claim] of Object.entries(impossible)) {
    it(`refuses ${what}`, () => expect(parseNip05(claim)).toBeNull());
  }

  it("takes one that is as long as an address can be", () => {
    expect(parseNip05(`${"a".repeat(308)}@example.com`)?.domain).toBe("example.com");
  });
});

describe("what the domain answers", () => {
  it("confirms the key it names", async () => {
    expect(await outcomeOf({ names: { alice: MARCUS.pubkey, bob: LUNA.pubkey } })).toBe("match");
    expect(await outcomeOf({ names: { Bob: LUNA.pubkey } })).toBe("match");
  });

  it("denies another key, and a name it does not have", async () => {
    expect(await outcomeOf({ names: { bob: MARCUS.pubkey } })).toBe("denied");
    expect(await outcomeOf({ names: { alice: LUNA.pubkey } })).toBe("denied");
    expect(await outcomeOf({ names: {} })).toBe("denied");
    // The same, as PHP writes it.
    expect(await outcomeOf({ names: [] })).toBe("denied");
    // Hex only, as NIP-05 has it.
    expect(await outcomeOf({ names: { bob: `npub${LUNA.pubkey}` } })).toBe("denied");
  });

  it("denies when there is nothing where the list should be", async () => {
    expect(await outcomeOf("not found", 404)).toBe("denied");
    expect(await outcomeOf({ names: { bob: LUNA.pubkey } }, 404)).toBe("denied");
  });

  /** What a list says about a name, for each of two people. */
  const inList = (names: unknown, local = "bob") =>
    Promise.all(
      [LUNA, MARCUS].map(({ pubkey }) =>
        checkNip05({ local, domain: HOST }, pubkey, {
          resolve: async () => PUBLIC,
          get: async () => ({ status: 200, body: JSON.stringify({ names }) }),
        }),
      ),
    );

  it("gives an address to one person, when two have the name in another case", async () => {
    const [luna, marcus] = [LUNA.pubkey, MARCUS.pubkey];
    // The entry in lower case decides, wherever it stands and whoever it names.
    expect(await inList({ Bob: luna, bob: marcus })).toEqual(["denied", "match"]);
    expect(await inList({ bob: marcus, Bob: luna })).toEqual(["denied", "match"]);
    expect(await inList({ Bob: luna, bob: null })).toEqual(["denied", "denied"]);
    // Without one, it is neither's.
    expect(await inList({ Bob: luna, BOB: marcus })).toEqual(["denied", "denied"]);
    expect(await inList({ Bob: luna, BOB: luna })).toEqual(["match", "denied"]);
  });

  it("does not find a name that only every object has", async () => {
    for (const local of ["constructor", "__proto__", "tostring"]) {
      expect(await inList({}, local), local).toEqual(["denied", "denied"]);
    }
  });

  it("says nothing with something else than a list of names", async () => {
    for (const body of ["<!DOCTYPE html>", "", "null", "[]", "{}", { names: null }, { names: "bob" }, { error: "?" }]) {
      expect(await outcomeOf(body), JSON.stringify(body)).toBe("unreachable");
    }
    // Packed, though nobody asked for that.
    const packed = gzipSync(JSON.stringify({ names: { bob: MARCUS.pubkey } }));
    const { outcome } = await ask((_req, res) => void res.setHeader("content-encoding", "gzip").end(packed));
    expect(outcome).toBe("unreachable");
  });

  it("is read when it starts with a byte order mark", async () => {
    expect(await outcomeOf(cp(0xfeff) + JSON.stringify({ names: { bob: LUNA.pubkey } }))).toBe("match");
  });

  it("says nothing when it is in trouble or turns us away", async () => {
    for (const status of [500, 502, 503, 429, 403, 401]) {
      expect(await outcomeOf({ names: { bob: MARCUS.pubkey } }, status), String(status)).toBe("unreachable");
    }
  });
});

describe("the request", () => {
  it("goes to https on port 443, at the address that was checked", async () => {
    const { get } = await ask(answering({ names: {} }));
    const [url, addresses] = get.mock.calls[0];
    expect(url.href).toBe(`https://${HOST}/.well-known/nostr.json?name=bob`);
    expect(url.port).toBe("");
    expect(addresses).toEqual(PUBLIC);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("says nothing about who asks", async () => {
    const heard: string[][] = [];
    await ask((req, res) => {
      heard.push(req.rawHeaders.filter((_, i) => i % 2 === 0), [req.method!, req.url!]);
      res.setHeader("set-cookie", "id=1").end("{}");
    });
    expect(heard).toEqual([["Accept", "Host", "Connection"], ["GET", "/.well-known/nostr.json?name=bob"]]);
  });

  it("does not follow a redirect", async () => {
    const paths: string[] = [];
    const { outcome } = await ask((req, res) => {
      paths.push(req.url!);
      if (req.url!.startsWith("/.well-known")) res.writeHead(301, { location: "/elsewhere" }).end();
      else res.end(JSON.stringify({ names: { bob: LUNA.pubkey } }));
    });
    expect(outcome).toBe("denied");
    expect(paths).toHaveLength(1);
  });

  it("stops reading a list that is too long while it arrives", async () => {
    let sent = 0;
    const { outcome } = await ask(
      (_req, res) => {
        const chunk = Buffer.alloc(64 * 1024, " ");
        const more = () => {
          if (res.destroyed) return;
          sent += chunk.length;
          if (res.write(chunk)) setImmediate(more);
          else res.once("drain", more);
        };
        more();
      },
      // Far longer than it takes: the length ends this, not the time limit.
      { timeoutMs: 60_000 },
    );
    expect(outcome).toBe("unreachable");
    // The limit, and what was on its way when it was reached.
    expect(sent).toBeGreaterThan(MAX_NOSTR_JSON_BYTES);
    expect(sent).toBeLessThan(MAX_NOSTR_JSON_BYTES * 16);
  }, 10_000);

  it("reads a long list that is still within the limit", async () => {
    const names = Object.fromEntries(Array.from({ length: 9_000 }, (_, i) => [`user${i}`, MARCUS.pubkey]));
    const body = JSON.stringify({ names: { ...names, bob: LUNA.pubkey } });
    expect(body.length).toBeGreaterThan(MAX_NOSTR_JSON_BYTES / 2);
    expect(body.length).toBeLessThan(MAX_NOSTR_JSON_BYTES);
    expect(await outcomeOf(body)).toBe("match");
  });

  it("has a connection of its own: a kept one leads where another check was allowed to go", async () => {
    const sockets = new Set<unknown>();
    const listen: RequestListener = (req, res) => {
      sockets.add(req.socket);
      res.end("{}");
    };
    await withServer(listen, async (port) => {
      const opts = { accept: "application/json", signal: AbortSignal.timeout(2_000), maxBytes: 100 };
      for (let i = 0; i < 3; i++) {
        await pinnedGet(new URL(`http://${HOST}:${port}/`), LOOPBACK, opts);
        await new Promise((r) => setTimeout(r, 20));
      }
    });
    expect(sockets.size).toBe(3);
  });

  it("does not talk plain http", async () => {
    const refused = withServer(answering({ names: {} }), (port) =>
      pinnedGet(new URL(`https://${HOST}:${port}/`), LOOPBACK, {
        accept: "application/json",
        signal: AbortSignal.timeout(2_000),
        maxBytes: 100,
      }),
    );
    await expect(refused).rejects.toThrow();
  });
});

describe("the time limit", () => {
  const within = async (run: Promise<unknown>) => {
    const started = Date.now();
    const result = await run;
    expect(Date.now() - started).toBeLessThan(1_500);
    return result;
  };

  it("ends a check the server never answers", async () => {
    expect(await within(ask(() => {}, { timeoutMs: 200 }).then((r) => r.outcome))).toBe("unreachable");
  });

  it("ends one whose answer never ends, though something keeps arriving", async () => {
    let drip: NodeJS.Timeout | undefined;
    const slow = ask(
      (_req, res) => {
        res.write("{");
        drip = setInterval(() => res.write(" "), 20);
      },
      { timeoutMs: 300 },
    );
    expect(await within(slow.then((r) => r.outcome))).toBe("unreachable");
    clearInterval(drip);
  });

  it("covers a name server that never answers", async () => {
    const silent = createSocket("udp4");
    await new Promise<void>((r) => silent.bind(0, "127.0.0.1", () => r()));
    const resolver = new Resolver();
    resolver.setServers([`127.0.0.1:${silent.address().port}`]);
    const get = vi.fn();
    const outcome = await within(
      checkNip05(BOB, LUNA.pubkey, { resolve: (host, signal) => resolveHost(host, signal, resolver), get, timeoutMs: 200 }),
    );
    silent.close();
    expect(outcome).toBe("unreachable");
    expect(get).not.toHaveBeenCalled();
  });
});

describe("where the name leads", () => {
  it("connects nowhere when any address is private, or there is none", async () => {
    for (const bad of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "192.168.1.1", "::1", "fd00::1", "::ffff:10.0.0.1"]) {
      const get = vi.fn();
      const resolve = async () => [...PUBLIC, { address: bad, family: bad.includes(":") ? 6 : 4 }];
      expect(await checkNip05(BOB, LUNA.pubkey, { resolve, get }), bad).toBe("unreachable");
      expect(get, bad).not.toHaveBeenCalled();
    }
    const get = vi.fn();
    expect(await checkNip05(BOB, LUNA.pubkey, { resolve: async () => [], get })).toBe("unreachable");
    expect(get).not.toHaveBeenCalled();
  });

  it("does not look up a name that only exists inside a network", async () => {
    const resolve = vi.fn(async () => PUBLIC);
    for (const domain of ["db.internal", "printer.local", "nas.lan"]) {
      expect(await checkNip05({ local: "bob", domain }, LUNA.pubkey, { resolve, get: vi.fn() })).toBe("unreachable");
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  it("asks for IPv6 only when there is no IPv4 address", async () => {
    const dns = (v4: string[] | string) =>
      ({
        cancel: () => {},
        resolve4: async () => {
          if (typeof v4 === "string") throw Object.assign(new Error(v4), { code: v4 });
          return v4;
        },
        resolve6: async () => ["2606:2800:220:1::1"],
      }) as unknown as Resolver;
    const signal = new AbortController().signal;
    expect(await resolveHost(HOST, signal, dns(["93.184.216.34"]))).toEqual(PUBLIC);
    expect(await resolveHost(HOST, signal, dns("ENODATA"))).toEqual([{ address: "2606:2800:220:1::1", family: 6 }]);
    await expect(resolveHost(HOST, signal, dns("ENOTFOUND"))).rejects.toThrow("ENOTFOUND");
  });
});
