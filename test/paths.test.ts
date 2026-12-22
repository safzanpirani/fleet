import { describe, expect, test } from "bun:test";
import type { NetworkInterfaceInfo } from "node:os";
import type { FleetConfig } from "../src/config.ts";
import {
  classifyEndpoint, endpointHost, parseNetmapEndpoints, parsePing, pathContext, pongPath, sharesLan, tailscalePaths, v6Prefix64,
  type PathsDeps, type TsResult,
} from "../src/paths.ts";

// Home: LAN 192.168.7.0/24 and 2001:db8:1:2::/64; the router's CGNAT WAN 10.99.0.24; public 203.0.113.7.
const SELF_ADDRS = [
  "10.99.0.24:41645", "203.0.113.7:49471", "203.0.113.7:41641", "192.168.7.189:41641",
  "[2001:db8:1:2:aa:bbbb:cccc:dddd]:41641",
];
const iface = (address: string, cidr: string, family: "IPv4" | "IPv6"): NetworkInterfaceInfo =>
  ({ address, cidr, family, internal: false, netmask: "", mac: "", ...(family === "IPv6" ? { scopeid: 0 } : {}) }) as NetworkInterfaceInfo;
const IFACES: NodeJS.Dict<NetworkInterfaceInfo[]> = {
  lo0: [{ address: "127.0.0.1", cidr: "127.0.0.1/8", family: "IPv4", internal: true, netmask: "", mac: "" }],
  en0: [iface("192.168.7.189", "192.168.7.189/24", "IPv4"), iface("2001:db8:1:2:aa:bbbb:cccc:dddd", "2001:db8:1:2:aa:bbbb:cccc:dddd/64", "IPv6"),
    iface("fe80::1", "fe80::1/64", "IPv6")],
  utun4: [iface("100.64.0.1", "100.64.0.1/32", "IPv4"), iface("fd7a:115c:a1e0::1", "fd7a:115c:a1e0::1/128", "IPv6")],
};
const ctx = pathContext(SELF_ADDRS, IFACES);

describe("addresses", () => {
  test("endpointHost strips ports and brackets", () => {
    expect(endpointHost("10.99.0.24:41641")).toBe("10.99.0.24");
    expect(endpointHost("[2001:db8::1]:41641")).toBe("2001:db8::1");
    expect(endpointHost("192.168.7.5")).toBe("192.168.7.5");
  });
  test("v6Prefix64 expands compressed forms", () => {
    expect(v6Prefix64("2001:db8:1:2::9")).toBe("2001:db8:1:2");
    expect(v6Prefix64("2001:db8::")).toBe("2001:db8:0:0");
    expect(v6Prefix64("1.2.3.4")).toBeNull();
  });
});

describe("context", () => {
  test("router WAN and public IP come from the node's own endpoints, interfaces excluded", () => {
    expect([...ctx.routerWan]).toEqual(["10.99.0.24"]);
    expect([...ctx.publicIp]).toEqual(["203.0.113.7"]);
    expect(ctx.v4Nets).toEqual([{ addr: "192.168.7.189", bits: 24 }]);
    expect([...ctx.v6Prefixes]).toEqual(["2001:db8:1:2"]);
  });
});

describe("classify", () => {
  test.each([
    ["192.168.7.12:41641", "lan"],
    ["10.0.0.4:41641", "lan"],
    ["[2001:db8:1:2:9fdd::1]:42720", "lan"],
    ["[fe80::2]:41641", "lan"],
    ["10.99.0.24:41641", "hairpin"],
    ["203.0.113.7:50585", "hairpin"],
    ["198.51.100.17:41641", "public"],
    ["[2001:db8:9:9::1]:41641", "public"],
  ])("%s → %s", (ep, kind) => expect(classifyEndpoint(ep, ctx)).toBe(kind as never));

  test("pong vias", () => {
    expect(pongPath("DERP(bom)", ctx)).toEqual({ kind: "derp", via: "bom" });
    expect(pongPath("peer-relay(198.51.100.1:40000:vni:7)", ctx)).toEqual({ kind: "peer-relay", via: "198.51.100.1:40000:vni:7" });
    expect(pongPath("10.99.0.24:5130", ctx)).toEqual({ kind: "hairpin", via: "10.99.0.24:5130" });
  });

  test("parsePing reads the first pong and ignores the version warning", () => {
    const out = "pong from workstation (100.64.0.26) via 10.99.0.24:5130 in 5ms\n";
    expect(parsePing(out)).toEqual({ via: "10.99.0.24:5130", latency_ms: 5 });
    expect(parsePing("pong from x (100.1.1.1) via DERP(bom) in 41.5ms")).toEqual({ via: "DERP(bom)", latency_ms: 41.5 });
    expect(parsePing("ping \"x\" timed out")).toBeNull();
  });
});

