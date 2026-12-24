import { describe, it, expect } from "vitest";
import {
  assertSafeFetchUrl,
  isSafeRelayUrl,
  isUnsafeHost,
  isUnsafeIp,
  SsrfBlockedError,
} from "../ssrfGuard";

describe("isUnsafeIp", () => {
  const unsafe = [
    "127.0.0.1",
    "0.0.0.0",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "100.64.0.1", // CGNAT
    "224.0.0.1", // multicast
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "[::1]", // bracketed
    "::ffff:127.0.0.1", // IPv4-mapped loopback
    "::ffff:7f00:1", // the same, as the URL parser writes it
    "::ffff:a00:0", // 10.0.0.0
    "::ffff:0:1", // 0.0.0.1
    "::c0a8:101", // 192.168.1.1, compatible form
    "::5", // 0.0.0.5
    "64:ff9b::a9fe:a9fe", // 169.254.169.254 through NAT64
    "2002:7f00:1::1", // 127.0.0.1 through 6to4
    "2002:a00::", // 10.0.0.0 through 6to4
    "2002::1", // 0.0.0.0 through 6to4
    "192.0.0.8", // IETF protocol assignments
    "192.0.2.1", // documentation
    "198.18.0.1", // benchmarking
    "198.19.255.255",
    "198.51.100.7", // documentation
    "203.0.113.7", // documentation
    "fe80::1",
    "febf::1",
    "fec0::1", // site-local
    "ff02::1", // multicast
    "2001:db8::1", // documentation
    "100::1", // discard
    "64:ff9b:1::1", // NAT64 inside a network
    "4000::1", // not handed out
  ];
  it.each(unsafe)("flags %s as unsafe", (ip) => expect(isUnsafeIp(ip)).toBe(true));

  const safe = [
    "1.2.3.4",
    "8.8.8.8",
    "172.15.0.1", // just outside private range
    "172.32.0.1",
    "192.167.0.1",
    "2606:4700:4700::1111", // public IPv6 (Cloudflare)
    "::ffff:808:808", // 8.8.8.8, mapped
    "64:ff9b::808:808", // 8.8.8.8 through NAT64
    "2002:808:808::1", // 8.8.8.8 through 6to4
    "192.0.1.1", // just outside the ranges above
    "192.0.3.1",
    "198.17.255.255",
    "198.20.0.1",
    "198.51.101.1",
    "203.0.112.1",
    "223.255.255.255",
    "2001:db9::1",
    "2a00:1450:4001:80b::200e",
  ];
  it.each(safe)("allows public %s", (ip) => expect(isUnsafeIp(ip)).toBe(false));
});

describe("isUnsafeHost", () => {
  it.each([
    "localhost",
    "ip6-localhost",
    "ip6-loopback",
    "broadcasthost",
    "localhost.",
    "x.localhost",
    "a.b.localhost",
    "localhost.localdomain",
    "localhost6.localdomain6",
    "foo.local",
    "foo.local.",
    "foo.local..",
    "svc.internal",
    "nas.home.arpa",
    "nas.lan",
    "wiki.intranet",
    "wiki.corp",
    "NAS.LAN",
    "router", // no dot: only the network's own search domain knows it
    ".",
    "",
  ])("flags %j", (h) => expect(isUnsafeHost(h)).toBe(true));
  it.each([
    "example.com",
    "example.com.",
    "walletofsatoshi.com",
    "abcdef.onion",
    "notlocalhost.com",
    "local.example.com",
    "atlan.example",
    "corp.com",
  ])("allows %s", (h) => expect(isUnsafeHost(h)).toBe(false));
});

describe("assertSafeFetchUrl", () => {
  const blocked = [
    // literal internal hosts
    "https://127.0.0.1/x",
    "https://localhost/x",
    "https://[::1]/x",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/x",
    "https://192.168.1.1/x",
    "https://172.20.0.1/x",
    "https://100.64.0.1/x",
    "https://foo.local/x",
    "https://svc.internal/x",
    // alternate IP encodings — WHATWG URL normalises these to dotted form
    "https://2130706433/", // == 127.0.0.1
    "https://0x7f.0.0.1/", // hex
    "https://0177.0.0.1/", // octal
    // IPv4 inside IPv6 — normalised to hex groups
    "https://[::ffff:127.0.0.1]/",
    "https://[::ffff:192.168.1.1]/x",
    "https://[64:ff9b::10.0.0.1]/x",
    "https://localhost./x",
    "https://printer.local./x",
    // disallowed schemes
    "http://example.com/x", // plain http (non-onion)
    "ftp://example.com/x",
    "javascript:alert(1)",
    "ws://example.com/x",
    "", // malformed
  ];
  it.each(blocked)("blocks %s", (u) =>
    expect(() => assertSafeFetchUrl(u)).toThrow(SsrfBlockedError),
  );

  const allowed = [
    "https://example.com/.well-known/lnurlp/alice",
    "https://walletofsatoshi.com/cb?amount=1000",
    "https://1.2.3.4/x",
    "http://abcdefabcdef.onion/.well-known/lnurlp/a", // Tor over http
  ];
  it.each(allowed)("allows %s and returns it unchanged", (u) =>
    expect(assertSafeFetchUrl(u)).toBe(u),
  );
});

describe("isSafeRelayUrl", () => {
  it.each(["wss://relay.damus.io", "wss://relay.damus.io./", "ws://relay.example.com/", "wss://1.2.3.4"])(
    "allows %s",
    (u) => expect(isSafeRelayUrl(u)).toBe(true),
  );
  it.each([
    "ws://127.0.0.1:7787", // the embedded relay address — must be dropped from event data
    "ws://localhost:7787",
    "ws://a.localhost:7787", // browsers take every *.localhost for this computer
    "ws://[::ffff:127.0.0.1]:7787", // URL rewrites it to [::ffff:7f00:1]
    "ws://[::ffff:7f00:1]:7787",
    "ws://[0:0:0:0:0:ffff:127.0.0.1]:7787",
    "ws://2130706433:7787",
    "ws://localhost.:7787", // a dot at the end changes nothing about where a name leads
    "ws://a.localhost.:7787",
    "ws://127.0.0.1.:7787",
    "wss://printer.local.",
    "wss://printer.local./",
    "wss://PRINTER.local%2E/",
    "ws://localhost.localdomain:7787",
    "wss://192.168.1.1",
    "ws://[::1]",
    "https://example.com", // wrong scheme
    "not a url",
  ])("blocks %s", (u) => expect(isSafeRelayUrl(u)).toBe(false));
});
