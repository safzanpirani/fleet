/**
 * paths — how this machine's Tailscale traffic reaches each online peer.
 *
 * Reads `tailscale status --json` (CurAddr, Relay, PeerRelay) and sorts each
 * peer's current path into one kind:
 *
 *   lan        straight over the local network: a private IPv4 endpoint, or an
 *              IPv6 endpoint in one of this machine's own /64 prefixes
 *   hairpin    out to the router's WAN address (a NAT-PMP/UPnP mapping) and back
 *              in, or out to this machine's own public IP; the packets never
 *              take the LAN path even though both ends may sit on it
 *   public     direct over the internet
 *   derp       relayed through a Tailscale DERP server
 *   peer-relay relayed through another tailnet node
 *
 * Idle peers have no CurAddr, so each gets one `tailscale ping -c 1`; the pong's
 * `via` fills the row, and a status read after the pings prefers any path the
 * pings upgraded. `tailscale debug netmap` supplies each peer's advertised
 * endpoints, which decide whether a peer shares this machine's LAN.
 *
 * Like core.ts, nothing here prints; functions return data and throw.
 */
import { networkInterfaces } from "node:os";
import type { NetworkInterfaceInfo } from "node:os";
import type { FleetConfig } from "./config.ts";
import { sshEnv } from "./ssh.ts";

export type PathKind = "lan" | "hairpin" | "public" | "derp" | "peer-relay" | "unknown";

export interface PathRow {
  /** MagicDNS short name, unique in the tailnet. */
  name: string;
  host: string;
  os: string;
  ip: string;
  /** fleet hosts whose ssh destination resolves to this peer. */
  fleet: string[];
  kind: PathKind;
  /** The endpoint (ip:port) for direct kinds, the DERP region or relay for relayed ones. */
  via: string;
  /** Where the path came from: the status read, a ping, or nowhere (ping failed). */
  source: "status" | "ping" | "none";
  latency_ms?: number;
  /** Peer advertises an endpoint on this machine's LAN; null when its endpoints are unknown. */
  same_lan: boolean | null;
  /** Set when a same-LAN peer is not on the LAN path. */
  flag?: string;
  error?: string;
}

export interface PathReport {
  self: { name: string; os: string; ip: string };
  /** The router's WAN address(es) as this machine's port mappings report them. */
  router_wan: string[];
  /** This machine's public IPv4 as STUN sees it. */
  public_ip: string[];
  rows: PathRow[];
  offline: number;
  /** One fix hint when any row is flagged. */
  hint?: string;
}

export interface PathsOptions { ping?: boolean; timeoutS?: number }

export interface TsResult { code: number; stdout: string; stderr: string }

export interface PathsDeps {
  tailscale(args: string[], timeoutMs: number): Promise<TsResult>;
  interfaces(): NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** fleet host name → resolved ssh HostName (lowercase). */
  sshHostnames(cfg: FleetConfig): Promise<Map<string, string>>;
  platform: NodeJS.Platform;
}

// ── addresses ────────────────────────────────────────────────────────────────

/** The address part of an endpoint: `1.2.3.4:41641` → `1.2.3.4`, `[2406::1]:41641` → `2406::1`. */
export function endpointHost(ep: string): string {
  const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(ep);
  if (v6) return v6[1]!;
  const v4 = /^(\d+\.\d+\.\d+\.\d+)(?::\d+)?$/.exec(ep);
  return v4 ? v4[1]! : ep;
}

function v4Int(ip: string): number | null {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return null;
  return ((o[0]! << 24) >>> 0) + (o[1]! << 16) + (o[2]! << 8) + o[3]!;
}

