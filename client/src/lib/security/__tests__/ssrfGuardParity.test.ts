/**
 * The client's guard and the backend's say no to the same hosts. They are two pieces of
 * code, because the backend's needs `node:net`; this runs both over one list.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { isUnsafeHost } from "../ssrfGuard";

let isPrivateHost: (host: string) => boolean;
beforeAll(async () => {
  // Not an `import`: TypeScript would check the backend's file with the client's settings.
  ({ isPrivateHost } = await vi.importActual<{ isPrivateHost: typeof isPrivateHost }>(
    "../../../../../services/backend/src/lib/relayUrlGuard",
  ));
});

/** As both sides get it: from a URL. */
const hostOf = (host: string) => new URL(`wss://${host}`).hostname;

/** The first and the last address of every range the backend refuses. */
const REFUSED = [
  ...["0.0.0.0", "0.255.255.255", "10.0.0.0", "10.255.255.255", "127.0.0.0", "127.255.255.255"],
  ...["100.64.0.0", "100.127.255.255", "169.254.0.0", "169.254.255.255", "172.16.0.0", "172.31.255.255"],
  ...["192.168.0.0", "192.168.255.255", "192.0.0.0", "192.0.0.255", "192.0.2.0", "192.0.2.255"],
  ...["198.18.0.0", "198.19.255.255", "198.51.100.0", "198.51.100.255", "203.0.113.0", "203.0.113.255"],
  ...["224.0.0.0", "240.0.0.1", "255.255.255.255"],
  ...["[::]", "[::1]", "[::ffff:127.0.0.1]", "[::ffff:10.1.2.3]", "[::127.0.0.1]", "[::ffff:0:1]"],
  ...["[64:ff9b::10.0.0.1]", "[64:ff9b::169.254.169.254]", "[2002:7f00:1::]", "[2002:a01:203::5]", "[2002::1]"],
  ...["[fc00::1]", "[fdff:ffff::1]", "[fe80::1]", "[febf::1]", "[fec0::1]", "[feff::1]", "[ff00::1]", "[ff02::1]"],
  ...["[2001:db8::1]", "[2001:db8:ffff::1]", "[100::1]", "[100::ffff:ffff:ffff:ffff]"],
  ...["localhost", "ip6-localhost", "ip6-loopback", "broadcasthost", "localhost.", "relay"],
  ...["a.localhost", "a.local", "a.internal", "a.home.arpa", "a.lan", "a.intranet", "a.corp", "a.lan."],
  ...["2130706433", "0x7f.1", "0177.0.0.1"],
];

/** The neighbours of those ranges, and what people really use. */
const ALLOWED = [
  ...["1.1.1.1", "9.255.255.255", "11.0.0.0", "126.255.255.255", "128.0.0.0", "100.63.255.255", "100.128.0.0"],
  ...["169.253.255.255", "169.255.0.0", "172.15.255.255", "172.32.0.0", "192.167.255.255", "192.169.0.0"],
  ...["192.0.1.0", "192.0.3.0", "198.17.255.255", "198.20.0.0", "198.51.99.255", "198.51.101.0"],
  ...["203.0.112.255", "203.0.114.0", "223.255.255.255"],
  ...["[2606:4700:4700::1111]", "[2001:db7::1]", "[2001:db9::1]", "[2a00:1450:4001:80b::200e]"],
  ...["[::ffff:8.8.8.8]", "[64:ff9b::8.8.8.8]", "[2002:808:808::1]"],
  ...["relay.damus.io", "nos.lol", "nos.lol.", "a.onion", "local.example", "lan.example", "mylocal.example"],
];

describe("the client's guard and the backend's", () => {
  it.each(REFUSED)("both refuse %s", (host) => {
    expect(isPrivateHost(hostOf(host))).toBe(true);
    expect(isUnsafeHost(hostOf(host))).toBe(true);
  });

  it.each(ALLOWED)("both allow %s", (host) => {
    expect(isPrivateHost(hostOf(host))).toBe(false);
    expect(isUnsafeHost(hostOf(host))).toBe(false);
  });
});