describe("same LAN", () => {
  test("a shared router WAN or IPv6 /64 is enough", () => {
    expect(sharesLan(["10.99.0.24:41641"], ctx)).toBe(true);
    expect(sharesLan(["[2001:db8:1:2:aa::1]:41641"], ctx)).toBe(true);
  });
  test("a shared CGNAT public IP needs a subnet endpoint too", () => {
    expect(sharesLan(["203.0.113.7:41641"], ctx)).toBe(false);
    expect(sharesLan(["203.0.113.7:41641", "192.168.7.50:41641"], ctx)).toBe(true);
    expect(sharesLan(["198.51.100.4:41641", "192.168.7.50:41641"], ctx)).toBe(false);
  });
  test("unknown endpoints stay unknown", () => expect(sharesLan(null, ctx)).toBeNull());
  test("netmap parsing keys peers by MagicDNS name", () => {
    const nm = JSON.stringify({ Peers: [{ Name: "gpu-box.tail0.ts.net.", Endpoints: ["192.168.7.20:41641"] }, { Name: "x.tail0.ts.net.", Endpoints: null }] });
    expect(parseNetmapEndpoints(nm)).toEqual(new Map([["gpu-box.tail0.ts.net", ["192.168.7.20:41641"]], ["x.tail0.ts.net", []]]));
    expect(parseNetmapEndpoints("not json").size).toBe(0);
  });
});