function inV4(ip: string, net: string, bits: number): boolean {
  const a = v4Int(ip), b = v4Int(net);
  if (a === null || b === null) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

/** RFC 1918 or link-local IPv4: an address only a local network can carry. */
export function isPrivateV4(ip: string): boolean {
  return inV4(ip, "10.0.0.0", 8) || inV4(ip, "172.16.0.0", 12) || inV4(ip, "192.168.7.0", 16) || inV4(ip, "169.254.0.0", 16);
}

const isCgnatV4 = (ip: string) => inV4(ip, "100.64.0.0", 10);

/** The eight hextets of an IPv6 address, or null. Zone ids are dropped. */
function v6Hextets(ip: string): number[] | null {
  const addr = ip.split("%")[0]!.toLowerCase();
  if (!addr.includes(":")) return null;
  const [head, tail, extra] = addr.split("::");
  if (extra !== undefined) return null;
  const parse = (s: string | undefined) => (s ? s.split(":") : []).map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  const a = parse(head), b = parse(tail);
  const fill = tail === undefined ? 0 : 8 - a.length - b.length;
  if (fill < 0) return null;
  const all = [...a, ...Array(fill).fill(0), ...b];
  return all.length === 8 && all.every((n) => Number.isFinite(n)) ? all : null;
}

/** The /64 prefix of an IPv6 address as a comparable string, or null. */
export function v6Prefix64(ip: string): string | null {
  const h = v6Hextets(ip);
  return h ? h.slice(0, 4).map((n) => n.toString(16)).join(":") : null;
}

/** Tailscale's own ULA range; never a LAN endpoint. */
const isTailscaleV6 = (ip: string) => (v6Prefix64(ip) ?? "").startsWith("fd7a:115c:a1e0");

function isLocalV6(ip: string): boolean {
  const h = v6Hextets(ip);
  if (!h) return false;
  return (h[0]! & 0xffc0) === 0xfe80 || ((h[0]! & 0xfe00) === 0xfc00 && !isTailscaleV6(ip));
}

// ── context ──────────────────────────────────────────────────────────────────

export interface PathContext {
  /** This machine's IPv4 interface networks, Tailscale's excluded. */
  v4Nets: { addr: string; bits: number }[];
  /** /64 prefixes of this machine's global IPv6 addresses. */
  v6Prefixes: Set<string>;
  /** Router WAN address(es): private or CGNAT IPv4 endpoints of this node that no interface holds. */
  routerWan: Set<string>;
  /** Public IPv4 endpoints of this node. */
  publicIp: Set<string>;
}

export function pathContext(selfAddrs: string[], ifaces: NodeJS.Dict<NetworkInterfaceInfo[]>): PathContext {
  const v4Nets: PathContext["v4Nets"] = [];
  const v6Prefixes = new Set<string>();
  const localV4 = new Set<string>();
  for (const list of Object.values(ifaces)) for (const i of list ?? []) {
    if (i.internal) continue;
    if (i.family === "IPv4") {
      if (isCgnatV4(i.address)) continue;
      localV4.add(i.address);
      v4Nets.push({ addr: i.address, bits: Number(i.cidr?.split("/")[1] ?? 24) });
    } else if (!isLocalV6(i.address) && !isTailscaleV6(i.address)) {
      const p = v6Prefix64(i.address);
      if (p) v6Prefixes.add(p);
    }
  }
  const routerWan = new Set<string>(), publicIp = new Set<string>();
  for (const ep of selfAddrs) {
    const ip = endpointHost(ep);
    if (v4Int(ip) === null || localV4.has(ip)) continue;
    if (isPrivateV4(ip) || isCgnatV4(ip)) routerWan.add(ip);
    else publicIp.add(ip);
  }
  return { v4Nets, v6Prefixes, routerWan, publicIp };
}

/** The kind of a direct path to `endpoint`. */
export function classifyEndpoint(endpoint: string, ctx: PathContext): "lan" | "hairpin" | "public" {
  const ip = endpointHost(endpoint);
  if (ctx.routerWan.has(ip) || ctx.publicIp.has(ip)) return "hairpin";
  if (v4Int(ip) !== null) return isPrivateV4(ip) ? "lan" : "public";
  if (isLocalV6(ip)) return "lan";
  const p = v6Prefix64(ip);
  return p && ctx.v6Prefixes.has(p) ? "lan" : "public";
}

/**
 * Whether a peer shares this machine's LAN, from the endpoints it advertises.
 * A shared IPv6 /64 or router WAN address is unique to one home; a shared
 * public IPv4 is not (CGNAT pools it), so that needs a private endpoint inside
 * one of this machine's subnets as well. null when the endpoints are unknown.
 */
export function sharesLan(endpoints: string[] | null, ctx: PathContext): boolean | null {
  if (!endpoints) return null;
  const ips = endpoints.map(endpointHost);
  if (ips.some((ip) => ctx.routerWan.has(ip))) return true;
  if (ips.some((ip) => { const p = v6Prefix64(ip); return !!p && ctx.v6Prefixes.has(p); })) return true;
  const inSubnet = ips.some((ip) => isPrivateV4(ip) && ctx.v4Nets.some((n) => inV4(ip, n.addr, n.bits)));
  return inSubnet && ips.some((ip) => ctx.publicIp.has(ip));
}

// ── parsing ──────────────────────────────────────────────────────────────────

export interface Pong { via: string; latency_ms: number }

/** The first pong of `tailscale ping` output, or null. */
export function parsePing(out: string): Pong | null {
  const m = /^pong from .* via (\S+) in ([\d.]+)ms/m.exec(out);
  return m ? { via: m[1]!, latency_ms: Number(m[2]) } : null;
}

/** A pong's `via` as a path: `DERP(bom)`, `peer-relay(…)` or an endpoint. */
export function pongPath(via: string, ctx: PathContext): { kind: PathKind; via: string } {
  const derp = /^DERP\((.*)\)$/i.exec(via);
  if (derp) return { kind: "derp", via: derp[1]! };
  const relay = /^peer-?relay\((.*)\)$/i.exec(via);
  if (relay) return { kind: "peer-relay", via: relay[1]! };
  return { kind: classifyEndpoint(via, ctx), via };
}

interface StatusPeer {
  HostName?: string; DNSName?: string; OS?: string; TailscaleIPs?: string[]; Online?: boolean;
  CurAddr?: string; Relay?: string; PeerRelay?: string; Addrs?: string[] | null;
}
interface Status { Self?: StatusPeer; Peer?: Record<string, StatusPeer> }

const shortName = (p: StatusPeer) => (p.DNSName ?? "").split(".")[0] || (p.HostName ?? "?");

/** The current path of a peer from its status entry, or null when it has none (idle). */
export function statusPath(p: StatusPeer, ctx: PathContext): { kind: PathKind; via: string } | null {
  if (p.CurAddr) return { kind: classifyEndpoint(p.CurAddr, ctx), via: p.CurAddr };
  if (p.PeerRelay) return { kind: "peer-relay", via: p.PeerRelay };
  return null;
}

/** MagicDNS name (trailing dot dropped) → advertised endpoints, from `tailscale debug netmap`. */
export function parseNetmapEndpoints(json: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  try {
    const nm = JSON.parse(json) as { Peers?: { Name?: string; Endpoints?: string[] | null }[] };
    for (const p of nm.Peers ?? []) if (p.Name) out.set(p.Name.replace(/\.$/, ""), p.Endpoints ?? []);
  } catch { /* an unparseable netmap leaves same-LAN unknown */ }
  return out;
}

export function flagHint(platform: NodeJS.Platform): string {
  if (platform === "darwin")
    return "macOS Local Network permission: System Settings → Privacy & Security → Local Network → turn Tailscale on, then quit and reopen Tailscale. If it is already on, check the peer's own firewall for UDP 41641.";
  if (platform === "win32")
    return "Windows Firewall may block Tailscale's UDP on the Private profile; check the peer's firewall for UDP 41641 too.";
  return "check this machine's and the peer's firewall for Tailscale's UDP (41641) between LAN addresses.";
}

// ── action ───────────────────────────────────────────────────────────────────

async function readStatus(deps: PathsDeps, timeoutMs: number): Promise<Status> {
  const r = await deps.tailscale(["status", "--json"], timeoutMs);
  if (r.code !== 0) throw new Error(`tailscale status failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  try { return JSON.parse(r.stdout) as Status; }
  catch { throw new Error("tailscale status --json returned unparseable output"); }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]!); }
  }));
  return out;
}

export async function tailscalePaths(cfg: FleetConfig, opts: PathsOptions = {}, deps: PathsDeps = defaultPathsDeps): Promise<PathReport> {
  const timeoutMs = Math.max(1, opts.timeoutS ?? 3) * 1000;
  const [status, netmap, sshNames] = await Promise.all([
    readStatus(deps, 15_000),
    deps.tailscale(["debug", "netmap"], 15_000).then((r) => (r.code === 0 ? parseNetmapEndpoints(r.stdout) : null), () => null),
    deps.sshHostnames(cfg).catch(() => new Map<string, string>()),
  ]);
  const self = status.Self ?? {};
  const ctx = pathContext(self.Addrs ?? [], deps.interfaces());
  const peers = Object.values(status.Peer ?? {});
  const online = peers.filter((p) => p.Online);

  // A fleet host whose ssh HostName is an endpoint only one peer advertises is that peer:
  // gpu-box's LAN address, cloud-arm's public IP. Shared ones (docker bridges, a public IP
  // behind which several nodes run) name nobody, and a private one counts only on this LAN.
  const endpointsOf = (p: StatusPeer) => (netmap?.get((p.DNSName ?? "").replace(/\.$/, "")) ?? []).map(endpointHost);
  const owners = new Map<string, number>();
  for (const p of peers) for (const ip of new Set(endpointsOf(p))) owners.set(ip, (owners.get(ip) ?? 0) + 1);

  const rows: PathRow[] = online.map((p) => {
    const name = shortName(p);
    const dns = (p.DNSName ?? "").replace(/\.$/, "");
    const same_lan = netmap ? sharesLan(netmap.get(dns) ?? null, ctx) : null;
    const unique = endpointsOf(p).filter((ip) => owners.get(ip) === 1 && (same_lan || !(isPrivateV4(ip) || isLocalV6(ip))));
    const keys = new Set([name, dns, ...(p.TailscaleIPs ?? []), ...unique].map((s) => s.toLowerCase()));
    const fleet = [...sshNames].filter(([fname, hn]) => keys.has(hn) || fname === name).map(([fname]) => fname).sort();
    const cur = statusPath(p, ctx);
    return {
      name, host: p.HostName ?? name, os: p.OS ?? "", ip: p.TailscaleIPs?.[0] ?? "", fleet,
      kind: cur?.kind ?? "unknown", via: cur?.via ?? "", source: cur ? "status" : "none", same_lan,
    } satisfies PathRow;
  });

  if (opts.ping === false) {
    for (const r of rows) if (r.source === "none") r.error = "idle, not pinged";
  } else {
    const idle = rows.filter((r) => r.source === "none" && r.ip);
    await mapLimit(idle, 8, async (r) => {
      const res = await deps.tailscale(["ping", "-c", "1", "--timeout", `${timeoutMs / 1000}s`, r.ip], timeoutMs + 5000)
        .catch((e: Error) => ({ code: 1, stdout: "", stderr: e.message }));
      const pong = parsePing(res.stdout);
      if (!pong) { r.error = (res.stderr || res.stdout).trim().split("\n").pop() || "no pong"; return; }
      Object.assign(r, pongPath(pong.via, ctx), { source: "ping", latency_ms: pong.latency_ms });
    });
    // A disco ping starts path discovery; a direct path found since beats the first pong's DERP hop.
    if (idle.length) {
      const after = await readStatus(deps, 15_000).catch(() => null);
      const byName = new Map(Object.values(after?.Peer ?? {}).map((p) => [shortName(p), p]));
      for (const r of idle) {
        const p = byName.get(r.name);
        const cur = p && statusPath(p, ctx);
        if (!cur) continue;
        delete r.error;
        // The pong's rtt belongs to the pong's path; a different path now has none measured.
        if (r.kind !== cur.kind || r.via !== cur.via) { Object.assign(r, cur, { source: "status" }); delete r.latency_ms; }
      }
    }
  }

  for (const r of rows) {
    // A hairpin through this home's router means the peer is behind it too.
    if (r.same_lan === null && r.kind === "hairpin" && ctx.routerWan.has(endpointHost(r.via))) r.same_lan = true;
    if (r.same_lan === null && r.kind === "lan") r.same_lan = true;
    if (r.same_lan && r.kind !== "lan" && r.kind !== "unknown")
      r.flag = r.kind === "hairpin" ? "same LAN, hairpins through the router" : `same LAN, relayed (${r.kind})`;
  }
  const order: PathKind[] = ["lan", "hairpin", "public", "peer-relay", "derp", "unknown"];
  rows.sort((a, b) => Number(!!b.flag) - Number(!!a.flag) || order.indexOf(a.kind) - order.indexOf(b.kind) || a.name.localeCompare(b.name));

  return {
    self: { name: shortName(self), os: self.OS ?? "", ip: self.TailscaleIPs?.[0] ?? "" },
    router_wan: [...ctx.routerWan], public_ip: [...ctx.publicIp],
    rows, offline: peers.length - online.length,
    ...(rows.some((r) => r.flag) ? { hint: flagHint(deps.platform) } : {}),
  };
}

// ── default dependencies ─────────────────────────────────────────────────────

const MAC_APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

async function tailscaleBin(platform: NodeJS.Platform): Promise<string> {
  if (Bun.which("tailscale")) return "tailscale";
  if (platform === "darwin" && (await Bun.file(MAC_APP_CLI).exists())) return MAC_APP_CLI;
  throw new Error("tailscale CLI not found on PATH");
}

async function runTailscale(args: string[], timeoutMs: number): Promise<TsResult> {
  const proc = Bun.spawn([await tailscaleBin(process.platform), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    // A Homebrew CLI next to the app's daemon warns about the version gap on every call.
    return { code, stdout, stderr: stderr.split("\n").filter((l) => !/^Warning: client version/.test(l)).join("\n") };
  } finally { clearTimeout(timer); }
}

async function sshHostnames(cfg: FleetConfig): Promise<Map<string, string>> {
  const entries = await Promise.all(Object.entries(cfg.hosts).map(async ([name, h]) => {
    if (!h.ssh || h.transport === "daytona") return null;
    const proc = Bun.spawn(["ssh", "-G", h.ssh], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: sshEnv() });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    const hn = code === 0 ? /^hostname (.*)$/m.exec(out)?.[1]?.trim().toLowerCase() : undefined;
    return hn ? ([name, hn] as const) : null;
  }));
  return new Map(entries.filter((e): e is readonly [string, string] => e !== null));
}

export const defaultPathsDeps: PathsDeps = {
  tailscale: runTailscale,
  interfaces: networkInterfaces,
  sshHostnames,
  platform: process.platform,
};