describe("tailscalePaths", () => {
  const TS_IP: Record<string, string> = { "gpu-box": "100.64.0.2", web: "100.64.0.3", laptop: "100.64.0.4", "idle-far": "100.64.0.5", gone: "100.64.0.9" };
  const peer = (name: string, extra: Record<string, unknown>) => ({
    HostName: name, DNSName: `${name}.tail0.ts.net.`, OS: "linux", TailscaleIPs: [TS_IP[name]!], Online: true, Relay: "bom", ...extra,
  });
  const status = (overrides: Record<string, Record<string, unknown>> = {}) => JSON.stringify({
    Self: { HostName: "mac", DNSName: "mac.tail0.ts.net.", OS: "macOS", TailscaleIPs: ["100.64.0.1"], Addrs: SELF_ADDRS },
    Peer: {
      a: peer("gpu-box", { CurAddr: "10.99.0.24:41641", ...overrides["gpu-box"] }),
      b: peer("web", { CurAddr: "198.51.100.17:41641" }),
      c: peer("laptop", { CurAddr: "", ...overrides["laptop"] }),
      d: peer("idle-far", { CurAddr: "" }),
      e: peer("gone", { Online: false }),
    },
  });
  const netmap = JSON.stringify({ Peers: [
    { Name: "gpu-box.tail0.ts.net.", Endpoints: ["10.99.0.24:41641", "192.168.7.20:41641", "172.17.0.1:41641"] },
    { Name: "laptop.tail0.ts.net.", Endpoints: ["192.168.7.30:41641", "203.0.113.7:41641", "172.17.0.1:41641"] },
    { Name: "idle-far.tail0.ts.net.", Endpoints: ["198.51.100.40:41641"] },
    { Name: "web.tail0.ts.net.", Endpoints: ["198.51.100.17:41641"] },
  ] });

  function deps(statuses: string[], pings: Record<string, string>, calls: string[][] = []): PathsDeps {
    let n = 0;
    return {
      async tailscale(args: string[]): Promise<TsResult> {
        calls.push(args);
        if (args[0] === "status") return { code: 0, stdout: statuses[Math.min(n++, statuses.length - 1)]!, stderr: "" };
        if (args[0] === "debug") return { code: 0, stdout: netmap, stderr: "" };
        const out = pings[args.at(-1)!];
        return out ? { code: 0, stdout: out, stderr: "" } : { code: 1, stdout: "", stderr: "ping timed out" };
      },
      interfaces: () => IFACES,
      sshHostnames: async () => new Map([
        ["gpu-box-ts", "gpu-box.tail0.ts.net"], ["web", "100.64.0.3"], ["gpu-lan", "192.168.7.20"], ["vps", "198.51.100.40"],
        ["docker", "172.17.0.1"],
      ]),
      platform: "darwin",
    };
  }
  const cfg: FleetConfig = { hosts: {} };

  test("rows, pings for idle peers, flags and the macOS hint", async () => {
    const calls: string[][] = [];
    const r = await tailscalePaths(cfg, { timeoutS: 2 }, deps([status()], {
      "100.64.0.4": "pong from laptop (100.64.0.4) via DERP(bom) in 40ms",
      "100.64.0.5": "pong from idle-far (100.64.0.5) via 198.51.100.40:41641 in 30ms",
    }, calls));
    expect(r.offline).toBe(1);
    expect(r.router_wan).toEqual(["10.99.0.24"]);
    const by = Object.fromEntries(r.rows.map((x) => [x.name, x]));
    expect(by["gpu-box"]).toMatchObject({ kind: "hairpin", source: "status", same_lan: true, fleet: ["gpu-box-ts", "gpu-lan"], flag: "same LAN, hairpins through the router" });
    expect(by["laptop"]).toMatchObject({ kind: "derp", via: "bom", source: "ping", latency_ms: 40, same_lan: true, flag: "same LAN, relayed (derp)" });
    expect(by["idle-far"]).toMatchObject({ kind: "public", source: "ping", same_lan: false, fleet: ["vps"] });
    expect(by["laptop"]!.fleet).toEqual([]);
    expect(by["idle-far"]!.flag).toBeUndefined();
    expect(by["web"]).toMatchObject({ kind: "public", fleet: ["web"] });
    expect(r.rows.slice(0, 2).every((x) => x.flag)).toBe(true);
    expect(r.hint).toContain("Local Network");
    expect(calls.filter((c) => c[0] === "ping")).toEqual([
      ["ping", "-c", "1", "--timeout", "2s", "100.64.0.4"], ["ping", "-c", "1", "--timeout", "2s", "100.64.0.5"],
    ]);
  });

  test("a path found after the ping wins and drops the pong's rtt", async () => {
    const r = await tailscalePaths(cfg, {}, deps([status(), status({ laptop: { CurAddr: "192.168.7.30:41641" } })], {
      "100.64.0.4": "pong from laptop (100.64.0.4) via DERP(bom) in 40ms",
    }));
    const laptop = r.rows.find((x) => x.name === "laptop")!;
    expect(laptop).toMatchObject({ kind: "lan", via: "192.168.7.30:41641", source: "status", same_lan: true });
    expect(laptop.latency_ms).toBeUndefined();
    expect(laptop.flag).toBeUndefined();
  });

  test("--no-ping leaves idle peers unknown and sends no ping", async () => {
    const calls: string[][] = [];
    const r = await tailscalePaths(cfg, { ping: false }, deps([status({ "gpu-box": { CurAddr: "192.168.7.20:41641" } })], {}, calls));
    expect(calls.some((c) => c[0] === "ping")).toBe(false);
    expect(r.rows.find((x) => x.name === "laptop")).toMatchObject({ kind: "unknown", source: "none", error: "idle, not pinged" });
    expect(r.rows.some((x) => x.flag)).toBe(false);
    expect(r.hint).toBeUndefined();
  });

  test("a failed status read throws", async () => {
    const d = deps([status()], {});
    d.tailscale = async () => ({ code: 1, stdout: "", stderr: "failed to connect to local tailscaled" });
    await expect(tailscalePaths(cfg, {}, d)).rejects.toThrow("failed to connect to local tailscaled");
  });
});
