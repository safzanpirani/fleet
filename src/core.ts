/**
 * core — the structured action layer shared by the CLI (`cli.ts`) and the MCP
 * server (`mcp.ts`). Everything here RETURNS data and THROWS on failure (never
 * `process.exit` / `console.log`), so it is safe to call from a long-lived
 * stdio MCP process. Presentation (ANSI tables, plain text) lives in the
 * frontends; the quoting-proof shell construction lives once, here + `ssh.ts`.
 */
import { assertFeature, featureRefusal, HOST_FEATURES, captureSetting, hostKeyOpts, resolveHosts, REPO_ROOT, lookupProxy, normalizeProxy, resolveProxy, webcamDevice, activePolicy, policyHostKeys, POLICY_PATH } from "./config.ts";
import type { FeatureSource, FleetConfig, FleetPolicy, Host, HostFeature, Service, ServiceType, Machine } from "./config.ts";
import { buildArgs, buildArgvCommand, connOpts, exec, probe, probeDetail, resolveWinBin, scp, scpPull, sshDiagnose, sshEnv, bashEsc, bashPathAssignment, psEsc, psHiddenLaunch } from "./ssh.ts";
import { checkProxy, proxyCommandFor } from "./proxy.ts";
import { didYouMean } from "./suggest.ts";
import type { ProxyCheck } from "./proxy.ts";
import type { ExecResult, Shell, TransferOptions } from "./ssh.ts";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createConnection } from "node:net";
import { createSocket } from "node:dgram";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fstatSync, readFileSync, statSync, type Stats } from "node:fs";
import { installLockScript } from "./install-lock.ts";
import { assertPrivateSecret } from "./perms.ts";
import { execParallelism, knob, sshMux, winSessionIdleMs, type Knob, type SettingSource } from "./settings.ts";
import { bunInstallStep, DEFAULT_TOOL_SYNC_PARALLELISM, mapPool, TOOL_STATUS_HOST_PARALLELISM } from "./tools.ts";
import { DIFF_MAX_BYTES, decodeDiffText, unifiedDiff } from "./diff.ts";
import {
  detectWebcamVo, parseCameras, renderSize, validateWebcamDevice, validateWebcamStreamOptions, webcamPowerShellSubmission, webcamScript, webcamStreamScript,
  type Camera, type WebcamStreamProc, type WebcamViewport, type WebcamVo,
} from "./webcam.ts";
import { stopBroker as stopWinSessionBroker } from "./winsession.ts";
import {
  LINUX_MONITORS_SH, MAC_MONITORS_SH, mainMonitor, parseMonitors, parseRegion, pickMonitor, regionRect,
  type Monitor, type MonitorSource, type Rect,
} from "./monitors.ts";
import {
  bootNextCommand, checkEntries, espListCommand, firmwareListCommand, parseEspList, parseFirmwareTable,
  pickFirmwareEntry, type EfiPartition, type EntryCheck, type FirmwareEntry, type FirmwareTable,
} from "./firmware.ts";
import {
  cuPickRegion, encodeRegionConfig, parseRegionEvents, perceptionScript, regionErrorHint, regionPs,
  validateRegionLocator, validateRegionOptions, PV_SENTINEL, REGION_PY,
  type CuRegion, type CuRegionError, type CuRegionLocator, type CuRegionParse, type CuRegionParseOptions,
} from "./perception.ts";
import { CU_PY_READ_RPC, CU_REPLY_BRANCHES, cuExecutionUnknown } from "./cu-wire.ts";

// ── tiny arg helpers (shared by cli flag parsing + recipe step parsing) ──────
export function pullFlag(rest: string[], flag: string): boolean {
  const i = rest.indexOf(flag);
  if (i < 0) return false;
  rest.splice(i, 1);
  return true;
}
export function pullVal(rest: string[], flag: string): string | undefined {
  const i = rest.indexOf(flag);
  if (i < 0) return undefined;
  const v = rest[i + 1];
  if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`${flag} requires a value`);
  rest.splice(i, 2);
  return v;
}
/** Parse fleet's own flags from the LEADING run of tokens, stopping at the first
 *  non-flag token (the selector). Everything from the selector onward is returned
 *  verbatim as `rest` — so flags that appear *inside* a remote command are never
 *  consumed. Boolean flags set `true`; value flags consume the next token.
 *  Usage: `fleet exec [--flags] <selector> <command…>`. */
export function parseLeadingFlags(
  argv: string[], boolFlags: readonly string[], valFlags: readonly string[],
): { flags: Record<string, string | true>; rest: string[] } {
  return parseFlags(argv, boolFlags, valFlags, true);
}

/** Parse owned options. Use leadingOnly when the remaining tokens are a remote command. */
export function parseFlags(
  argv: string[], boolFlags: readonly string[], valFlags: readonly string[], leadingOnly = false,
  allowEmptyValues: readonly string[] = [], verbatimValues: readonly string[] = [],
): { flags: Record<string, string | true>; rest: string[] } {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") { rest.push(...argv.slice(i + 1)); break; }
    const equals = token.startsWith("--") ? token.indexOf("=") : -1;
    const t = equals > 0 ? token.slice(0, equals) : token;
    if (Object.hasOwn(flags, t)) throw new Error(`duplicate option: ${t}`);
    if (boolFlags.includes(t)) {
      if (equals > 0) throw new Error(`${t} does not take a value`);
      flags[t] = true; continue;
    }
    if (valFlags.includes(t)) {
      const value = equals > 0 ? token.slice(equals + 1) : argv[++i];
      if (value === undefined || (value === "" && !allowEmptyValues.includes(t)) ||
          (equals < 0 && !verbatimValues.includes(t) &&
            (value.startsWith("--") || boolFlags.includes(value) || valFlags.includes(value))))
        throw new Error(`${t} requires a value`);
      flags[t] = value;
      continue;
    }
    if (t.startsWith("-")) throw new Error(`unknown option: ${t} (try fleet help)${didYouMean(t, [...boolFlags, ...valFlags])}`);
    if (leadingOnly) { rest.push(...argv.slice(i)); break; }
    rest.push(token);
  }
  return { flags, rest };
}
/** Split a string into tokens, honouring "double quotes" (quotes are dropped). */
export function splitArgs(s: string): string[] {
  const out: string[] = []; let cur = ""; let q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && (s[i + 1] === '"' || (q && s[i + 1] === "\\"))) {
      cur += s[++i]!;
      continue;
    }
    if (ch === '"') { q = !q; continue; }
    if (ch === " " && !q) { if (cur) { out.push(cur); cur = ""; } continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

// ── service command builders (the only place that knows systemd/nssm/schtask) ─
// Service names come from config (trusted), but they're still quoted/escaped so
// a name with a quote or $ breaks loudly in review, not silently on the host.
export function restartCmd(svc: Service): { cmd: string; shell: Shell } {
  switch (svc.type) {
    case "systemd": return { cmd: `sudo systemctl restart '${bashEsc(svc.name)}'`, shell: "bash" };
    case "systemd-user": return { cmd: `systemctl --user restart '${bashEsc(svc.name)}'`, shell: "bash" };
    case "nssm": case "winservice":
      return { cmd: `Restart-Service -Name '${psEsc(svc.name)}'`, shell: "powershell" };
    case "schtask": return {
      cmd: `schtasks /End /TN '${psEsc(svc.name)}'; Start-Sleep 1; schtasks /Run /TN '${psEsc(svc.name)}'`,
      shell: "powershell" };
  }
}
/** Clamp a line count before interpolating it into a remote command. */
const lineCount = (n: number, fallback = 30) =>
  Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
export function logsCmd(svc: Service, n: number): { cmd: string; shell: Shell } {
  switch (svc.type) {
    case "systemd": return { cmd: `journalctl -u '${bashEsc(svc.name)}' -n ${lineCount(n)} --no-pager`, shell: "bash" };
    case "systemd-user": return { cmd: `journalctl --user -u '${bashEsc(svc.name)}' -n ${lineCount(n)} --no-pager`, shell: "bash" };
    case "schtask": return { cmd: `schtasks /Query /TN '${psEsc(svc.name)}' /V /FO LIST`, shell: "powershell" };
    default: return { cmd: `Get-Service -Name '${psEsc(svc.name)}' | Format-List Name,Status,StartType`, shell: "powershell" };
  }
}
/** The streaming form of logsCmd for `fleet logs -f`: the last `n` lines, then
 *  new ones until the caller hangs up. Only journald backs a followable source;
 *  the Windows types print a status listing, not a log, so they refuse. */
export function logsFollowCmd(svc: Service, n: number): string {
  switch (svc.type) {
    case "systemd": return `journalctl -u '${bashEsc(svc.name)}' -n ${lineCount(n)} -f --no-pager`;
    case "systemd-user": return `journalctl --user -u '${bashEsc(svc.name)}' -n ${lineCount(n)} -f --no-pager`;
    default: throw new Error(`logs -f: ${svc.type} services have no followable log source; run fleet logs without -f`);
  }
}
/** A command that prints a single status token to stdout, for at-a-glance health. */
export function statusCmd(svc: Service): { cmd: string; shell: Shell } {
  switch (svc.type) {
    case "systemd": return { cmd: `systemctl is-active '${bashEsc(svc.name)}' 2>/dev/null || true`, shell: "bash" };
    case "systemd-user": return { cmd: `systemctl --user is-active '${bashEsc(svc.name)}' 2>/dev/null || true`, shell: "bash" };
    case "schtask": return {
      cmd: `$x=schtasks /query /tn '${psEsc(svc.name)}' /fo list 2>$null | Select-String '^Status:'; if($x){($x -split ':',2)[1].Trim()}else{'missing'}`,
      shell: "powershell" };
    default: return {
      cmd: `$s=Get-Service -Name '${psEsc(svc.name)}' -EA SilentlyContinue; if($s){[string]$s.Status}else{'missing'}`,
      shell: "powershell" };
  }
}
/** Interpret a statusCmd's output into up/down + a human detail token. */
function interpretStatus(type: ServiceType, out: string): { up: boolean; detail: string } {
  const detail = out.trim().split("\n").pop()?.trim() || "unknown";
  if (type === "systemd" || type === "systemd-user") return { up: detail === "active", detail };
  if (type === "schtask") return { up: /^(running|ready)$/i.test(detail), detail };
  return { up: /running/i.test(detail), detail };   // winservice / nssm
}
export interface SvcStatus { host: string; service: string; type: ServiceType; up: boolean; detail: string; }
/** Status of one named service across every host that defines it (default: all). */
export async function svcStatus(cfg: FleetConfig, sel: string, target: ServiceTarget): Promise<SvcStatus[]> {
  return Promise.all(serviceHosts(cfg, sel, target).map(async ({ host, svc, error }) => {
    if (error) return { host: host.name, service: serviceName(target), type: svc.type, up: false, detail: error };
    const { cmd, shell } = statusCmd(svc);
    const r = await exec(host, cmd, shell);
    const status = r.ok ? interpretStatus(svc.type, r.stdout) : { up: false, detail: r.stderr || `exit ${r.code}` };
    return { host: host.name, service: serviceName(target), type: svc.type, ...status };
  }));
}

// ── ls ───────────────────────────────────────────────────────────────────────
export interface HostReport {
  name: string; os: string; ssh: string; gpu: boolean; up: boolean; services: string[];
  httpUp?: boolean;   // when ssh is down but a configured health URL answers: alive, just unreachable
  proxy: string | null;   // resolved proxy name (redacted for inline URLs), or null
  proxyDown?: boolean;    // the PROXY is unreachable — the host was never contacted
  disabled?: HostFeature[];   // fleet commands the config or policy file refuses on this host; absent when none
  refused?: FeatureRefusal[]; // the same features, each with the list that refuses it; absent when none
}
/** Probe an HTTP endpoint as a coarse liveness check. Any response (even 401/404)
 *  means something is listening → the box is alive; only a transport failure or a
 *  5xx counts as down. */
export async function probeHttp(url: string, timeoutMs = 4000): Promise<boolean> {
  try { return (await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" })).status < 500; }
  catch { return false; }
}
/** Probe reachability of every host, concurrently. `onResult` fires as each host
 *  resolves (fastest first) so a frontend can stream rows instead of blocking on
 *  the slowest/dead host. The returned array preserves config order. When ssh is
 *  down but the host has a `health` URL that answers, `httpUp` is set — so a dead
 *  ssh *route* to a live box reads differently from a box that's actually off. */
export async function lsHosts(
  cfg: FleetConfig, onResult?: (r: HostReport) => void,
  opts: { probe?: typeof probeDetail; http?: typeof probeHttp } = {},
): Promise<HostReport[]> {
  const reports = await Promise.all(Object.values(cfg.hosts).map(async (h) => {
    // The health URL is checked alongside ssh, not after it times out.
    const http = h.health ? (opts.http ?? probeHttp)(h.health) : undefined;
    // An existing control master can still run a command when new logins fail.
    const result = await (opts.probe ?? probeDetail)(h, undefined, { fresh: true });
    const up = result.up;
    const httpUp = !up && http ? await http : undefined;
    const refused = featureRefusals(h, cfg);
    const rep: HostReport = {
      name: h.name, os: h.os, ssh: h.ssh, gpu: !!h.gpu, up, httpUp,
      proxy: result.via ?? null,
      proxyDown: result.down === "proxy" ? true : undefined,
      services: Object.keys(h.services ?? {}),
      ...(refused.length ? { disabled: refused.map((r) => r.feature), refused } : {}),
    };
    onResult?.(rep);
    return rep;
  }));
  return reports;
}

// ── exec ──────────────────────────────────────────────────────────────────────

export async function runExec(
  cfg: FleetConfig, sel: string, cmd: string | string[],
  opts: { wsl?: boolean; cwd?: string; timeoutMs?: number; sudo?: boolean; fresh?: boolean } = {},
  deps: { exec?: typeof exec } = {},
): Promise<ExecResult[]> {
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "exec", cfg);
  const shell: Shell = opts.wsl ? "wsl" : "auto";
  const run = deps.exec ?? exec;
  return withWslHints(await mapPool(hosts, execParallelism(cfg, hosts.length), async (h) => {
    const command = Array.isArray(cmd) ? buildArgvCommand(cmd, h.os === "windows" && !opts.wsl) : cmd;
    const sudo = opts.sudo ? await sudoWrap(h, command, !!opts.wsl) : { cmd: command };
    if ("error" in sudo) return sudo.error;
    return run(h, sudo.cmd, shell, { cwd: opts.cwd, timeoutMs: opts.timeoutMs, fresh: opts.fresh, wslRoot: sudo.wslRoot });
  }));
}

/** wsl.exe fails every launch with Wsl/Service/0x80072747 (WSAENOBUFS) once
 *  its service runs out of socket buffers, while `wsl -l -v` still reports the
 *  distro Running. Say what the code means and what clears it; fleet never
 *  runs `wsl --shutdown` itself, since it stops every distro. wsl.exe can write
 *  UTF-16, so NULs are dropped before matching. */
function withWslHints(results: ExecResult[]): ExecResult[] {
  return results.map((r) => !r.ok && /0x80072747/i.test(r.stderr.replace(/\0/g, ""))
    ? { ...r, stderr: `${r.stderr.trimEnd()}\nfleet: ${r.host}'s WSL service is out of socket buffers (WSAENOBUFS); `
      + "this is the host, not the command. Running `wsl --shutdown` there (it stops every distro) or a reboot clears it." }
    : r);
}

/** Wrap a POSIX command to run as root, or explain per host why it cannot.
 *  WSL on a Windows host needs no wrapping or password: `wsl -u root` runs the
 *  script as root, so the caller passes `wslRoot` on to exec. */
export async function sudoWrap(h: Host, cmd: string, wsl: boolean): Promise<{ cmd: string; wslRoot?: boolean } | { error: ExecResult }> {
  const fail = (stderr: string) => ({ error: { host: h.name, ok: false, code: 1, stdout: "", stderr } });
  if (h.os === "windows" && !wsl)
    return fail(`${h.name}: --sudo needs a POSIX shell; an elevated Windows session is already what fleet exec runs as an administrator`);
  if (h.os === "windows") return { cmd, wslRoot: true };
  if (h.transport === "daytona") return fail(`${h.name}: --sudo is not supported on daytona sandboxes`);
  try { return { cmd: asRoot(cmd, { password: await sudoPassword(h), host: h.name }) }; }
  catch (e) { return fail((e as Error).message); }
}

// ── reboot guard ──────────────────────────────────────────────────────────────
// `fleet reboot` and `fleet switch` confirm before they reboot, check what came
// back, and say so. A reboot hidden in `fleet exec` does none of that: a
// helper run with `--help` "just to look" rebooted a machine once. exec refuses
// commands that look like a reboot or power-off unless the caller says so.

// Command position: the start of a line or pipeline stage, past any sudo/nohup.
const CMD_POS = String.raw`(?:^|[;&|(\x60]|\$\()\s*(?:(?:sudo|doas|nohup|exec|command)(?:\s+-\S+)*\s+)*`;
const END = String.raw`(?=$|[\s;&|)'"])`;
const REBOOT_PATTERNS: [RegExp, string][] = [
  [new RegExp(CMD_POS + String.raw`(?:reboot|poweroff|halt)(?:\.exe)?` + END, "im"), "reboot/poweroff/halt"],
  [new RegExp(CMD_POS + String.raw`shutdown(?:\.exe)?\s+[^\n;|&]*?(?:\/[rgps]\b|\/fw\b|-[rhP]\b|--(?:reboot|poweroff|halt)\b|\bnow\b)`, "im"), "shutdown"],
  [new RegExp(CMD_POS + String.raw`systemctl(?:\s+-\S+)*\s+(?:reboot|poweroff|halt|kexec|soft-reboot)` + END, "im"), "systemctl reboot/poweroff"],
  [/\b(?:Restart|Stop)-Computer\b/im, "Restart-Computer/Stop-Computer"],
  [new RegExp(CMD_POS + String.raw`(?:cmd(?:\.exe)?\s+\/[ck]\s+)?["']?(?:[\w.:~\\/-]*[\\/])?boot-[a-z0-9][a-z0-9-]*(?:\.cmd|\.ps1|\.sh|\.bat)?` + END, "im"), "a boot-<os> switch helper"],
  [new RegExp(CMD_POS + String.raw`(?:telinit|init)\s+[06]` + END, "im"), "init 0/6"],
];

/** What in `cmd` looks like a reboot or power-off, or null. */
export function rebootRisk(cmd: string): string | null {
  for (const [re, what] of REBOOT_PATTERNS) {
    const m = re.exec(cmd);
    if (m) return `${what} ('${m[0].trim()}')`;
  }
  return null;
}

/** The refusal exec gives for a reboot-looking command. */
export function rebootRefusal(cmd: string, confirm: string): string | null {
  const risk = rebootRisk(cmd);
  if (!risk) return null;
  return `refusing: this command looks like it reboots or powers off the host: ${risk}. `
    + `Use fleet switch (dual-boot) or fleet reboot, which confirm and verify the result. `
    + `If a reboot is intended, pass ${confirm}.`;
}

// ── local stdin that exec would drop ─────────────────────────────────────────
// exec sends the remote program over ssh's stdin, so the caller's own stdin
// never reaches the remote command. `fleet exec host 'bash -s' < job.sh` used
// to exit 0 having run nothing. Fleet never reads the caller's stdin to find
// out (that would steal input from a `while read` loop around it); it only
// looks at what kind of stdin it has.

/** A remote command that expects its program or data on stdin. */
export function readsStdin(cmd: string): boolean {
  // Only a command that starts a pipeline reads the caller's stdin; after a |
  // it reads the previous stage.
  const c = cmd.trim();
  const start = String.raw`(^|[;&(]\s*|&&\s*|\|\|\s*)(sudo\s+)?`;
  const end = String.raw`\s*($|[;&|)])`;
  return new RegExp(start + String.raw`(ba|z|da|k)?sh\s+(-[A-Za-z]*s\b|-` + end + ")").test(c)
    || new RegExp(start + String.raw`(python3?|node|perl|ruby|bun)\s+-` + end).test(c)
    || new RegExp(start + String.raw`(pwsh|powershell)(\.exe)?\s+(-\w+\s+)*-(Command|c)\s+-` + end, "i").test(c)
    || /^(sudo\s+)?(cat\s*(>|$)|tee(\s+-a)?\s+\S)/.test(c);
}

export type LocalStdin = "tty" | "empty" | "file" | "pipe";
/** What the caller's stdin is, without reading from it. */
export function localStdin(): LocalStdin {
  try {
    const st = fstatSync(0);
    if (st.isFile()) return st.size > 0 ? "file" : "empty";
    if (st.isFIFO() || st.isSocket()) return "pipe";
    return process.stdin.isTTY ? "tty" : "empty";
  } catch { return "empty"; }
}

/** Refusal or warning for local stdin that exec would drop. */
export function droppedStdinCheck(cmd: string, kind: LocalStdin = localStdin()): { refuse?: string; warn?: string } {
  if (kind === "tty" || kind === "empty") return {};
  const hint = "fleet exec sends only the command; the remote command's stdin is empty. "
    + "To run local input as the program, use: fleet exec --script - --interp bash <host> < file";
  if (readsStdin(cmd)) return { refuse: `refusing: local stdin is a ${kind} but '${cmd.trim().slice(0, 60)}' reads stdin, which would get nothing. ${hint}` };
  if (kind === "file") return { warn: `fleet: warning: local stdin is a file that fleet exec does not read. ${hint}` };
  return {};
}

/** A Windows command that starts another shell around its real program. Fleet
 *  already runs PowerShell there, so `powershell -Command "…"` parses the text
 *  twice: the outer session expands `$vars` inside the double quotes before the
 *  inner one starts. `wsl bash -c "…"` loses `$` the same way. Returns a note
 *  for the caller to show, or undefined. */
export function nestedShellNote(cmd: string, hosts: Host[], wsl = false): string | undefined {
  if (wsl || !hosts.some((h) => h.os === "windows")) return undefined;
  const head = cmd.trimStart();
  if (/^(&\s*)?["']?(powershell|pwsh)(\.exe)?["']?\s+(-\w+\s+)*-(c|command|encodedcommand)\b/i.test(head))
    return "fleet: note: fleet exec already runs PowerShell on Windows. The powershell -Command wrapper parses the "
      + "command a second time, and $variables inside its double quotes expand too early. Pass the PowerShell "
      + "directly, or use --script file.ps1.";
  if (/^wsl(\.exe)?\s+(-\S+\s+)*(-e\s+|--\s+)?(ba|z)?sh\s+(-\w*c\w*)\b/i.test(head))
    return "fleet: note: PowerShell parses this wsl bash -c string before bash sees it, so $ and quotes can break. "
      + "Use fleet exec --wsl <host> '<bash command>' instead.";
  return undefined;
}

// ── exec --script ─────────────────────────────────────────────────────────────
// Run a LOCAL script file (or stdin) on remote hosts without ever creating a
// remote file. The old shape of this was: write the script locally, `fleet cp`
// it to /tmp on the box, `fleet exec` the interpreter on it, forget to clean up.
// Here the source is base64'd into the same stdin/EncodedCommand blob `exec`
// already uses, so quoting stays a non-issue and nothing is left behind.

/** Interpreter to feed a script to, picked from its file extension. `null`
 *  means "this IS the shell's own language" — pass the source through as the
 *  command itself rather than piping it to anything. */
export function interpreterFor(ext: string, os: string): string | null {
  switch (ext.toLowerCase()) {
    case ".sh": case ".bash": case "": return os === "windows" ? "bash" : null;
    case ".ps1": return os === "windows" ? null : "pwsh";
    case ".py": return os === "windows" ? "python" : "python3";
    case ".js": case ".cjs": case ".mjs": return "node";
    case ".ts": return "bun";
    case ".rb": return "ruby";
    case ".pl": return "perl";
    default: return null;
  }
}

/** Wrap script source into a single command string for `exec`. When an
 *  interpreter is needed the source is base64'd and decoded remotely, so the
 *  script's own quotes/newlines/heredocs never meet a shell parser. `args`
 *  become the script's positional arguments ($1… in shells, $args or param()
 *  in PowerShell, argv elsewhere), each quoted for the target shell. */
export function buildScriptCommand(source: string, interp: string | null, os: string, shell: Shell, args: string[] = []): string {
  const psTarget = os === "windows" && shell !== "wsl" && shell !== "bash";
  const q = (a: string) => psTarget ? `'${psEsc(a)}'` : `'${bashEsc(a)}'`;
  const argv = args.map(q).join(" ");
  if (!interp) {                                    // native to the target shell
    if (!args.length) return source;
    if (!psTarget) return `set -- ${argv}\n${source}`;
  }
  const b64 = Buffer.from(source, "utf8").toString("base64");
  // `pwsh -` reads stdin as an interactive session and echoes every line back,
  // secrets included, and `-Command -` runs it line by line. PowerShell gets a
  // private temp .ps1 and -File instead, removed whatever the script does. A
  // native PowerShell program with arguments runs the same .ps1 in-process, so
  // a param() block at its top still binds them.
  if (!interp || isPowerShell(interp)) {
    const run = interp ? `${interp} -NoProfile -NonInteractive -File` : "";
    const tail = argv ? " " + argv : "";
    if (psTarget) return [
      `$fleetPs = Join-Path $env:TEMP ('fleet_' + [guid]::NewGuid().ToString('N') + '.ps1')`,
      `[IO.File]::WriteAllText($fleetPs, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')), (New-Object Text.UTF8Encoding $true))`,
      `try { & ${run ? run + " " : ""}$fleetPs${tail}; $fleetPsCode = $LASTEXITCODE } finally { Remove-Item -LiteralPath $fleetPs -Force -EA SilentlyContinue }`,
      `exit $fleetPsCode`,
    ].join("\n");
    return [
      `fleet_ps_dir="$(mktemp -d)" || exit 1`,
      `trap 'rm -rf "$fleet_ps_dir"' EXIT`,
      `printf %s '${b64}' | base64 -d > "$fleet_ps_dir/script.ps1"`,
      `${run} "$fleet_ps_dir/script.ps1"${tail}`,
    ].join("\n");
  }
  const run = `${interp} ${stdinFlag(interp, args.length > 0)}${argv ? " " + argv : ""}`;
  // PowerShell target: decode in-process, pipe the text to the interpreter's stdin
  if (psTarget)
    return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')) | & ${run}`;
  // bash target (linux/mac/wsl): decode with base64(1), pipe to stdin
  return `printf %s '${b64}' | base64 -d | ${run}`;
}

/** How an interpreter reads its program from stdin. `bash - a` and `bun - a`
 *  treat `a` as a file or a subcommand, so shells take -s and bun takes run -. */
function stdinFlag(interp: string, withArgs: boolean): string {
  const bin = interp.trim().split(/\s+/, 1)[0]!.replace(/^["']|["']$/g, "").split(/[\\/]/).pop()!.replace(/\.exe$/i, "");
  if (!withArgs) return "-";
  if (/^(ba|z|k|da)?sh$/.test(bin)) return "-s";
  if (bin === "bun") return "run -";
  return "-";
}

/** True when an --interp command runs PowerShell (`pwsh`, `powershell.exe`, a full path). */
function isPowerShell(interp: string): boolean {
  const bin = interp.trim().split(/\s+/, 1)[0]!.replace(/^["']|["']$/g, "");
  return /^(pwsh|powershell)(\.exe)?$/i.test(bin.split(/[\\/]/).pop()!);
}

/** The flag in a PowerShell --interp that would replace the `-File <temp .ps1>`
 *  fleet appends (-Command, -File, -EncodedCommand, -CommandWithArgs, any
 *  prefix PowerShell accepts for them, or a bare `-`), or undefined. Other
 *  flags such as -ExecutionPolicy Bypass or -NoLogo combine with it. */
export function psInterpConflict(interp: string): string | undefined {
  if (!isPowerShell(interp)) return undefined;
  const takesProgram = ["command", "file", "encodedcommand", "commandwithargs"];
  return interp.trim().split(/\s+/).slice(1).find((word) => {
    const m = /^(?:--?|\/)([a-z]*)$/i.exec(word);
    if (!m) return false;
    const name = m[1]!.toLowerCase();
    return !name || name === "ec" || name === "cwa" || takesProgram.some((flag) => flag.startsWith(name));
  });
}

export interface ScriptSource { source: string; ext: string; label: string }

/** Infer a script type from a conventional shebang. This keeps stdin scripts
 * safe without guessing their language from their contents. */
export function extensionFromShebang(source: string): string {
  const first = source.split(/\r?\n/, 1)[0] ?? "";
  const match = first.match(/^#!\s*(?:\/usr\/bin\/env(?:\s+-S)?\s+)?(?:\S*\/)?([^\s]+)(?:\s|$)/);
  const bin = match?.[1]?.toLowerCase();
  if (!bin) return "";
  if (["sh", "bash", "zsh"].includes(bin)) return ".sh";
  if (/^python[\d.]*$/.test(bin)) return ".py";
  if (["pwsh", "powershell"].includes(bin)) return ".ps1";
  if (bin === "node") return ".js";
  if (bin === "bun") return ".ts";
  if (bin === "ruby") return ".rb";
  if (bin === "perl") return ".pl";
  return "";
}

/** Read a script from a local path, or from stdin when `path` is "-". An
 *  extensionless file takes its language from its shebang, like stdin. */
export async function readScriptSource(path: string): Promise<ScriptSource> {
  if (path === "-") {
    const source = await new Response(Bun.stdin.stream()).text();
    if (!source.trim()) throw new Error("fleet: --script - got empty stdin");
    return { source, ext: extensionFromShebang(source), label: "<stdin>" };
  }
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`fleet: script not found: ${path}`);
  const source = await file.text();
  const dot = path.lastIndexOf(".");
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return { source, ext: dot > slash ? path.slice(dot) : extensionFromShebang(source), label: path };
}

/** Run a local script on every selected host. `interp` overrides the
 *  extension-derived interpreter; "-" as `path` reads stdin. */
export async function runScript(
  cfg: FleetConfig, sel: string, script: ScriptSource,
  opts: { wsl?: boolean; cwd?: string; timeoutMs?: number; interp?: string; sudo?: boolean; fresh?: boolean; args?: string[] } = {},
): Promise<ExecResult[]> {
  if (script.label === "<stdin>" && !script.ext && !opts.interp)
    throw new Error("fleet: --script - needs --interp <command> unless stdin starts with a supported shebang");
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "exec", cfg);
  const shell: Shell = opts.wsl ? "wsl" : "auto";
  return withWslHints(await mapPool(hosts, execParallelism(cfg, hosts.length), (h) => {
    // a WSL target is a linux box wearing a Windows host entry — pick its interpreter as such
    const os = opts.wsl ? "linux" : h.os;
    const interp = opts.interp ?? interpreterFor(script.ext, os);
    const cmd = buildScriptCommand(script.source, interp, os, shell, opts.args);
    const eo = { cwd: opts.cwd, timeoutMs: opts.timeoutMs, fresh: opts.fresh };
    if (!opts.sudo) return exec(h, cmd, shell, eo);
    return sudoWrap(h, cmd, !!opts.wsl).then((sudo) => "error" in sudo ? sudo.error : exec(h, sudo.cmd, shell, { ...eo, wslRoot: sudo.wslRoot }));
  }));
}

// ── cp ────────────────────────────────────────────────────────────────────────
export async function pushFile(
  cfg: FleetConfig, local: string | string[], sel: string, remote: string, recursive = false,
  deps: { exec?: typeof exec; scp?: typeof scp } & TransferOptions = {},
): Promise<ExecResult[]> {
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "files", cfg);
  if (!recursive) {
    const dir = (Array.isArray(local) ? local : [local]).find((p) => { try { return statSync(p).isDirectory(); } catch { return false; } });
    if (dir) throw new Error(`${dir} is a directory; pass -r to copy it`);
  }
  const run = deps.exec ?? exec;
  const copy = deps.scp ?? scp;
  // scp needs the destination directory to exist. A trailing slash states the
  // intent unambiguously, so create it instead of failing with "No such file".
  const wantsDir = /[\\/]$/.test(remote) && remote.length > 1;
  return Promise.all(hosts.map(async (h) => {
    // rsync refuses Windows before touching the host, so skip the mkdir too.
    const refused = deps.resume && h.os === "windows";
    if (wantsDir && h.transport !== "daytona" && !refused) {
      // `New-Item` has no -LiteralPath in ANY PowerShell version, so this step
      // used to fail on every Windows trailing-slash destination — tilde or
      // absolute alike. Its -Path form exists but globs, so `[1]` in a path
      // would miss. GetUnresolvedProviderPathFromPSPath resolves `~` and
      // relative paths the way the rest of the session does, without globbing;
      // CreateDirectory is literal, recursive, and idempotent.
      const mk = h.os === "windows"
        ? `[void][System.IO.Directory]::CreateDirectory(`
          + `$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath('${psEsc(remote)}'))`
        : `${bashPathAssignment("d", remote)}
mkdir -p -- "$d"`;
      const r = await run(h, mk, "auto");
      if (!r.ok) return { ...r, stderr: `could not create destination directory ${remote}: ${r.stderr.trim() || "exit " + r.code}` };
    }
    return copy(h, local, remote, recursive, { resume: deps.resume, progress: deps.progress });
  }));
}

/** Pull host:remote → local. Single-host only (one local destination). */
export async function pullFile(
  cfg: FleetConfig, sel: string, remote: string | string[], local: string, recursive = false,
  opts: TransferOptions = {},
): Promise<ExecResult> {
  assertFeature(resolveHosts(cfg, sel), "files", cfg);
  return pullUngated(cfg, sel, remote, local, recursive, opts);
}

/** pullFile without the `files` gate, for commands that pull their own output
 *  (a cu recording) under their own feature. */
async function pullUngated(
  cfg: FleetConfig, sel: string, remote: string | string[], local: string, recursive = false,
  opts: TransferOptions = {},
): Promise<ExecResult> {
  const hosts = resolveHosts(cfg, sel);
  if (hosts.length !== 1) throw new Error(`pull needs exactly one source host (got ${hosts.length} from '${sel}')`);
  const r = await scpPull(hosts[0]!, remote, local, recursive, opts);
  // scp's own words for a remote directory say nothing about the fix.
  if (!r.ok && !recursive && /not a regular file/i.test(r.stderr))
    return { ...r, stderr: `${r.stderr.trimEnd()}\nfleet: the remote path is a directory; pass -r to copy it` };
  return r;
}

// ── edit ──────────────────────────────────────────────────────────────────────
// Surgical in-place edit of a remote file. The alternative people reach for is
// `exec … sed -i`, which differs between GNU and BSD sed, silently succeeds when
// the pattern doesn't match, and mangles anything with a slash in it. Or it's
// pull → edit locally → cp back, which re-ships the whole file and clobbers any
// concurrent remote change. This does neither: read bytes, replace exactly,
// write back only if the file is still byte-identical to what we read.

/** Run a POSIX script as root. The script travels base64-encoded, so nothing in
 *  it needs quoting for sudo's argv, and it runs inside `( … ) </dev/null` so a
 *  command that reads stdin cannot swallow the rest of it.
 *
 *  Root runs it directly and passwordless sudo runs it with `-n`. Otherwise the
 *  password goes first on sudo's stdin, ahead of the script: sudo reads exactly
 *  one line for it. `-k` makes sudo ask even when a cached ticket exists, so the
 *  password line can never fall through to bash. A trial `sudo -k -S true`
 *  first means a wrong password fails on its own instead of consuming script
 *  lines as further attempts. The password never reaches an argv: printf is a
 *  shell builtin. */
export function asRoot(script: string, opts: { password?: string; host?: string } = {}): string {
  const b64 = Buffer.from(`(\n${script}\n) </dev/null\n`, "utf8").toString("base64");
  const where = opts.host ? ` on ${opts.host}` : "";
  const lines = [
    `fleet_root_script() { printf %s '${b64}' | base64 -d; }`,
    `if [ "$(id -u)" = 0 ]; then fleet_root_script | bash`,
    `elif sudo -n true 2>/dev/null; then fleet_root_script | sudo -n bash`,
  ];
  if (opts.password === undefined) {
    lines.push(`else echo "fleet: sudo${where} needs a password; set hosts.${opts.host ?? "<host>"}.sudo.passwordFile to a 0600 file holding it" 1>&2; exit 1`);
  } else {
    const pw = Buffer.from(opts.password, "utf8").toString("base64");
    lines.push(
      `else`,
      `  fleet_sudo_pw() { printf '%s\\n' "$(printf %s '${pw}' | base64 -d)"; }`,
      `  fleet_sudo_pw | sudo -k -S -p '' true 2>/dev/null || { echo "fleet: sudo${where} rejected the configured password" 1>&2; exit 1; }`,
      `  { fleet_sudo_pw; fleet_root_script; } | sudo -k -S -p '' bash`,
    );
  }
  lines.push(`fi`);
  return lines.join("\n");
}

/** The sudo password configured for a host, or undefined when none is. A file
 *  another user can read, or that another user owns, is refused before it is
 *  read: it holds a root credential. */
export async function sudoPassword(host: Host): Promise<string | undefined> {
  const spec = host.sudo;
  if (!spec) return undefined;
  if (spec.passwordEnv) {
    const v = process.env[spec.passwordEnv];
    if (!v) throw new Error(`${host.name}: sudo password env ${spec.passwordEnv} is unset or empty`);
    return v;
  }
  const raw = spec.passwordFile!;
  const path = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  if (!path.startsWith("/")) throw new Error(`${host.name}: sudo.passwordFile must be an absolute or ~ path (got '${raw}')`);
  try { statSync(path); }
  catch { throw new Error(`${host.name}: sudo password file not found: ${path}`); }
  assertPrivateSecret(path, `${host.name}: sudo.passwordFile`);
  const text = readFileSync(path, "utf8").split("\n")[0]!.replace(/\r$/, "");
  if (!text) throw new Error(`${host.name}: sudo password file is empty: ${path}`);
  return text;
}

function refuseWindowsSudo(host: Host, win: boolean, sudo?: boolean): void {
  if (win && sudo) throw new Error(`${host.name}: --sudo needs a POSIX shell (Linux, mac, or --wsl)`);
}

/** A remote file's exact bytes, decoded as UTF-8, and its modification time in
 *  Unix seconds (0 when the host cannot report one). */
export interface RemoteFile { text: string; b64: string; bytes: Buffer; mtime: number }

/** Read a remote file and return its bytes as UTF-8 text. `maxBytes` refuses a
 *  larger file on the host, before any of it crosses the wire. */
export async function readRemoteFile(
  host: Host, path: string, shell: Shell = "auto",
  opts: { sudo?: boolean; maxBytes?: number; verb?: "edit" | "read" | "write" } = {},
): Promise<RemoteFile> {
  const win = host.os === "windows" && shell !== "wsl" && shell !== "bash";
  refuseWindowsSudo(host, win, opts.sudo);
  const limit = opts.maxBytes;
  const tooBig = (n: string) => `file is ${n} bytes, over the ${limit}-byte limit for text reads; use fleet cp`;
  // The first stdout line is the mtime; the rest is the file as base64.
  const posix = `${bashPathAssignment("p", path)}
d=$(dirname -- "$p")
[ -e "$p" ] || { if [ -d "$d" ] && [ ! -x "$d" ]; then echo "permission denied (cannot enter $d); pass --sudo" 1>&2; else echo "no such file" 1>&2; fi; exit 2; }
[ -f "$p" ] || { echo "not a regular file" 1>&2; exit 2; }
[ -r "$p" ] || { echo "permission denied (owned by $(ls -ld -- "$p" 2>/dev/null | awk '{print $3}'); pass --sudo)" 1>&2; exit 2; }
${limit === undefined ? "" : `n=$(wc -c < "$p" | tr -d ' ')
[ "$n" -le ${limit} ] || { echo "${tooBig("$n")}" 1>&2; exit 3; }
`}m=$(stat -c %Y -- "$p" 2>/dev/null || stat -f %m -- "$p" 2>/dev/null || echo 0)
printf '%s\\n' "$m"
set -o pipefail
${limit === undefined ? `base64 < "$p"` : `head -c ${limit + 1} < "$p" | base64`} | tr -d '\\n'`;
  const cmd = win
    ? [
        `$p = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath('${psEsc(path)}')`,
        `$f = Get-Item -LiteralPath $p -Force -ErrorAction Stop`,
        `if ($f.PSIsContainer) { throw 'not a regular file' }`,
        ...(limit === undefined ? [`$b = [IO.File]::ReadAllBytes($f.FullName)`] : [
          `if ($f.Length -gt ${limit}) { throw "${tooBig("$($f.Length)")}" }`,
          // The size above may be stale: read at most one byte past the limit.
          `$buf = New-Object byte[] ${limit + 1}; $n = 0`,
          `$s = [IO.File]::OpenRead($f.FullName)`,
          `try { while ($n -lt $buf.Length) { $r = $s.Read($buf, $n, $buf.Length - $n); if ($r -le 0) { break }; $n += $r } } finally { $s.Dispose() }`,
          `if ($n -gt ${limit}) { throw "${tooBig("more than " + limit)}" }`,
          `$b = New-Object byte[] $n; [Array]::Copy($buf, $b, $n)`,
        ]),
        `[string][int64][math]::Floor(($f.LastWriteTimeUtc - [datetime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)).TotalSeconds)`,
        `[Convert]::ToBase64String($b)`,
      ].join("\n")
    : opts.sudo ? asRoot(posix, { password: await sudoPassword(host), host: host.name }) : posix;
  const r = await exec(host, cmd, shell);
  if (!r.ok) throw new Error(`${host.name}: cannot read ${path}: ${r.stderr.trim() || "exit " + r.code}`);
  const nl = r.stdout.indexOf("\n");
  if (nl < 0) throw new Error(`${host.name}: cannot read ${path}: the host sent no file header`);
  const mtime = Number(r.stdout.slice(0, nl).trim());
  const b64 = r.stdout.slice(nl + 1).replace(/\s/g, "");
  const bytes = Buffer.from(b64, "base64");
  // The host stops reading one byte past the limit, so a file that grew after
  // its size check arrives truncated and is refused here.
  if (limit !== undefined && bytes.length > limit)
    throw new Error(`${host.name}: cannot read ${path}: ${tooBig(`more than ${limit}`)}`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (e) {
    throw new Error(`${host.name}: cannot ${opts.verb ?? "edit"} ${path}: file is not valid UTF-8 text${opts.verb === "read" ? "; use fleet cp for binary files" : ""}`, { cause: e });
  }
  return { text, b64, bytes, mtime: Number.isSafeInteger(mtime) && mtime > 0 ? mtime : 0 };
}

/** The content anchor `fleet read` prints and `fleet edit --anchor` checks: the
 *  first 12 hex digits of the SHA-256 of the file's exact bytes. */
export function fileAnchor(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 12);
}

function assertAnchor(anchor: string, command: string): void {
  if (!/^[0-9a-f]{12}$/.test(anchor))
    throw new Error(`${command}: --anchor must be the 12 hex digits fleet read printed (got '${anchor}')`);
}

const anchorMismatch = (path: string) =>
  `${path} changed since read: its anchor no longer matches; read it again before editing`;

/** Read a remote file's bytes for `fleet diff`, refusing anything over
 *  `maxBytes` on the host so a large file never crosses the wire. */
export async function readRemoteBytes(
  host: Host, path: string, maxBytes: number, deps: { exec?: typeof exec } = {},
): Promise<Buffer> {
  const run = deps.exec ?? exec;
  const cmd = host.os === "windows"
    ? [
        `$f = Get-Item -LiteralPath '${psEsc(path)}' -Force -ErrorAction Stop`,
        `if ($f.PSIsContainer) { throw 'not a regular file' }`,
        `if ($f.Length -gt ${maxBytes}) { throw "file is $($f.Length) bytes, over the ${maxBytes}-byte diff limit" }`,
        `[Convert]::ToBase64String([IO.File]::ReadAllBytes($f.FullName))`,
      ].join("\n")
    : `${bashPathAssignment("p", path)}
[ -e "$p" ] || { echo "no such file" 1>&2; exit 2; }
[ -f "$p" ] || { echo "not a regular file" 1>&2; exit 2; }
[ -r "$p" ] || { echo "permission denied" 1>&2; exit 2; }
n=$(wc -c < "$p" | tr -d ' ')
[ "$n" -le ${maxBytes} ] || { echo "file is $n bytes, over the ${maxBytes}-byte diff limit" 1>&2; exit 3; }
set -o pipefail
base64 < "$p" | tr -d '\\n'`;
  const r = await run(host, cmd);
  if (!r.ok) throw new Error(`${host.name}:${path}: ${r.stderr.trim() || "exit " + r.code}`);
  return Buffer.from(r.stdout.replace(/\s/g, ""), "base64");
}

/** One side of `fleet diff`: a remote `sel` (resolving to exactly one host) or a local path. */
export interface DiffSide { label: string; path: string; sel?: string }
export interface DiffResult { identical: boolean; a: string; b: string; diff: string }

/** Fetch both sides concurrently and return their unified diff. Throws on a
 *  missing, binary, oversized or multi-host side. */
export async function diffFiles(
  cfg: FleetConfig, a: DiffSide, b: DiffSide, context = 3,
  deps: { exec?: typeof exec } = {},
): Promise<DiffResult> {
  for (const side of [a, b]) if (side.sel !== undefined) assertFeature(resolveHosts(cfg, side.sel), "files", cfg);
  const load = async (side: DiffSide): Promise<string> => {
    let bytes: Uint8Array;
    if (side.sel === undefined) {
      let st: Stats;
      try { st = statSync(side.path); }
      catch { throw new Error(`${side.label}: no such file`); }
      if (!st.isFile()) throw new Error(`${side.label}: not a regular file`);
      if (st.size > DIFF_MAX_BYTES) throw new Error(`${side.label}: ${st.size} bytes exceeds the ${DIFF_MAX_BYTES / 1024 / 1024} MiB diff limit`);
      bytes = await readFile(side.path);
    } else {
      const hosts = resolveHosts(cfg, side.sel);
      if (hosts.length !== 1)
        throw new Error(`${side.label}: '${side.sel}' selects ${hosts.length} hosts; fleet diff needs exactly one per side`);
      bytes = await readRemoteBytes(hosts[0]!, side.path, DIFF_MAX_BYTES, deps);
    }
    return decodeDiffText(bytes, side.label);
  };
  const [ta, tb] = await Promise.all([load(a), load(b)]);
  const diff = unifiedDiff(ta, tb, a.label, b.label, context);
  return { identical: diff === "", a: a.label, b: b.label, diff };
}

/** Wait this long for another fleet write to the same place to finish. */
const WRITE_LOCK_WAIT_S = 30;

/** Write text to a remote file through a private sibling temp file and a
 *  rename, so the file is always either the old bytes or the new ones.
 *
 *  - Fleet writers hold a lock from the check to the rename: on POSIX flock (or
 *    perl's flock where the binary is missing) on a per-target file under
 *    /tmp/fleet-locks-<uid> (root: /run/fleet-locks), so writers running as the
 *    same user (root under --sudo) exclude each other whatever their
 *    environment; on Windows a named
 *    mutex per resolved path. A process that is not fleet takes no lock and can
 *    still change the file inside that window.
 *  - With `expectB64` the file must still hold exactly those bytes, so a change
 *    made between our read and our write aborts instead of being overwritten.
 *    The temp file is created exclusively (`mktemp`, 0600; Windows `CreateNew`).
 *    On POSIX any ACL it inherited is dropped, then `cp -p` gives it the
 *    target's bytes, mode, owner and ACL before the new bytes land; a staged
 *    file whose owner, group, mode or ACL differs from the target's is refused
 *    (non-root cannot keep a foreign owner: pass --sudo), and so is a target
 *    whose ACL the host has no tool to read exactly. On Windows it gets the
 *    target's DACL before any byte and is swapped in by `File.Replace` with a
 *    backup; a failed swap restores whichever copy survived and never deletes
 *    the only one.
 *  - With `null` the file must not exist yet. The publish step (`ln` checked
 *    with `-ef`; `File.Move` on Windows) never replaces an entry that appeared
 *    meanwhile and never lands inside a directory that appeared in its place.
 *    A POSIX filesystem without hard links refuses creates. */
export async function writeRemoteFile(
  host: Host, path: string, text: string, expectB64: string | null, shell: Shell = "auto",
  deps: { exec?: typeof exec; sudo?: boolean } = {},
): Promise<ExecResult> {
  const win = host.os === "windows" && shell !== "wsl" && shell !== "bash";
  refuseWindowsSudo(host, win, deps.sudo);
  const next = Buffer.from(text, "utf8").toString("base64");
  const expectHash = expectB64 === null ? null
    : createHash("sha256").update(Buffer.from(expectB64, "base64")).digest("hex");
  const shown = psEsc(path);
  const cmd = win
    ? [
        `$p = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath('${shown}')`,
        `$key = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($p.ToLowerInvariant()))).Replace('-', '')`,
        `try { $lock = [Threading.Mutex]::new($false, "Global\\fleet-write-$key") } catch { $lock = [Threading.Mutex]::new($false, "Local\\fleet-write-$key") }`,
        `$held = $false`,
        `try {`,
        `  try { $held = $lock.WaitOne(${WRITE_LOCK_WAIT_S * 1000}) } catch [Threading.AbandonedMutexException] { $held = $true }`,
        `  if (-not $held) { throw 'fleet: another fleet write to ${shown} held its lock for ${WRITE_LOCK_WAIT_S} s — aborting' }`,
        ...(expectHash === null ? [
          `  if (Test-Path -LiteralPath $p) { throw 'fleet: ${shown} already exists; read it and pass its anchor to replace it' }`,
        ] : [
          `  if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { throw 'fleet: ${shown} no longer exists on the host — aborting' }`,
          `  $cur = (Get-FileHash -LiteralPath $p -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()`,
          `  if ($cur -ne '${expectHash}') { throw 'fleet: ${shown} changed on the host since it was read — aborting' }`,
        ]),
        `  $dir = [IO.Path]::GetDirectoryName($p); $leaf = [IO.Path]::GetFileName($p)`,
        `  $tmp = [IO.Path]::Combine($dir, '.' + $leaf + '.fleet-tmp.' + [guid]::NewGuid().ToString('N'))`,
        `  $bak = [IO.Path]::Combine($dir, '.' + $leaf + '.fleet-bak.' + [guid]::NewGuid().ToString('N'))`,
        `  $done = $false`,
        `  try {`,
        // Create the temp empty and exclusively, and give it the target's DACL
        // before any byte lands in it, so it is never more readable than the target.
        // The session runs with ErrorActionPreference Continue: every cmdlet that
        // guards content says -ErrorAction Stop, so its failure aborts the write.
        `    ([IO.File]::Open($tmp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)).Dispose()`,
        ...(expectHash === null ? [] : [
          `    $sd = [Security.AccessControl.FileSecurity]::new()`,
          `    $sd.SetSecurityDescriptorSddlForm((Get-Acl -LiteralPath $p -ErrorAction Stop).GetSecurityDescriptorSddlForm('Access'), 'Access')`,
          `    Set-Acl -LiteralPath $tmp -AclObject $sd -ErrorAction Stop`,
        ]),
        `    [IO.File]::WriteAllBytes($tmp, [Convert]::FromBase64String('${next}'))`,
        expectHash === null ? `    [IO.File]::Move($tmp, $p)` : `    [IO.File]::Replace($tmp, $p, $bak)`,
        `    $done = $true`,
        `  } finally {`,
        // A failed Replace can leave the original at $bak and the new bytes at
        // $tmp. Put one back at $p, and delete only copies that are not the last.
        ...(expectHash === null ? [] : [
          `    if (-not (Test-Path -LiteralPath $p)) {`,
          `      try { if (Test-Path -LiteralPath $bak) { [IO.File]::Move($bak, $p) } elseif (Test-Path -LiteralPath $tmp) { [IO.File]::Move($tmp, $p) } } catch { }`,
          `    }`,
        ]),
        ...(expectHash === null ? [
          // A create's temp holds only the new bytes; the host loses nothing.
          `    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }`,
        ] : [
          `    if (Test-Path -LiteralPath $p) {`,
          `      if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }`,
          `      if ($done -and (Test-Path -LiteralPath $bak)) { Remove-Item -LiteralPath $bak -Force -ErrorAction SilentlyContinue }`,
          `      if (-not $done -and (Test-Path -LiteralPath $bak)) { [Console]::Error.WriteLine("fleet: the previous content is kept at $bak") }`,
          `    } else {`,
          `      [Console]::Error.WriteLine("fleet: $p is missing; surviving copies: $tmp $bak")`,
          `    }`,
        ]),
        `  }`,
        `} finally {`,
        `  if ($held) { $lock.ReleaseMutex() }`,
        `  $lock.Dispose()`,
        `}`,
      ].join("\n")
    : [
        `set -e`,
        bashPathAssignment("p", path),
        `[ ! -L "$p" ] || { echo 'fleet: refusing to replace symlink '"$p" 1>&2; exit 4; }`,
        `d=$(dirname -- "$p"); b=$(basename -- "$p")`,
        `[ -d "$d" ] || { echo 'fleet: no such directory '"$d" 1>&2; exit 2; }`,
        `tmp=`,
        `trap '[ -z "$tmp" ] || rm -f -- "$tmp"' EXIT`,
        `trap 'exit 129' HUP INT TERM`,
        // macOS: GNU coreutils earlier in PATH cannot read or copy its ACLs.
        `fleet_darwin=; [ "$(uname -s)" != Darwin ] || fleet_darwin=1`,
        // Prints a file's extended ACL entries (empty for none), or "unknown"
        // when the host has an ACL marker but no tool to read it exactly.
        `fleet_acl() { if [ -n "$fleet_darwin" ]; then /bin/ls -lend -- "$1" | sed 1d; elif command -v getfacl >/dev/null 2>&1; then getfacl -cps -- "$1" 2>/dev/null; elif [ "$(ls -ld -- "$1" | cut -c11)" = + ]; then echo unknown; fi; }`,
        // The lock is a per-target file in one fixed directory per uid, whatever
        // the session's environment, so it needs no access to the target's
        // directory and works on NFS. Fleet writers running as the same user
        // (root under --sudo) exclude each other. Root's lives where only root
        // can create entries. The directory is never chmodded: an existing one
        // must already be a real 0700 directory owned by this uid.
        `if [ "$(id -u)" = 0 ]; then if [ -d /run ]; then ld=/run/fleet-locks; else ld=/var/run/fleet-locks; fi; else ld="/tmp/fleet-locks-$(id -u)"; fi`,
        `mkdir -m 700 -- "$ld" 2>/dev/null || true`,
        `lm=$(stat -c %a -- "$ld" 2>/dev/null || stat -f %Lp -- "$ld" 2>/dev/null || true)`,
        `[ -d "$ld" ] && [ ! -L "$ld" ] && [ -O "$ld" ] && [ "$lm" = 700 ] || { echo 'fleet: cannot lock writes: '"$ld"' must be a directory owned by '"$(id -un)"' with mode 700 — remove or fix it' 1>&2; exit 5; }`,
        `rd=$(cd -P -- "$d" && pwd -P)`,
        `exec 9>>"$ld/$(printf %s "$rd/$b" | cksum | tr ' ' '-').lock"`,
        `if command -v flock >/dev/null 2>&1; then`,
        `  flock -E 75 -w ${WRITE_LOCK_WAIT_S} 9 || fleet_lock=$?`,
        `elif command -v perl >/dev/null 2>&1; then`,
        `  perl -MFcntl=:flock -e 'open(my $f, ">>&=", 9) or exit 3; for (1 .. ${WRITE_LOCK_WAIT_S * 10}) { exit 0 if flock($f, LOCK_EX | LOCK_NB); exit 3 unless $!{EWOULDBLOCK}; select(undef, undef, undef, 0.1) } exit 75' || fleet_lock=$?`,
        `else`,
        `  fleet_lock=none`,
        `fi`,
        `case "\${fleet_lock:-0}" in`,
        `  0) ;;`,
        `  75) echo 'fleet: another fleet write to '"$p"' held its lock for ${WRITE_LOCK_WAIT_S} s — aborting' 1>&2; exit 5 ;;`,
        `  none) echo 'fleet: cannot lock writes to '"$p"': neither flock nor perl is installed' 1>&2; exit 5 ;;`,
        `  *) echo 'fleet: cannot lock writes to '"$p"': locking is not supported for '"$ld" 1>&2; exit 5 ;;`,
        `esac`,
        ...(expectB64 === null ? [
          `[ ! -e "$p" ] && [ ! -L "$p" ] || { echo 'fleet: '"$p"' already exists; read it and pass its anchor to replace it' 1>&2; exit 3; }`,
          // mktemp: a new 0600 file under a random name, so nothing pre-planted is
          // written through. A create keeps the ACL the directory gives new files.
          `tmp=$(mktemp -- "$d/.$b.fleet-tmp.XXXXXX")`,
          `printf %s '${next}' | base64 -d > "$tmp"`,
          `chmod -- "$(printf '%o' $(( 0666 & ~$(umask) )))" "$tmp"`,
          // ln fails on any existing entry, a dangling symlink included. Into a
          // directory (or a symlink to one) that appeared at $p it would link
          // inside it, which -ef catches. There is no fallback: a rename that
          // "does not replace" checks first and renames second.
          `if ln -- "$tmp" "$p" 2>/dev/null; then`,
          `  if [ ! "$p" -ef "$tmp" ]; then stray="$p/$(basename -- "$tmp")"; if [ "$stray" -ef "$tmp" ]; then rm -f -- "$stray"; fi; echo 'fleet: '"$p"' became a directory during the write — aborting' 1>&2; exit 3; fi`,
          `elif [ -e "$p" ] || [ -L "$p" ]; then`,
          `  echo 'fleet: '"$p"' appeared on the host during the write — aborting' 1>&2; exit 3`,
          `else`,
          `  echo 'fleet: cannot create '"$p"': its filesystem does not support hard links (FAT, exFAT, some network mounts), and fleet creates files only through one so it never replaces a file that appears meanwhile; use fleet cp' 1>&2; exit 3`,
          `fi`,
        ] : [
          `[ -f "$p" ] && [ ! -L "$p" ] || { echo 'fleet: '"$p"' no longer exists on the host (or is not a regular file) — aborting' 1>&2; exit 3; }`,
          `cur=$(base64 < "$p" | tr -d '\\n')`,
          `[ "$cur" = '${expectB64}' ] || { echo 'fleet: '"$p"' changed on the host since it was read — aborting' 1>&2; exit 3; }`,
          `[ "$(fleet_acl "$p")" != unknown ] || { echo 'fleet: '"$p"' has an ACL and getfacl is not installed to copy it exactly — aborting' 1>&2; exit 6; }`,
          // A new 0600 file under a random name. An ACL the directory made it
          // inherit is dropped and must be gone before any byte lands in it
          // (macOS does not mask inherited entries by mode).
          `tmp=$(mktemp -- "$d/.$b.fleet-tmp.XXXXXX")`,
          `if [ -n "$fleet_darwin" ]; then /bin/chmod -N -- "$tmp" 2>/dev/null || true; elif command -v setfacl >/dev/null 2>&1; then setfacl -b -- "$tmp" 2>/dev/null || true; fi`,
          `[ -z "$(fleet_acl "$tmp")" ] || { echo 'fleet: cannot clear the ACL '"$tmp"' inherited from '"$d"' — aborting' 1>&2; exit 6; }`,
          // The target's own bytes, mode, owner, ACL and xattrs, so the new bytes
          // land in a file exactly as readable as the target already is.
          `cpbin=cp; [ -z "$fleet_darwin" ] || cpbin=/bin/cp`,
          `cperr=$("$cpbin" -p -- "$p" "$tmp" 2>&1) || cpfail=1`,
          `fleet_meta() { stat -c '%a %u %g' -- "$1" 2>/dev/null || stat -f '%Mp%Lp %u %g' -- "$1"; }`,
          `read -r wm wu wg <<< "$(fleet_meta "$p")"`,
          `fleet_same() { read -r gm gu gg <<< "$(fleet_meta "$tmp")"; [ "$wm" = "$gm" ] || { echo 'fleet: cannot keep the mode of '"$p"' ('"$wm"'; the replacement would be '"$gm"') — aborting' 1>&2; exit 6; }; [ "$(fleet_acl "$p")" = "$(fleet_acl "$tmp")" ] || { echo 'fleet: cannot reproduce the ACL of '"$p"' on its replacement — aborting' 1>&2; exit 6; }; }`,
          `read -r gm gu gg <<< "$(fleet_meta "$tmp")"`,
          `[ "$wu:$wg" = "$gu:$gg" ] || { echo 'fleet: cannot keep the owner of '"$p"' (uid:gid '"$wu:$wg"') writing as '"$(id -un)"'; the replacement would be '"$gu:$gg"'. Pass --sudo, or edit as the owner' 1>&2; exit 6; }`,
          `[ -z "\${cpfail:-}" ] || { echo 'fleet: cannot copy the metadata of '"$p"': '"$cperr" 1>&2; exit 6; }`,
          `fleet_same`,
          // A read-only target (0444) makes the staged copy read-only too: lift
          // u+w for the write, put the exact mode back, and check it again.
          `if [ -w "$tmp" ]; then printf %s '${next}' | base64 -d > "$tmp"; else chmod -- u+w "$tmp"; printf %s '${next}' | base64 -d > "$tmp"; chmod -- "$wm" "$tmp"; fleet_same; fi`,
          `[ -f "$p" ] && [ ! -L "$p" ] || { echo 'fleet: '"$p"' stopped being a regular file during the write — aborting' 1>&2; exit 3; }`,
          `mv -f -- "$tmp" "$p"`,
          `tmp=`,
        ]),
      ].join("\n");
  return (deps.exec ?? exec)(host,
    deps.sudo && !win ? asRoot(cmd, { password: await sudoPassword(host), host: host.name }) : cmd, shell);
}

export interface EditResult {
  host: string; ok: boolean; path: string;
  replacements: number;
  diff: string;
  /** Set when fleet rewrote the newlines in old/new to match the file's style. */
  lineEndings?: "crlf" | "lf";
  /** The file's anchor after the write; absent on a dry run or a failure. */
  anchor?: string;
  error?: string;
}

/** One find-and-replace. `new` defaults to "" (delete the match). */
export interface EditSpec { old: string; new?: string; all?: boolean }

/** Replace whole lines `from`-`to` (1-based, inclusive) of the anchored text.
 *  `new` defaults to "" (delete the lines). */
export interface LineEdit { from: number; to: number; new?: string }

const isLineEdits = (edits: EditSpec[] | LineEdit[]): edits is LineEdit[] =>
  edits.length > 0 && "from" in edits[0]!;

/** Parse `N`, `N-M` or (with `openEnd`) `N-` into a 1-based inclusive range;
 *  `to` is undefined for `N-`. */
export function parseLineRange(spec: string, flag: string, openEnd = false): { from: number; to?: number } {
  const m = /^(\d+)(?:-(\d*))?$/.exec(spec.trim());
  const from = m ? Number(m[1]) : NaN;
  const to = m?.[2] === undefined ? from : m[2] === "" ? undefined : Number(m[2]);
  if (!m || !Number.isSafeInteger(from) || from < 1 || (to === undefined && !openEnd)
      || (to !== undefined && (!Number.isSafeInteger(to) || to < from)))
    throw new Error(`${flag} needs N or N-M${openEnd ? " or N-" : ""} with 1 ≤ N ≤ M (got '${spec}')`);
  return to === undefined ? { from } : { from, to };
}

export type EditPlan =
  | { ok: true; next: string; replacements: number; lineEndings?: "crlf" | "lf" }
  | { ok: false; error: string };

/** The file's newline style: "mixed" when it has both CRLF and bare LF. */
export function lineStyle(text: string): "crlf" | "lf" | "mixed" | "none" {
  const crlf = text.includes("\r\n"), lf = /(^|[^\r])\n/.test(text);
  return crlf && lf ? "mixed" : crlf ? "crlf" : lf ? "lf" : "none";
}

const lineAt = (text: string, index: number): number => {
  let n = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) n++;
  return n;
};
/** Explain a miss without quoting file content. Diagnostics share a work budget
 *  so repeated prefixes cannot block the long-lived MCP process. */
function explainMiss(text: string, old: string): string {
  if (text.length > 4_000_000 || old.length > 64_000) return "";
  const t = text.replace(/\r\n/g, "\n"), o = old.replace(/\r\n/g, "\n");
  const at = t.indexOf(o);
  if (at !== -1)
    return ` — it matches at line ${lineAt(t, at)} once line endings are ignored; --old must copy that region's exact endings`;

  let budget = 8_000_000;
  // A null token consumes spaces/tabs. Literal tokens contain no spaces/tabs,
  // so consuming a whitespace run never needs backtracking.
  const tokens: (string | null)[] = [];
  for (const [k, part] of o.split(/([ \t\n]+)/).entries()) {
    if (k % 2 === 0) { if (part) tokens.push(part); }
    else {
      part.split("\n").forEach((_, i) => {
        if (i) tokens.push("\n");
        tokens.push(null);
      });
    }
  }
  if (tokens[0] === null) tokens.shift(); // A leading run may match zero bytes.
  for (const insensitive of [false, true]) {
    const hay = insensitive ? t.toLowerCase() : t;
    const parts = tokens.map((token) => insensitive ? token?.toLowerCase() ?? null : token);
    const anchor = parts[0];
    if (!anchor) continue;
    let from = 0;
    while (budget > 0) {
      const start = hay.indexOf(anchor, from);
      budget -= (start === -1 ? hay.length : start) - from + anchor.length;
      if (start === -1 || budget <= 0) break;
      let pos = start, matched = true;
      for (const token of parts) {
        if (token === null) {
          while (hay[pos] === " " || hay[pos] === "\t") {
            if (--budget <= 0) return "";
            pos++;
          }
        } else {
          budget -= token.length;
          if (budget <= 0) return "";
          if (!hay.startsWith(token, pos)) { matched = false; break; }
          pos += token.length;
        }
      }
      if (matched) {
        const what = insensitive ? "whitespace and letter case are" : "whitespace is";
        return ` — it matches at line ${lineAt(hay, start)} once ${what} ignored`;
      }
      from = start + 1;
    }
  }

  const want = o.split("\n");
  if (want.length < 2 || !want[0]!.trim()) return "";
  const lines = t.split("\n");
  let best = { i: -1, k: 0 };
  for (let i = 0; i < lines.length; i++) {
    budget -= want[0]!.length;
    if (budget <= 0) return "";
    if (!lines[i]!.endsWith(want[0]!)) continue;
    let k = 1;
    while (k < want.length && i + k < lines.length) {
      budget -= want[k]!.length + 1;
      if (budget <= 0) return "";
      if (!(k === want.length - 1 ? lines[i + k]!.startsWith(want[k]!) : lines[i + k] === want[k])) break;
      k++;
    }
    if (k > best.k) best = { i, k };
  }
  if (best.i === -1) return " — its first line does not appear in the file either";
  const { i, k } = best;
  const span = k === 1 ? `--old line 1 matches line ${i + 1}` : `--old lines 1-${k} match lines ${i + 1}-${i + k}`;
  if (i + k >= lines.length) return ` — ${span}, then the file ends`;
  return ` — ${span}, then --old line ${k + 1} differs at file line ${i + k + 1}`;
}

const fitLineEndings = (s: string, style: ReturnType<typeof lineStyle>): string =>
  style === "crlf" ? s.replace(/\r?\n/g, "\r\n")
    : style === "lf" ? s.replace(/\r\n/g, "\n") : s;

/** Parse an `--edits` list: a JSON array of {old, new?, all?} or of
 *  {lines, new?}. Unknown keys are refused, so a typo such as "replace" cannot
 *  become a silent deletion. */
export function parseEditList(json: string, source: string): EditSpec[] | LineEdit[] {
  let value: unknown;
  try { value = JSON.parse(json); }
  catch (e) { throw new Error(`fleet edit: --edits ${source} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`, { cause: e }); }
  return editItems(value, `fleet edit: --edits ${source}`);
}

/** Validate a parsed edit list (from `--edits` or the MCP `edits` argument).
 *  One list holds text edits or line edits, never both: line numbers name the
 *  anchored text, which a text edit earlier in the list would already shift. */
export function editItems(value: unknown, label: string): EditSpec[] | LineEdit[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new Error(`${label} must be a non-empty JSON array of {"old", "new", "all"} or {"lines", "new"} objects`);
  const items = value.map((item, k): EditSpec | LineEdit => {
    const where = `${label} item ${k + 1}`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Error(`${where} is not an object`);
    const byLine = "lines" in item;
    const allowed = byLine ? ["lines", "new"] : ["old", "new", "all"];
    const extra = Object.keys(item).filter((key) => !allowed.includes(key));
    if (extra.length) throw new Error(`${where} has unknown key ${extra.map((key) => `"${key}"`).join(", ")}; use "old", "new" and "all", or "lines" and "new"`);
    const { old, new: neu, all, lines } = item as Record<string, unknown>;
    if (neu !== undefined && typeof neu !== "string") throw new Error(`${where} has a non-string "new"`);
    const replacement = neu === undefined ? {} : { new: neu as string };
    if (byLine) {
      if (typeof lines !== "string" && typeof lines !== "number") throw new Error(`${where} needs "lines" as "N" or "N-M"`);
      const { from, to } = parseLineRange(String(lines), `${where} "lines"`);
      return { from, to: to!, ...replacement };
    }
    if (typeof old !== "string" || !old) throw new Error(`${where} needs a non-empty string "old"`);
    if (all !== undefined && typeof all !== "boolean") throw new Error(`${where} has a non-boolean "all"`);
    return { old, ...replacement, ...(all === undefined ? {} : { all }) };
  });
  const lineCount = items.filter((e) => "from" in e).length;
  if (lineCount && lineCount !== items.length)
    throw new Error(`${label} mixes "lines" edits with "old" edits; send them as two edits, reading the new anchor in between`);
  return items as EditSpec[] | LineEdit[];
}

/** Apply edits in order to `text`. Pure: the remote read and write live in
 *  `editRemoteFile`. When the file uses one newline style throughout, the
 *  newlines in old/new are rewritten to that style first. Without it, a
 *  multi-line --old typed with \n never matches a CRLF file, and a multi-line
 *  --new writes bare LF lines into it. Fails on the first edit that is missing
 *  or ambiguous, so a partial list is never applied. */
export function planEdits(text: string, edits: EditSpec[], path: string): EditPlan {
  if (edits.length === 0) return { ok: false, error: "no edits given" };
  let cur = text, total = 0;
  let lineEndings: "crlf" | "lf" | undefined;
  for (const [k, e] of edits.entries()) {
    const tag = edits.length > 1 ? `edit ${k + 1} of ${edits.length}: ` : "";
    if (!e.old) return { ok: false, error: `${tag}--old cannot be empty` };
    const style = lineStyle(cur);
    const old = fitLineEndings(e.old, style), neu = fitLineEndings(e.new ?? "", style);
    if ((style === "crlf" || style === "lf") && (old !== e.old || neu !== (e.new ?? ""))) lineEndings = style;
    const parts = cur.split(old), n = parts.length - 1;
    if (n === 0) {
      const why = k > 0 && text.includes(fitLineEndings(e.old, lineStyle(text)))
        ? " — an earlier edit in this list changed that text (edits apply in order)"
        : explainMiss(cur, old);
      return { ok: false, error: `${tag}--old not found in ${path}${why}` };
    }
    if (n > 1 && !e.all) {
      const at: number[] = [];
      for (let i = cur.indexOf(old); i !== -1 && at.length < 6; i = cur.indexOf(old, i + old.length)) at.push(lineAt(cur, i));
      const lines = at.slice(0, 5).join(", ") + (n > 5 ? ", …" : "");
      const hint = edits.length > 1 ? `set "all": true on this edit` : "pass --all";
      return { ok: false, error: `${tag}--old matches ${n} times in ${path} (lines ${lines}) — ${hint} to replace every one, or extend --old until it is unique` };
    }
    cur = e.all ? parts.join(neu) : cur.replace(old, () => neu);
    total += n;
  }
  return { ok: true, next: cur, replacements: total, ...(lineEndings ? { lineEndings } : {}) };
}

/** Lines with their terminators attached; joining them restores the text. */
const linesWithEnds = (text: string): string[] => text === "" ? [] : text.split(/(?<=\n)/);

/** Replace whole line ranges of `text`, numbered as the anchored read showed
 *  them. Pure, like `planEdits`. Ranges may not overlap and apply all at once.
 *  Each replacement keeps the line ending of the last line it replaces (none
 *  when that was a final line without one); a trailing newline in `new` is
 *  dropped, and newlines inside it are written in that ending. */
export function planLineEdits(text: string, edits: LineEdit[], path: string): EditPlan {
  if (edits.length === 0) return { ok: false, error: "no edits given" };
  const lines = linesWithEnds(text);
  const sorted = edits.map((e, k) => ({ ...e, k })).sort((a, b) => a.from - b.from);
  const span = (e: LineEdit) => e.from === e.to ? `line ${e.from}` : `lines ${e.from}-${e.to}`;
  for (const [i, e] of sorted.entries()) {
    const tag = edits.length > 1 ? `edit ${e.k + 1} of ${edits.length}: ` : "";
    if (!Number.isSafeInteger(e.from) || !Number.isSafeInteger(e.to) || e.from < 1 || e.to < e.from)
      return { ok: false, error: `${tag}invalid line range ${e.from}-${e.to}` };
    if (e.to > lines.length)
      return { ok: false, error: `${tag}${span(e)} past the end of ${path} (${lines.length} lines)` };
    const prev = sorted[i - 1];
    if (prev && e.from <= prev.to)
      return { ok: false, error: `${tag}${span(e)} overlap edit ${prev.k + 1} (${span(prev)})` };
  }
  const style = lineStyle(text);
  let lineEndings: "crlf" | "lf" | undefined;
  // Bottom-up, so earlier ranges keep their line numbers.
  for (const e of sorted.reverse()) {
    const last = lines[e.to - 1]!;
    const end = last.endsWith("\r\n") ? "\r\n" : last.endsWith("\n") ? "\n" : "";
    let body = "";
    if (e.new) {
      const stripped = e.new.replace(/\r?\n$/, "");
      const eol = end || (style === "crlf" ? "\r\n" : "\n");
      const joined = stripped.split(/\r?\n/).join(eol);
      if (joined !== stripped) lineEndings = eol === "\r\n" ? "crlf" : "lf";
      body = joined + end;
    } else if (!end && e.from > 1) {
      // Deleting the final, unterminated line leaves the line before it last;
      // drop its ending so the file still has no final newline.
      lines[e.from - 2] = lines[e.from - 2]!.replace(/\r?\n$/, "");
    }
    lines.splice(e.from - 1, e.to - e.from + 1, body);
  }
  return { ok: true, next: lines.join(""), replacements: edits.length, ...(lineEndings ? { lineEndings } : {}) };
}

/** Unified-ish diff of just the changed regions, with `ctx` lines of context. */
export function diffLines(before: string, after: string, ctx = 2): string {
  if (before === after) return "";
  const a = before.split("\n"), b = after.split("\n");
  // Drop the CR of a CRLF file so it does not reach the terminal. In any other
  // file a trailing CR is worth seeing, so it renders as a visible mark.
  const crlf = lineStyle(before) === "crlf" && lineStyle(after) === "crlf";
  const show = (lines: string[], index: number) => {
    const line = lines[index] ?? "";
    const content = crlf && index < lines.length - 1 ? line.replace(/\r$/, "") : line;
    return content.replace(/\r/g, "␍");
  };
  const context = Number.isFinite(ctx) ? Math.max(0, Math.floor(ctx)) : 0;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const height = endA - start, width = endB - start, stride = width + 1;
  // LCS preserves repeated lines without greedy anchors pulling unchanged lines
  // into the diff. Cap both work and allocation; a summary is safer than a
  // fallback that dumps the entire region, which may contain credentials.
  const cells = (height + 1) * stride;
  if (cells > 1_000_000)
    return `Diff omitted: changed region exceeds the alignment limit (${height} old lines, ${width} new lines).`;
  const lcs = new Uint32Array(cells);
  for (let i = height - 1; i >= 0; i--)
    for (let j = width - 1; j >= 0; j--)
      lcs[i * stride + j] = a[start + i] === b[start + j]
        ? 1 + lcs[(i + 1) * stride + j + 1]!
        : Math.max(lcs[(i + 1) * stride + j]!, lcs[i * stride + j + 1]!);

  const rows: { changed: boolean; text: string }[] = [];
  for (let i = Math.max(0, start - context); i < start; i++)
    rows.push({ changed: false, text: `  ${i + 1} ${show(a, i)}` });
  let i = start, j = start;
  while (i < endA || j < endB) {
    if (i < endA && j < endB && a[i] === b[j]) {
      rows.push({ changed: false, text: `  ${i + 1} ${show(a, i)}` });
      i++; j++;
    } else if (i < endA && (j === endB ||
        lcs[(i - start + 1) * stride + j - start]! >= lcs[(i - start) * stride + j - start + 1]!)) {
      rows.push({ changed: true, text: `- ${i + 1} ${show(a, i)}` });
      i++;
    } else {
      rows.push({ changed: true, text: `+ ${j + 1} ${show(b, j)}` });
      j++;
    }
  }
  for (let k = endA; k < Math.min(a.length, endA + context); k++)
    rows.push({ changed: false, text: `  ${k + 1} ${show(a, k)}` });

  // Merge context windows in linear time even when ctx covers the whole file.
  const ranges: { from: number; to: number }[] = [];
  rows.forEach((row, index) => {
    if (!row.changed) return;
    const from = Math.max(0, index - context), to = Math.min(rows.length, index + context + 1);
    const previous = ranges.at(-1);
    if (previous && from <= previous.to) previous.to = to;
    else ranges.push({ from, to });
  });
  const output: string[] = [];
  for (const { from, to } of ranges)
    for (let k = from; k < to; k++) output.push(rows[k]!.text);
  return output.join("\n");
}

/** Apply `edits` to a remote file on every selected host: one read, one
 *  checked write. Fails loudly on zero matches, and on multiple matches unless
 *  that edit sets `all` — a silent no-op is the exact failure mode this command
 *  exists to prevent. Any failing edit means nothing is written. With `anchor`
 *  (from `fleet read`) a file whose bytes changed since that read is refused;
 *  line edits require one, since their numbers come from that read. */
export async function editRemoteFile(
  cfg: FleetConfig, sel: string, path: string, edits: EditSpec[] | LineEdit[],
  opts: { wsl?: boolean; dryRun?: boolean; sudo?: boolean; anchor?: string } = {},
): Promise<EditResult[]> {
  if (edits.length === 0) throw new Error("fleet edit: no edits given");
  const byLine = isLineEdits(edits);
  if (!byLine) edits.forEach((e, k) => {
    if (!e.old) throw new Error(edits.length > 1 ? `fleet edit: edit ${k + 1} has an empty "old"` : "fleet edit: --old cannot be empty");
  });
  if (opts.anchor !== undefined) assertAnchor(opts.anchor, "fleet edit");
  else if (byLine) throw new Error("fleet edit: line edits need --anchor from fleet read; line numbers from any other read could change the wrong lines");
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "files", cfg);
  const shell: Shell = opts.wsl ? "wsl" : "auto";
  return Promise.all(hosts.map(async (h): Promise<EditResult> => {
    const base = { host: h.name, path, replacements: 0, diff: "" };
    try {
      const { text, b64, bytes } = await readRemoteFile(h, path, shell, { sudo: opts.sudo });
      if (opts.anchor !== undefined && fileAnchor(bytes) !== opts.anchor)
        return { ...base, ok: false, error: anchorMismatch(path) };
      const plan = byLine ? planLineEdits(text, edits, path) : planEdits(text, edits, path);
      if (!plan.ok) return { ...base, ok: false, error: plan.error };
      // Remote edits commonly target env/config files. Unchanged neighbors can
      // contain credentials, so show only the lines that will change.
      const done: EditResult = {
        ...base, ok: true, replacements: plan.replacements, diff: diffLines(text, plan.next, 0),
        ...(plan.lineEndings ? { lineEndings: plan.lineEndings } : {}),
      };
      if (opts.dryRun) return done;
      const w = await writeRemoteFile(h, path, plan.next, b64, shell, { sudo: opts.sudo });
      if (!w.ok) return { ...base, ok: false, error: w.stderr.trim() || `write failed (exit ${w.code})` };
      return { ...done, anchor: fileAnchor(Buffer.from(plan.next, "utf8")) };
    } catch (e) {
      return { ...base, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }));
}

/** Largest file `fleet read` returns; the anchor covers the whole file, so a
 *  line range does not lift it. */
export const READ_MAX_BYTES = 2 * 1024 * 1024;
/** Lines a read returns when no end line is given. */
export const READ_MAX_LINES = 2000;

export interface ReadResult {
  host: string; path: string;
  /** `fileAnchor` of the whole file's bytes, whatever range was shown. */
  anchor: string;
  size: number;
  /** Modification time in Unix seconds; 0 when the host could not report it. */
  mtime: number;
  /** Total line count, and the 1-based inclusive range in `text`. */
  lines: number; from: number; to: number;
  /** True when the line cap, not the request, ended the range early. */
  truncated: boolean;
  lineEndings: "crlf" | "lf" | "mixed" | "none";
  finalNewline: boolean;
  /** The exact text of lines from-to, line endings included. */
  text: string;
}

/** Read one text file on one host with its anchor for a later `fleet edit
 *  --anchor` or `fleet write --anchor`. Binary files (NUL bytes or invalid
 *  UTF-8) and files over `READ_MAX_BYTES` are refused. `maxLines` caps open
 *  ranges; pass `Infinity` to disable that cap. */
export async function readRemoteText(
  cfg: FleetConfig, sel: string, path: string,
  opts: { from?: number; to?: number; wsl?: boolean; sudo?: boolean; maxLines?: number } = {},
): Promise<ReadResult> {
  const { from = 1, to: end, maxLines = READ_MAX_LINES } = opts;
  if (!Number.isSafeInteger(from) || from < 1 || (end !== undefined && (!Number.isSafeInteger(end) || end < from)))
    throw new Error(`fleet read: the line range needs 1 ≤ from ≤ to (got ${from}-${end ?? ""})`);
  if (maxLines !== Infinity && (!Number.isSafeInteger(maxLines) || maxLines < 1))
    throw new Error("fleet read: maxLines must be a positive safe integer or Infinity");
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "files", cfg);
  if (hosts.length !== 1) throw new Error(`fleet read: '${sel}' selects ${hosts.length} hosts; read one host at a time`);
  const h = hosts[0]!;
  const file = await readRemoteFile(h, path, opts.wsl ? "wsl" : "auto",
    { sudo: opts.sudo, maxBytes: READ_MAX_BYTES, verb: "read" });
  if (file.bytes.includes(0))
    throw new Error(`${h.name}: cannot read ${path}: binary file (contains NUL bytes); use fleet cp for binary files`);
  const all = linesWithEnds(file.text);
  if (from > Math.max(all.length, 1))
    throw new Error(`${h.name}: ${path} has ${all.length} lines; the range starts at line ${from}`);
  const to = Math.min(all.length, end ?? from - 1 + maxLines);
  return {
    host: h.name, path, anchor: fileAnchor(file.bytes), size: file.bytes.length, mtime: file.mtime,
    lines: all.length, from, to, truncated: end === undefined && to < all.length,
    lineEndings: lineStyle(file.text), finalNewline: file.text.endsWith("\n"),
    text: all.slice(from - 1, to).join(""),
  };
}

/** Plain-text `fleet read` output, shared by the CLI and MCP: one header line
 *  with the anchor, then `N<TAB>line` rows. A CRLF file's line-ending CRs are
 *  hidden (edits convert newlines to match); any other CR shows as ␍. */
export function formatRead(r: ReadResult): string {
  const when = r.mtime ? `modified ${new Date(r.mtime * 1000).toISOString().replace(".000Z", "Z")}` : "";
  const notes = [
    `anchor ${r.anchor}`, `${r.size} bytes`, when,
    r.lines ? `lines ${r.from}-${r.to} of ${r.lines}` : "empty",
    r.lineEndings === "crlf" ? "CRLF" : r.lineEndings === "mixed" ? "mixed CRLF/LF (␍ marks CR)" : "",
    r.lines && !r.finalNewline ? "no final newline" : "",
  ].filter(Boolean);
  const width = String(r.to).length;
  const rows = linesWithEnds(r.text).map((line, i) => {
    const content = line.replace(/\n$/, "");
    const shown = (r.lineEndings === "crlf" ? content.replace(/\r$/, "") : content).replace(/\r/g, "␍");
    return `${String(r.from + i).padStart(width)}\t${shown}`;
  });
  const more = r.truncated ? [`… lines ${r.to + 1}-${r.lines} not shown; read them with a line range`] : [];
  return [`${r.host}:${r.path}  ${notes.join(" · ")}`, ...rows, ...more].join("\n");
}

export interface WriteResult {
  host: string; ok: boolean; path: string;
  /** True when the file did not exist and was created. */
  created: boolean;
  bytes: number;
  /** Changed lines of a replaced file; empty for a created one. */
  diff: string;
  /** Set when fleet rewrote the content's newlines to match the file's style. */
  lineEndings?: "crlf" | "lf";
  anchor?: string;
  error?: string;
}

/** Replace a whole remote file whose bytes still match `anchor`, or, without
 *  one, create a file that does not exist yet. Either way the write is atomic.
 *  Replacing a file that uses CRLF (or LF) throughout writes the content's
 *  newlines in that style, as `fleet edit` does. */
export async function writeRemoteText(
  cfg: FleetConfig, sel: string, path: string, text: string,
  opts: { anchor?: string; wsl?: boolean; sudo?: boolean } = {},
): Promise<WriteResult[]> {
  if (opts.anchor !== undefined) assertAnchor(opts.anchor, "fleet write");
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "files", cfg);
  const shell: Shell = opts.wsl ? "wsl" : "auto";
  return Promise.all(hosts.map(async (h): Promise<WriteResult> => {
    const base = { host: h.name, path, created: opts.anchor === undefined, bytes: 0, diff: "" };
    try {
      if (opts.anchor === undefined) {
        const w = await writeRemoteFile(h, path, text, null, shell, { sudo: opts.sudo });
        if (!w.ok) return { ...base, ok: false, error: w.stderr.trim() || `write failed (exit ${w.code})` };
        const bytes = Buffer.from(text, "utf8");
        return { ...base, ok: true, bytes: bytes.length, anchor: fileAnchor(bytes) };
      }
      const file = await readRemoteFile(h, path, shell, { sudo: opts.sudo, verb: "write" });
      if (fileAnchor(file.bytes) !== opts.anchor) return { ...base, ok: false, error: anchorMismatch(path) };
      const style = lineStyle(file.text);
      const next = style === "crlf" || style === "lf" ? fitLineEndings(text, style) : text;
      const bytes = Buffer.from(next, "utf8");
      const done: WriteResult = {
        ...base, ok: true, bytes: bytes.length, diff: diffLines(file.text, next, 0), anchor: fileAnchor(bytes),
        ...(next !== text ? { lineEndings: style as "crlf" | "lf" } : {}),
      };
      if (next === file.text) return done;
      const w = await writeRemoteFile(h, path, next, file.b64, shell, { sudo: opts.sudo });
      if (!w.ok) return { ...base, ok: false, error: w.stderr.trim() || `write failed (exit ${w.code})` };
      return done;
    } catch (e) {
      return { ...base, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }));
}

/** Split a `sel:path` token into its selector and remote path, but only if the
 *  prefix is a real selector (so a unix local path or `C:\…` isn't mistaken for
 *  one). Returns null when the token is a plain local path. */
export function parseRemoteSpec(cfg: FleetConfig, token: string): { sel: string; path: string } | null {
  // dt:<sandbox>:<path> — the selector itself contains a colon
  if (token.startsWith("dt:")) {
    const j = token.indexOf(":", 3);
    if (j <= 3) return null;
    return { sel: token.slice(0, j), path: token.slice(j + 1) };
  }
  const i = token.indexOf(":");
  if (i <= 0) return null;
  const sel = token.slice(0, i);
  const known = sel === "all" || sel === "*" || sel.startsWith("@") || sel.includes(",")
    || !!cfg.hosts[sel] || !!cfg.routes?.[sel] || !!cfg.machines?.[sel];
  return known ? { sel, path: token.slice(i + 1) } : null;
}

// ── deploy (ship the fleet source to a host + reinstall deps + restart) ───────
export interface DeployResult {
  host: string; ok: boolean; dir: string; result: ExecResult; restarted?: ServiceAction[];
  unlocked?: boolean;   // the source shipped no bun.lock: dependencies installed unlocked
}
export interface DeploySourceOptions {
  explicit?: string;
  embeddedRoot?: string;
  cwd?: string;
}
async function isFleetSourceRoot(root: string): Promise<boolean> {
  if (root.includes("$bunfs")) return false;
  return await Bun.file(join(root, "package.json")).exists()
    && await Bun.file(join(root, "src", "cli.ts")).exists();
}
/** Resolve a real source checkout for deploy. Compiled binaries execute from
 *  Bun's virtual /$bunfs tree, which cannot be passed to the system tar binary. */
export async function resolveDeploySourceRoot(opts: DeploySourceOptions = {}): Promise<string> {
  const explicit = opts.explicit ?? process.env.FLEET_SOURCE_ROOT;
  if (explicit) {
    if (await isFleetSourceRoot(explicit)) return explicit;
    throw new Error(`FLEET_SOURCE_ROOT is not a fleet source checkout: ${explicit}`);
  }
  const candidates = [...new Set([opts.embeddedRoot ?? REPO_ROOT, opts.cwd ?? process.cwd()])];
  for (const candidate of candidates)
    if (await isFleetSourceRoot(candidate)) return candidate;
  throw new Error(
    "fleet deploy needs a source checkout; set FLEET_SOURCE_ROOT when running a compiled binary",
  );
}
/** The remote install dir (literal shell expression, expanded on the host). */
function deployDir(h: Host): string {
  return h.deploy?.dir ?? (h.os === "windows" ? "$env:USERPROFILE\\fleet" : "$HOME/fleet");
}
/** `frozen` when the shipped source has a Bun lockfile: `bun install
 *  --frozen-lockfile`, and a refusal stops before the launcher changes. */
export function deployScript(h: Host, archive = "fleet-deploy.tgz", frozen = false): { cmd: string; shell: Shell } {
  if (!/^[a-z0-9.-]+$/.test(archive)) throw new Error("invalid deployment archive");
  const dir = deployDir(h);
  if (h.os === "windows") return { shell: "powershell", cmd: [
    `$ErrorActionPreference='Stop'`,
    h.deploy?.bun ? `$bun='${h.deploy.bun}'`
      : `$bun=(Get-Command bun -EA SilentlyContinue).Source; if(-not $bun){$bun="$env:USERPROFILE\\.bun\\bin\\bun.exe"}`,
    `$dir="${dir}"`,
    `try {`,
    `New-Item -ItemType Directory -Force -Path $dir | Out-Null`,
    `tar -xzf "$env:USERPROFILE\\${archive}" -C $dir`,
    `if($LASTEXITCODE -ne 0){throw "tar extraction failed with exit $LASTEXITCODE"}`,
    `Set-Location $dir`,
    bunInstallStep("powershell", frozen),
    `$shim="$env:USERPROFILE\\.local\\bin"`,
    `New-Item -ItemType Directory -Force -Path $shim | Out-Null`,
    `$shimText = '@echo off' + [Environment]::NewLine + '"' + $bun + '" "' + $dir + '\\src\\cli.ts" %*'`,
    `Set-Content -Path "$shim\\fleet.cmd" -Value $shimText -Encoding ascii`,
    `$resolved=(Get-Command fleet -EA SilentlyContinue).Source`,
    `if(-not $resolved -or [IO.Path]::GetFullPath($resolved) -ne [IO.Path]::GetFullPath("$shim\\fleet.cmd")){throw "deployed Fleet is shadowed by '$resolved'; put $shim first on PATH"}`,
    `"deployed to $dir (bun: $bun)"`,
    `} finally {`,
    `Remove-Item "$env:USERPROFILE\\${archive}" -Force -EA SilentlyContinue`,
    `}`,
  ].join("\n") };
  return { shell: "bash", cmd: [
    `set -e`,
    `trap 'rm -f "$HOME/${archive}"' EXIT`,
    h.deploy?.bun ? `bun='${h.deploy.bun}'` : `bun="$(command -v bun || echo "$HOME/.bun/bin/bun")"`,
    `dir="${dir}"`,
    `mkdir -p "$dir"`,
    `tar -xzf "$HOME/${archive}" -C "$dir"`,
    `cd "$dir"`,
    bunInstallStep("bash", frozen),
    `mkdir -p "$HOME/.local/bin"`,
    `cat > "$HOME/.local/bin/fleet" <<LAUNCHER\n#!/bin/sh\nexec "$bun" "$dir/src/cli.ts" "\\$@"\nLAUNCHER`,
    `chmod 755 "$HOME/.local/bin/fleet"`,
    `resolved="$(command -v fleet || true)"`,
    `if [ "$resolved" != "$HOME/.local/bin/fleet" ]; then echo "deployed Fleet is shadowed by '$resolved'; put $HOME/.local/bin first on PATH" >&2; exit 1; fi`,
    `echo "deployed to $dir (bun: $bun)"`,
  ].join("\n") };
}
/** Which service (if any) to restart after a deploy: explicit > host.deploy.service
 *  > the host's own `fleet-mcp` service if it has one > none. */
function deployRestartName(h: Host, restart: boolean | string): string | undefined {
  if (restart === false) return undefined;
  if (typeof restart === "string") return restart;
  return h.deploy?.service ?? (h.services?.["fleet-mcp"] ? "fleet-mcp" : undefined);
}
export async function deployOne(
  cfg: FleetConfig, h: Host, tarLocal: string, restart: boolean | string,
  deps: { exec?: typeof exec; scp?: typeof scp; restart?: typeof restartService } = {},
  source: { locked?: boolean } = {},
): Promise<DeployResult> {
  const outcome = await deployOneUnlabelled(cfg, h, tarLocal, restart, deps, source.locked === true);
  return source.locked ? outcome : { ...outcome, unlocked: true };
}
async function deployOneUnlabelled(
  cfg: FleetConfig, h: Host, tarLocal: string, restart: boolean | string,
  deps: { exec?: typeof exec; scp?: typeof scp; restart?: typeof restartService }, locked: boolean,
): Promise<DeployResult> {
  const token = crypto.randomUUID();
  const archive = `fleet-deploy-${token}.tgz`;
  const dir = deployDir(h);
  const run = deps.exec ?? exec;
  const lock = installLockScript(h, dir, token);
  const acquired = await run(h, lock.cmd, lock.shell);
  if (!acquired.ok) return { host: h.name, ok: false, dir, result: acquired };
  let unconfirmed = false;
  let installing = false;
  let outcome: DeployResult;
  try {
    const pushed = await (deps.scp ?? scp)(h, tarLocal, archive);
    if (!pushed.ok) {
      unconfirmed = pushed.code === 124 || pushed.code === 255;
      outcome = { host: h.name, ok: false, dir, result: pushed };
    } else {
      const { cmd, shell } = deployScript(h, archive, locked);
      installing = true;
      const result = await run(h, cmd, shell);
      unconfirmed = result.code === 124 || result.code === 255;
      installing = unconfirmed;
      const svc = result.ok ? deployRestartName(h, restart) : undefined;
      if (svc) installing = true;
      const restarted = svc ? await (deps.restart ?? restartService)(cfg, h.name, svc) : undefined;
      unconfirmed ||= restarted?.some((a) => a.result.code === 124 || a.result.code === 255) ?? false;
      installing = unconfirmed;
      outcome = { host: h.name, ok: result.ok && (restarted?.every((a) => a.result.ok) ?? true), dir, result, restarted };
    }
  } catch (error) {
    unconfirmed = installing;
    outcome = { host: h.name, ok: false, dir, result: { host: h.name, ok: false, code: unconfirmed ? 255 : 1,
      stdout: "", stderr: error instanceof Error ? error.message : String(error) } };
  }
  if (unconfirmed) {
    outcome.ok = false;
    outcome.result = { ...outcome.result, ok: false, code: outcome.result.code || 255,
      stderr: `${outcome.result.stderr}\ndeployment outcome is unconfirmed; inspect ${archive} and the installation lock before another deployment`.trim() };
    return outcome;
  }
  const release = installLockScript(h, dir, token, true, archive);
  try {
    const cleaned = await run(h, release.cmd, release.shell);
    if (!cleaned.ok) outcome = { ...outcome, ok: false, result: { ...cleaned,
      stderr: [outcome.result.stderr, `deployment cleanup: ${cleaned.stderr || `exit ${cleaned.code}`}`].filter(Boolean).join("\n") } };
  } catch (error) {
    outcome = { ...outcome, ok: false, result: { ...outcome.result, ok: false, code: 1,
      stderr: `deployment cleanup failed: ${error instanceof Error ? error.message : String(error)}` } };
  }
  return outcome;
}
/** Build a tarball of the fleet source on the controller, ship it to each host
 *  the selector resolves to, extract + `bun install`, then optionally restart the
 *  host's fleet service. The manual DEPLOY.md dance, as one command. */
export async function deployHosts(
  cfg: FleetConfig, sel: string, opts: { restart?: boolean | string } = {},
): Promise<DeployResult[]> {
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "deploy", cfg);
  for (const host of hosts) {
    const service = deployRestartName(host, opts.restart ?? true);
    if (service && !host.services?.[service])
      throw new Error(`cannot deploy ${host.name}: restart service '${service}' is not configured (available: ${Object.keys(host.services ?? {}).join(", ") || "none"})${didYouMean(service, Object.keys(host.services ?? {}))}`);
  }
  const sourceRoot = await resolveDeploySourceRoot();
  const locked = await Bun.file(join(sourceRoot, "bun.lock")).exists() || await Bun.file(join(sourceRoot, "bun.lockb")).exists();
  const staging = await mkdtemp(join(tmpdir(), "fleet-deploy-"));
  const tar = join(staging, "source.tgz");
  try {
    const build = Bun.spawn(
      ["tar", "czf", tar, ...(process.platform === "darwin" ? ["--no-xattrs"] : []), "-C", sourceRoot,
        "--exclude", "node_modules", "--exclude", ".git", "--exclude", "dist", "--exclude", ".scratch", "."],
      { env: { ...process.env, COPYFILE_DISABLE: "1" }, stdout: "ignore", stderr: "pipe" });
    const [buildCode, buildError] = await Promise.all([
      build.exited,
      new Response(build.stderr).text(),
    ]);
    if (buildCode !== 0) throw new Error("tarball build failed: " + buildError.trim());
    return await Promise.all(hosts.map((h) => deployOne(cfg, h, tar, opts.restart ?? true, {}, { locked })));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// ── doctor (diagnose why a host is unreachable) ───────────────────────────────
export interface Diagnosis {
  host: string; os: string; ssh: string; services: string[];
  sshUp: boolean; ms: number;
  health?: string; httpUp?: boolean;
  reason?: string;       // the extracted failure signature when ssh is down
  hints: string[];       // actionable next steps
  proxy?: string;        // resolved proxy name (redacted); absent when direct
  proxyCommand?: string; // the exact ProxyCommand fleet hands ssh
  proxyCheck?: ProxyCheck;   // endpoint reachability + the `verify` result
  identity: string[];        // ways a probe could reach another OS on the same address
}
/** Map a verbose-ssh failure log to a human reason + actionable hints. */
export function classifySsh(stderr: string, host?: Host): { reason: string; hints: string[] } {
  const has = (re: RegExp) => re.test(stderr);
  if (has(/Could not resolve hostname|Name or service not known|nodename nor servname/i))
    return { reason: "hostname does not resolve", hints: [
      "check the alias in ~/.ssh/config", "if it's a Tailscale name, is Tailscale up locally and is the node online?"] };
  if (has(/Connection refused/i))
    return { reason: "reachable, but nothing is listening on the ssh port", hints: [
      "sshd may be stopped or on a non-default port", "on Windows: is the OpenSSH Server service running?"] };
  if (has(/Operation timed out|Connection timed out|timed out/i))
    return { reason: "no route to host (timeout)", hints: [
      "the box may be powered off, or its network/Tailscale route is down"] };
  if (has(/Permission denied|No more authentication methods|Too many authentication failures/i))
    return { reason: "connected, but authentication failed", hints: [
      "your key isn't authorized on the host (authorized_keys / administrators_authorized_keys)",
      "confirm the right IdentityFile for this host in ~/.ssh/config"] };
  if (has(/REMOTE HOST IDENTIFICATION HAS CHANGED/i))
    return { reason: "host-key mismatch", hints: ["the host key changed — clear the stale ~/.ssh/known_hosts entry"] };
  // ssh says "failed" for a missing key too; only a different key gets the banner above.
  if (has(/Host key verification failed/i))
    return { reason: "host key not known", hints: [host?.hostKeyAlias
      ? `known_hosts has no key for the alias ${host.hostKeyAlias} — fleet hostkey ${host.name} shows the key the host presents, --pin stores it`
      : `known_hosts has no key for this host — run ssh ${host?.ssh ?? "<host>"} once, check the fingerprint and accept it`] };
  return { reason: "ssh failed for an unrecognised reason", hints: ["see the raw ssh -vv output with --verbose"] };
}
// ── host identity (boots that share an address) ──────────────────────────────
// Every boot of a dual-boot machine answers on the same LAN and Tailscale
// address. The host key is the only thing that tells them apart, and only when
// each boot's key is stored under its own name (HostKeyAlias) and checked.

interface SshEffective { hostname: string; port: string; alias?: string; strict: string; knownHosts: string[] }

async function sshEffective(h: Host): Promise<SshEffective | null> {
  const proc = Bun.spawn(["ssh", "-G", ...hostKeyOpts(h), h.ssh], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: sshEnv() });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) return null;
  const get = (k: string) => new RegExp(`^${k} (.*)$`, "m").exec(out)?.[1]?.trim();
  return {
    hostname: (get("hostname") ?? "").toLowerCase(), port: get("port") ?? "22", alias: get("hostkeyalias"),
    strict: get("stricthostkeychecking") ?? "ask", knownHosts: (get("userknownhostsfile") ?? "").split(/\s+/).filter(Boolean),
  };
}

/** The machine boot a host serves, as "machine:boot", or null. */
function bootOf(cfg: FleetConfig, host: string): string | null {
  for (const [mn, m] of Object.entries(cfg.machines ?? {}))
    for (const [bn, b] of Object.entries(m.boots)) if (b.host === host || b.lan === host) return `${mn}:${bn}`;
  return null;
}

/** Keys stored for `name` in the given known_hosts files, as "type base64". */
async function knownKeys(name: string, files: string[]): Promise<string[]> {
  const keys: string[] = [];
  for (const f of files) {
    if (f === "/dev/null") continue;
    const proc = Bun.spawn(["ssh-keygen", "-F", name, "-f", f], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: sshEnv() });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    for (const line of out.split("\n")) {
      const m = /^\S+\s+(\S+)\s+(\S+)/.exec(line);
      if (m && !line.startsWith("#")) keys.push(`${m[1]} ${m[2]}`);
    }
  }
  return keys;
}

/** Problems that let a probe of `host` reach a different OS on the same address. */
export async function identityWarnings(cfg: FleetConfig, host: Host): Promise<string[]> {
  if (host.transport === "daytona") return [];
  const all = Object.values(cfg.hosts).filter((h) => h.transport !== "daytona");
  const eff = new Map(await Promise.all(all.map(async (h) => [h.name, await sshEffective(h)] as const)));
  const me = eff.get(host.name);
  if (!me?.hostname) return [];
  const myBoot = bootOf(cfg, host.name);
  const warnings: string[] = [];
  const peers = all.filter((h) => {
    if (h.name === host.name) return false;
    const e = eff.get(h.name);
    if (!e || e.hostname !== me.hostname || e.port !== me.port) return false;
    const theirBoot = bootOf(cfg, h.name);
    return h.os !== host.os || (!!myBoot && !!theirBoot && myBoot !== theirBoot);
  });
  if (!peers.length) return [];
  const myKey = me.alias ?? me.hostname;
  for (const p of peers) {
    const e = eff.get(p.name)!;
    if ((e.alias ?? e.hostname) === myKey)
      warnings.push(`${host.name} and ${p.name} share ${me.hostname} but store host keys under the same name '${myKey}'; `
        + `set a distinct hosts.<name>.hostKeyAlias on each`);
  }
  if (!host.hostKeyAlias && /^(false|no|off)$/i.test(me.strict))
    warnings.push(`ssh config for ${host.ssh} turns StrictHostKeyChecking off, so another OS on ${me.hostname} still logs in; set hosts.${host.name}.hostKeyAlias`);
  if (host.hostKeyAlias) {
    if (!(await knownKeys(host.hostKeyAlias, me.knownHosts)).length)
      warnings.push(`no key is pinned for alias '${host.hostKeyAlias}'; run fleet hostkey ${host.name} --pin while ${myBoot?.split(":")[1] ?? "that OS"} is live`);
  }
  return warnings;
}

/** Whether any key is stored under the host's alias. True for unaliased hosts. */
export async function aliasPinned(host: Host): Promise<boolean> {
  if (!host.hostKeyAlias) return true;
  const eff = await sshEffective(host);
  return !!eff && (await knownKeys(host.hostKeyAlias, eff.knownHosts)).length > 0;
}

/** Target-boot hosts whose alias has no key yet, split by whether `switch` may
 *  pin one on arrival. That is safe only when every other boot of the same OS
 *  has its own key pinned, so the owner check can tell them apart (the banner
 *  already tells Windows from Linux). */
async function unpinnedTargets(cfg: FleetConfig, machine: string, target: string)
  : Promise<{ autoPin: Host[]; blocked: Host[] }> {
  const m = getMachine(cfg, machine);
  const b = m.boots[target]!;
  const mine = [b.lan, b.host].filter((n): n is string => !!n).map((n) => cfg.hosts[n]!);
  const unpinned: Host[] = [];
  for (const h of mine) if (!await aliasPinned(h)) unpinned.push(h);
  if (!unpinned.length) return { autoPin: [], blocked: [] };
  const os = mine[0]!.os;
  const others = Object.entries(m.boots).filter(([n]) => n !== target)
    .flatMap(([, ob]) => [ob.lan, ob.host]).filter((n): n is string => !!n).map((n) => cfg.hosts[n]!)
    .filter((h) => h.os === os);
  const safe = (await Promise.all(others.map(async (h) => !!h.hostKeyAlias && await aliasPinned(h)))).every(Boolean);
  return safe ? { autoPin: unpinned, blocked: [] } : { autoPin: [], blocked: unpinned };
}

export interface HostKeyReport {
  host: string; alias: string; address: string;
  banner?: string;              // the ssh server's version banner
  presented: string[];          // "type base64" keys the address serves now
  pinned: string[];             // keys stored under the alias
  matches: boolean;             // a presented key is pinned
  owners: { key: string; name: string }[];   // other hosts/aliases of the same machine that already hold a presented key
  pinnedNow?: boolean;
}

/** Compare the key a host's address serves now with the key pinned under its
 *  alias, and optionally pin it. Pinning refuses a key that another boot of
 *  the same machine already holds: that means the wrong OS is up. */
export async function hostKey(cfg: FleetConfig, name: string, opts: { pin?: boolean } = {}): Promise<HostKeyReport> {
  const host = cfg.hosts[name];
  if (!host) throw new Error(`unknown host: ${name}`);
  if (!host.hostKeyAlias) throw new Error(`hosts.${name} has no hostKeyAlias to pin a key under`);
  if (resolveProxy(host)) throw new Error(`${name} is reached through a proxy; ssh-keyscan cannot follow it`);
  const eff = await sshEffective(host);
  if (!eff?.hostname) throw new Error(`ssh -G ${host.ssh} failed`);
  const scan = Bun.spawn(["ssh-keyscan", "-T", "5", "-p", eff.port, eff.hostname], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: sshEnv() });
  const scanned = await new Response(scan.stdout).text();
  await scan.exited;
  const presented = [...new Set(scanned.split("\n").filter((l) => !l.startsWith("#"))
    .map((l) => /^\S+\s+(\S+)\s+(\S+)/.exec(l)).filter((m) => !!m).map((m) => `${m![1]} ${m![2]}`))];
  if (!presented.length) throw new Error(`${eff.hostname}:${eff.port} presented no host key (is it up?)`);
  const banner = /^#\s*\S+\s+(SSH-\S+)/m.exec(scanned)?.[1];
  const bannerOs = banner ? (/windows/i.test(banner) ? "windows" : "posix") : null;
  const files = eff.knownHosts.filter((f) => f !== "/dev/null");
  const pinned = await knownKeys(host.hostKeyAlias, files);
  const matches = presented.some((k) => pinned.includes(k));
  // Other boots of the same machine: their aliases (or addresses when unaliased).
  const myBoot = bootOf(cfg, name);
  const machine = myBoot?.split(":")[0];
  const owners: { key: string; name: string }[] = [];
  if (machine) {
    const others = Object.values(cfg.hosts).filter((h) => {
      const b = bootOf(cfg, h.name);
      return b && b.startsWith(machine + ":") && b !== myBoot;
    });
    const names = new Set<string>();
    for (const o of others) {
      if (o.hostKeyAlias && o.hostKeyAlias !== host.hostKeyAlias) names.add(o.hostKeyAlias);
      // An unaliased host's keys sit under its bare address. An aliased host's
      // bare address is skipped: shared addresses collect every boot's keys.
      const oe = o.hostKeyAlias ? null : await sshEffective(o);
      if (oe?.hostname && oe.hostname !== eff.hostname) names.add(oe.hostname);
    }
    for (const n of names) for (const k of await knownKeys(n, files)) if (presented.includes(k)) owners.push({ key: k, name: n });
  }
  const report: HostKeyReport = { host: name, alias: host.hostKeyAlias, address: `${eff.hostname}:${eff.port}`, banner, presented, pinned, matches, owners };
  if (!opts.pin || matches) return report;
  if (bannerOs && (bannerOs === "windows") !== (host.os === "windows"))
    throw new Error(`refusing to pin: ${eff.hostname} answers with ${banner}, but ${name} is a ${host.os} host, so a different boot is up`);
  if (owners.length)
    throw new Error(`refusing to pin: ${eff.hostname} presents the key already stored for ${[...new Set(owners.map((o) => o.name))].join(", ")}, `
      + `so a different boot is up. Boot ${myBoot?.split(":")[1] ?? name} first.`);
  if (!files.length) throw new Error(`ssh config for ${host.ssh} has no usable UserKnownHostsFile`);
  const target = files[0]!;
  if (pinned.length) {
    const rm = Bun.spawn(["ssh-keygen", "-R", host.hostKeyAlias, "-f", target], { stdout: "ignore", stderr: "ignore", env: sshEnv() });
    await rm.exited;
  }
  const lines = presented.map((k) => `${host.hostKeyAlias} ${k}`).join("\n") + "\n";
  await writeFile(target, lines, { flag: "a" });
  return { ...report, pinned: presented, matches: true, pinnedNow: true };
}

/** Diagnose one host (or dual-boot machine): is ssh up, and if not, why — plus a
 *  health-URL cross-check so an alive-but-unreachable box is obvious. */
export async function diagnose(cfg: FleetConfig, sel: string): Promise<Diagnosis> {
  const host = resolveHosts(cfg, await routeSelector(cfg, sel))[0]!;
  const resolvedProxy = resolveProxy(host);
  const [probe, httpUp, proxyCheck, identity] = await Promise.all([
    sshDiagnose(host),
    host.health ? probeHttp(host.health) : Promise.resolve(undefined),
    resolvedProxy ? checkProxy(resolvedProxy) : Promise.resolve(undefined),
    identityWarnings(cfg, host),
  ]);
  const base: Diagnosis = {
    host: host.name, os: host.os, ssh: host.ssh, services: Object.keys(host.services ?? {}),
    sshUp: probe.ok, ms: probe.ms, health: host.health, httpUp, hints: [],
    proxy: resolvedProxy?.name, proxyCommand: proxyCommandFor(host), proxyCheck, identity,
  };
  if (probe.ok) return base;
  const { reason, hints } = classifySsh(probe.stderr, host);
  // Attribution first: a dead proxy is not a dead host, and saying otherwise
  // sends you power-cycling a machine that was never contacted.
  if (proxyCheck && !proxyCheck.reachable)
    return { ...base, reason: `proxy ${proxyCheck.name} (${proxyCheck.endpoint}) is unreachable — the host was never contacted`,
      hints: [`check the proxy endpoint itself, then retry`,
        `FLEET_NO_PROXY=1 fleet doctor ${host.name}   # test the direct route`] };
  if (httpUp) hints.unshift("health URL answers → the box is ALIVE; this is an ssh/route problem, not a dead host");
  const boot = bootOf(cfg, host.name);
  if (boot && reason === "host-key mismatch")
    hints.unshift(`${host.name} is the ${boot.split(":")[1]} boot of ${boot.split(":")[0]}; another OS on the same address presents a different key. `
      + `Check fleet boot ${boot.split(":")[0]} before touching known_hosts`);
  if (resolvedProxy) hints.push(`the route goes through proxy ${resolvedProxy.name} — compare with FLEET_NO_PROXY=1`);
  return { ...base, reason, hints };
}

// ── proxies ──────────────────────────────────────────────────────────────────
export interface ProxyRow {
  name: string; type: string; endpoint: string; dns: string;
  auth: boolean;              // credentials configured (never the credentials themselves)
  isDefault: boolean;
  hosts: string[];            // hosts routed through it, defaultProxy included
}
/** Every configured proxy and what rides on it. No secret ever appears here. */
export function proxyRows(cfg: FleetConfig): ProxyRow[] {
  return Object.entries(cfg.proxies ?? {}).map(([name, spec]) => {
    const n = normalizeProxy(spec);
    return {
      name, type: n.type, endpoint: `${n.host}:${n.port}`, dns: n.dns,
      auth: !!(spec.user || spec.passwordEnv || spec.passwordFile),
      isDefault: cfg.defaultProxy === name,
      hosts: Object.values(cfg.hosts)
        .filter((h) => h.transport !== "daytona" && (h.proxy ?? cfg.defaultProxy) === name)
        .map((h) => h.name),
    };
  });
}
/** Probe (and, where `verify` is set, prove) proxies — all of them, or the named ones. */
export async function proxyChecks(cfg: FleetConfig, names?: string[]): Promise<ProxyCheck[]> {
  const wanted = names?.length ? names : Object.keys(cfg.proxies ?? {});
  return Promise.all(wanted.map((n) => checkProxy(lookupProxy(n, cfg))));
}

/** Close the ssh control master for each selected host.
 *
 *  Changing a host's proxy does NOT re-route a live master: the old socket keeps
 *  serving the old path until ControlPersist expires. This is the escape hatch —
 *  and the first thing to run when `fleet ls` disagrees with `ssh -o ControlPath=none`. */
export async function dropMasters(cfg: FleetConfig, sel: string): Promise<{ host: string; dropped: boolean; detail: string }[]> {
  const hosts = resolveHosts(cfg, sel).filter((h) => h.transport !== "daytona");
  return Promise.all(hosts.map(async (h) => {
    const proc = Bun.spawn(["ssh", ...connOpts(h), "-O", "exit", h.ssh], { stdout: "pipe", stderr: "pipe", env: sshEnv() });
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    const detail = err.trim();
    // A Windows host's kept-open pwsh is a login of its own; stop its broker too.
    const brokers = h.os === "windows" ? stopWinSessionBroker(h) : 0;
    const parts = [code === 0 ? "master closed" : "no live master"];
    if (brokers) parts.push("session broker stopped");
    return { host: h.name, dropped: code === 0 || brokers > 0, detail: parts.join("; ") };
  }));
}

// ── boot-state awareness (dual-boot machines) ─────────────────────────────────
export interface BootState {
  machine: string;
  live: string | null;            // OS label of the reachable boot, or null if off
  liveHost: string | null;        // host-entry name that answered (TS or LAN)
  transport: "ts" | "lan" | null;
  boots: { os: string; host: string; reachable: boolean; via: "ts" | "lan" | null }[];
}

function getMachine(cfg: FleetConfig, name: string): Machine {
  const m = cfg.machines?.[name];
  if (!m) throw new Error(`unknown machine: ${name} (have: ${Object.keys(cfg.machines ?? {}).join(", ") || "none"})${didYouMean(name, Object.keys(cfg.machines ?? {}))}`);
  return m;
}

/** Why a host of a multi-boot machine may not answer: the machine is booted
 *  into another OS. A failed connection to one boot's host while the machine
 *  runs another OS reads as a DNS or timeout error that names nothing about boots. Returns a note only
 *  when the failure looks like an unreachable address, the host belongs to a
 *  configured machine, and a probe of every boot shows a different one live. */
export async function bootMismatchNote(
  cfg: FleetConfig, failed: { host: string; ok: boolean; code: number; stderr: string },
  deps: { state?: typeof bootState } = {},
): Promise<string | undefined> {
  if (failed.ok || failed.code !== 255) return undefined;
  if (!/could not resolve hostname|timed out|connection refused|no route to host|network is unreachable/i.test(failed.stderr)) return undefined;
  for (const [name, m] of Object.entries(cfg.machines ?? {})) {
    const own = Object.entries(m.boots).find(([, b]) => b.host === failed.host || b.lan === failed.host);
    if (!own) continue;
    let st: BootState;
    try { st = await (deps.state ?? bootState)(cfg, name); } catch { return undefined; }
    if (st.live && st.live !== own[0])
      return `${name} is booted into ${st.live}, and ${failed.host} is its ${own[0]} boot; switch with: fleet switch ${name} --to ${own[0]} (status: fleet boot ${name})`;
    if (!st.live)
      return `${name} answers on none of its boots (${Object.keys(m.boots).join(", ")}); it may be powered off or mid-reboot (status: fleet boot ${name})`;
    return undefined;
  }
  return undefined;
}

/** Probe every boot of a machine — all boots and both transports CONCURRENTLY.
 *  Boots are mutually exclusive, so at most one is live; first by config order wins. */
export async function bootState(
  cfg: FleetConfig,
  machine: string,
  deps: { probe?: (host: Host) => Promise<boolean> } = {},
): Promise<BootState> {
  const m = getMachine(cfg, machine);
  const probeHost = deps.probe ?? probe;
  const probed = await Promise.all(Object.entries(m.boots).map(async ([os, b]) => {
    // LAN first: when a box answers on both, the local path is the one we want —
    // Tailscale can hairpin out of the house and back for no benefit.
    const transports = ([["lan", b.lan], ["ts", b.host]] as const).filter(([, n]) => !!n);
    const hits = await Promise.all(transports.map(async ([t, name]) => {
      const h = cfg.hosts[name!];
      if (!h) throw new Error(`machine ${machine} boot ${os} references unknown host '${name}'`);
      return { t, ok: await probeHost(h) };
    }));
    const hit = hits.find((r) => r.ok) ?? null;     // prefer LAN (listed first)
    const via = hit?.t ?? null;
    return {
      os, host: b.host, reachable: !!hit, via,
      liveHost: hit ? (via === "lan" ? (b.lan ?? b.host) : b.host) : null,
    };
  }));
  const first = probed.find((p) => p.reachable) ?? null;
  return {
    machine,
    live: first?.os ?? null,
    liveHost: first?.liveHost ?? null,
    transport: first?.via ?? null,
    boots: probed.map(({ os, host, reachable, via }) => ({ os, host, reachable, via })),
  };
}

/** Resolve a machine name to its currently-live boot's host entry. Plain host
 *  names pass through unchanged. Used to auto-route exec at a logical name. */
export async function resolveLiveHost(
  cfg: FleetConfig,
  name: string,
  deps: { probe?: (host: Host) => Promise<boolean> } = {},
): Promise<string> {
  if (cfg.hosts[name]) return name;
  const st = await bootState(cfg, name, deps);
  if (!st.liveHost) throw new Error(`machine ${name} is not reachable in any boot (it may be powered off)`);
  return st.liveHost;
}

async function resolveLiveHostOrSelf(
  cfg: FleetConfig,
  name: string,
  probeHost?: (host: Host) => Promise<boolean>,
): Promise<string> {
  if (cfg.hosts[name]) return name;
  if (cfg.routes?.[name]) {
    const route = cfg.routes[name];
    for (const candidate of route.prefer) {
      const host = cfg.hosts[candidate];
      if (!host) throw new Error(`route ${name} references unknown host '${candidate}'`);
      if (await (probeHost ?? probe)(host)) return candidate;
    }
    return name;
  }
  if (cfg.machines?.[name]) return (await bootState(cfg, name, { probe: probeHost })).liveHost ?? name;
  return name;
}

/** How long a preferred transport may stay unanswered before the next one is
 *  probed too. A reachable LAN host answers well inside it; an unreachable one
 *  would otherwise cost its whole probe timeout before the fallback was tried.
 *  `defaults.routeGraceMs` overrides it. */
export const ROUTE_GRACE_MS = 1500;

/** The index of the first transport, in preference order, whose probe succeeds.
 *  Probes still start in order: the next one starts when the previous fails or
 *  has been pending for `graceMs`, so a transport that answers promptly is the
 *  only one probed. Once a probe succeeds, every more preferred one has either
 *  failed or been pending past its grace, so the success is taken at once, and
 *  the earliest success wins if several are known. Returns -1 when none succeed. */
export function pickPreferred(starters: Array<() => Promise<boolean>>, graceMs: number): Promise<number> {
  return new Promise((resolve) => {
    const results: (boolean | undefined)[] = starters.map(() => undefined);
    const timers: ReturnType<typeof setTimeout>[] = [];
    let started = 0;
    let done = false;
    const finish = (index: number) => {
      if (done) return;
      done = true;
      timers.forEach(clearTimeout);
      resolve(index);
    };
    const settle = (i: number, ok: boolean) => {
      results[i] = ok;
      if (done) return;
      const winner = results.findIndex((r) => r === true);
      if (winner >= 0) return finish(winner);
      if (!ok) startNext(i);
      if (started === starters.length && results.every((r) => r === false)) finish(-1);
    };
    const startNext = (after: number) => {
      if (done || after + 1 !== started || started >= starters.length) return;
      const i = started++;
      starters[i]!().then((ok) => settle(i, ok), () => settle(i, false));
      timers.push(setTimeout(() => startNext(i), graceMs));
    };
    if (!starters.length) return finish(-1);
    startNext(-1);
  });
}

/** Resolve logical routes or dual-boot machine names anywhere in a selector.
 *  Independent comma tokens resolve concurrently; a route probes its transports
 *  in order, starting the next early when one is slow (see pickPreferred), and
 *  chooses one BEFORE dispatch. Commands are never retried on another route after
 *  dispatch. */
export async function routeSelector(
  cfg: FleetConfig,
  sel: string,
  deps: { probe?: (host: Host) => Promise<boolean>; graceMs?: number } = {},
): Promise<string> {
  // Some dispatchers (including Windows streams and remote desktop) always
  // open a new connection. Pick an endpoint that answers without a master.
  const probeHost = deps.probe ?? (async (host: Host) => (await probeDetail(host, undefined, { fresh: true })).up);
  const cache = new Map<string, Promise<string>>();
  const resolveToken = (token: string): Promise<string> => {
    const cached = cache.get(token);
    if (cached) return cached;
    const pending = (async () => {
      if (token.startsWith("@") || token === "all" || token === "*" || token.startsWith("dt:") || cfg.hosts[token])
        return token;
      const route = cfg.routes?.[token];
      if (route) {
        const chosen = await pickPreferred(route.prefer.map((name) => () => {
          const host = cfg.hosts[name];
          return host ? probeHost(host) : Promise.resolve(false);
        }), deps.graceMs ?? cfg.defaults?.routeGraceMs ?? ROUTE_GRACE_MS);
        if (chosen >= 0) return route.prefer[chosen]!;
        throw new Error(`route ${token} is not reachable (tried: ${route.prefer.join(", ")})`);
      }
      if (!cfg.machines?.[token]) return token;
      return resolveLiveHost(cfg, token, { probe: probeHost });
    })();
    cache.set(token, pending);
    return pending;
  };
  const tokens = sel.split(",").map((token) => token.trim()).filter(Boolean);
  return (await Promise.all(tokens.map(resolveToken))).join(",");
}

// ── effective configuration (`fleet config`) ─────────────────────────────────

/** One knob as fleet resolves it. A null value means fleet decides at run time
 *  (every host at once, the automatic image format, the first camera, …). */
export interface SettingRow { key: string; value: string | number | null; source: SettingSource; env?: string }
export interface HostConfigView {
  host: string;
  settings: SettingRow[];
  /** Features fleet refuses on this host, and which list refuses each. */
  refused: FeatureRefusal[];
}
export interface FeatureRefusal { feature: HostFeature; source: FeatureSource }
/** The policy file as `fleet config` reports it. */
export interface PolicyView {
  path: string;
  present: boolean;
  /** Why the file fails closed: every gated feature is refused on every host. */
  error?: string;
  /** Absent on Windows, where only the path is reported. */
  protected?: boolean;
  reason?: string;
  /** Policy host keys that name no config host by label, ssh destination or host-key alias. */
  unknownHosts: string[];
}
export interface ConfigView { policy: PolicyView; global: SettingRow[]; hosts: HostConfigView[] }

function featureRefusals(host: Host, cfg: FleetConfig, policy: FleetPolicy | null = activePolicy()): FeatureRefusal[] {
  return HOST_FEATURES.flatMap((feature) => {
    const source = featureRefusal(host, feature, cfg, policy);
    return source ? [{ feature, source }] : [];
  });
}

/** Every effective knob and refused feature, for one selector or every host.
 *  A route name lists its transports. Reads the config only: no network. */
export function configView(
  cfg: FleetConfig, sel?: string, env: Record<string, string | undefined> = process.env,
  policy: FleetPolicy | null = activePolicy(),
): ConfigView {
  const hosts = sel === undefined ? Object.values(cfg.hosts)
    : cfg.routes?.[sel] ? cfg.routes[sel]!.prefer.map((name) => cfg.hosts[name]!)
    : resolveHosts(cfg, sel);
  type Value = string | number | null;
  const layered = (key: string, own: Value | undefined, shared: Value | undefined, builtin: Value): SettingRow =>
    own !== undefined ? { key, value: own, source: "host" }
      : shared !== undefined ? { key, value: shared, source: "defaults" }
      : { key, value: builtin, source: "built-in" };
  const d = cfg.defaults;
  const global = [
    layered("routeGraceMs", undefined, d?.routeGraceMs, ROUTE_GRACE_MS),
    layered("parallel.exec", undefined, d?.parallel?.exec, null),
    layered("parallel.toolSync", undefined, d?.parallel?.toolSync, DEFAULT_TOOL_SYNC_PARALLELISM),
    layered("parallel.toolStatusHosts", undefined, d?.parallel?.toolStatusHosts, TOOL_STATUS_HOST_PARALLELISM),
  ];
  const scalar = (host: Host, key: Knob): SettingRow => ({ key, ...knob(host, key, env, cfg) });
  return {
    policy: policy
      ? {
        path: policy.path, present: true,
        ...(policy.error !== undefined ? { error: policy.error } : {}),
        ...(policy.protection ? { protected: policy.protection.protected, ...(policy.protection.protected ? {} : { reason: policy.protection.reason }) } : {}),
        unknownHosts: (() => {
          const known = new Set(Object.values(cfg.hosts).flatMap(policyHostKeys));
          return Object.keys(policy.hosts).filter((key) => !known.has(key));
        })(),
      }
      : { path: POLICY_PATH, present: false, unknownHosts: [] },
    global,
    hosts: hosts.map((host) => {
      const s = host.settings;
      return {
        host: host.name,
        settings: [
          scalar(host, "execTimeoutS"), scalar(host, "probeTimeoutMs"), scalar(host, "doneGraceMs"),
          ...(host.os === "windows" ? [{ ...scalar(host, "winSessionIdleS"), value: winSessionIdleMs(host, env, cfg) / 1000 }] : []),
          { key: "sshMux", ...sshMux(host, env, cfg) }, scalar(host, "sshPersist"),
          layered("shot.output", s?.shot?.output, d?.shot?.output, null),
          layered("shot.region", s?.shot?.region, d?.shot?.region, null),
          layered("shot.format", s?.shot?.format, d?.shot?.format, null),
          layered("shot.gridStep", s?.shot?.gridStep, d?.shot?.gridStep, 100),
          layered("webcam.device", s?.webcam?.device, d?.webcam?.device, null),
        ],
        refused: featureRefusals(host, cfg, policy),
      };
    }),
  };
}

async function probePort(hostname: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: hostname, port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

export type SwitchPhase = "probe" | "plan" | "trigger" | "reboot" | "wait" | "done";
export interface SwitchProgress { phase: SwitchPhase; detail: string; elapsedMs: number }
/** How the switch is triggered on the live boot. */
export type SwitchPlan =
  | { kind: "command"; command: string; source: string }
  | { kind: "firmware"; label: string; entry: FirmwareEntry; note?: string; warning?: string; command: string };
export interface SwitchResult {
  machine: string; from: string | null; to: string;
  plan: SwitchPlan;
  triggered: ExecResult | null;   // null for a dry run
  wentDown: boolean;              // the source boot stopped answering after the trigger
  arrived: boolean; waitedMs: number;
  landedIn: string | null;        // the boot that answers at the end (null: none)
  progress: SwitchProgress[];
}

/** The switch command configured for target from source: a plain string serves
 *  every source; an object is keyed by source boot. */
export function switchCommandFor(m: Machine, target: string, source: string): string | undefined {
  const entry = m.switch?.[target];
  if (typeof entry === "string") return entry;
  return entry?.[source];
}

/** How long the trigger itself may take. A reboot helper returns within seconds;
 *  anything longer means the command never ran or the session wedged. */
const SWITCH_TRIGGER_MS = 60_000;

async function planSwitch(
  cfg: FleetConfig, machine: string, m: Machine, target: string, live: string, liveHost: Host,
  run: typeof exec,
): Promise<SwitchPlan> {
  const command = switchCommandFor(m, target, live);
  if (command) return { kind: "command", command, source: `machines.${machine}.switch.${target}` };
  const label = m.boots[target]!.firmware;
  if (!label)
    throw new Error(`no way to switch ${machine} from ${live} to ${target}: set machines.${machine}.boots.${target}.firmware `
      + `to its UEFI entry label, or machines.${machine}.switch.${target}.${live} to a command`);
  const os = liveHost.os === "windows" ? "windows" : liveHost.os === "linux" ? "linux" : null;
  if (!os) throw new Error(`${liveHost.name}: firmware switching needs Windows or Linux`);
  const listed = await run(liveHost, firmwareListCommand(os), "auto", { timeoutMs: 30_000 });
  if (!listed.ok)
    throw new Error(`${liveHost.name}: could not read firmware entries (${firmwareListCommand(os)}): ${listed.stderr.trim() || "exit " + listed.code}`);
  const table = parseFirmwareTable(os, listed.stdout);
  const { entry, note } = pickFirmwareEntry(table, label);
  let warning: string | undefined;
  const esps = await run(liveHost, espListCommand(os), "auto", { timeoutMs: 30_000 });
  if (esps.ok) warning = checkEntries({ ...table, entries: [entry] }, parseEspList(os, esps.stdout))[0]?.warning;
  // The plan is returned and printed (`--dry-run --json`), so it holds only the
  // credential-free command; the Linux sudo wrapper is built at trigger time.
  // Reading the password here still lets a dry run catch a broken sudo config.
  if (os === "linux") await sudoPassword(liveHost);
  return { kind: "firmware", label, entry, note, warning, command: bootNextCommand(os, entry, target) };
}

/** Boot a machine into target OS: detect the live boot, trigger the switch on
 *  it, watch the source boot go down, then poll until the target answers.
 *  Every phase is reported through `onProgress` as it happens. */
export async function switchMachine(
  cfg: FleetConfig, machine: string, target: string,
  opts: {
    timeoutMs?: number; intervalMs?: number; wait?: boolean; dryRun?: boolean;
    onProgress?: (p: SwitchProgress) => void;
    deps?: { exec?: typeof exec; probe?: (host: Host, capMs?: number) => Promise<boolean> };
  } = {},
): Promise<SwitchResult> {
  const m = getMachine(cfg, machine);
  if (!m.boots[target]) throw new Error(`machine ${machine} has no boot '${target}' (have: ${Object.keys(m.boots).join(", ")})`);
  // Every boot can be the one that receives the trigger, so each must allow it.
  assertFeature(Object.values(m.boots).flatMap((b) => [b.host, b.lan])
    .flatMap((name) => (name && cfg.hosts[name] ? [cfg.hosts[name]!] : [])), "power", cfg);
  const run = opts.deps?.exec ?? exec;
  const probeHost = opts.deps?.probe ?? probe;
  const timeoutMs = opts.timeoutMs ?? 300_000, intervalMs = opts.intervalMs ?? 5_000;
  const start = Date.now();
  const progress: SwitchProgress[] = [];
  const report = (phase: SwitchPhase, detail: string) => {
    const p = { phase, detail, elapsedMs: Date.now() - start };
    progress.push(p);
    opts.onProgress?.(p);
  };

  report("probe", `probing every boot of ${machine}`);
  const st = await bootState(cfg, machine, { probe: (h) => probeHost(h) });
  if (st.live === target) throw new Error(`${machine} is already in ${target}`);
  if (!st.live || !st.liveHost) throw new Error(`${machine} is not reachable in any boot; power it on before switching`);
  const liveHost = cfg.hosts[st.liveHost]!;
  report("probe", `${machine} is in ${st.live} via ${st.transport} (${st.liveHost})`);

  const plan = await planSwitch(cfg, machine, m, target, st.live, liveHost, run);
  report("plan", plan.kind === "command"
    ? `run ${plan.source} on ${liveHost.name}`
    : `one-time boot firmware entry '${plan.label}' (${plan.entry.id}${plan.entry.path ? ", " + plan.entry.path : ""}) on ${liveHost.name}`);
  if (plan.kind === "firmware" && plan.note) report("plan", plan.note);
  if (plan.kind === "firmware" && plan.warning) report("plan", `warning: entry ${plan.warning}`);
  const pins = opts.deps ? { autoPin: [], blocked: [] } : await unpinnedTargets(cfg, machine, target);
  for (const h of pins.autoPin)
    report("plan", `${h.name} has no key pinned under '${h.hostKeyAlias}'; it will be pinned when ${target} answers`);
  for (const h of pins.blocked)
    report("plan", `warning: ${h.name} has no key pinned under '${h.hostKeyAlias}', so fleet cannot recognise ${target}; `
      + `after it boots run fleet hostkey ${h.name} --pin`);
  const base = { machine, from: st.live, to: target, plan, progress };
  if (opts.dryRun) {
    report("done", "dry run; nothing was changed");
    return { ...base, triggered: null, wentDown: false, arrived: false, waitedMs: 0, landedIn: st.live };
  }

  report("trigger", `sending the switch to ${liveHost.name}`);
  // A new login, not the shared master or the kept-open Windows session: the
  // trigger runs once and cannot be replayed, so its reply must not depend on
  // a long-lived connection's state.
  // A firmware plan on Linux needs root. The wrapper embeds the sudo password,
  // so it exists only here, on its way to ssh stdin, never in the result.
  const trigger = plan.kind === "firmware" && liveHost.os === "linux"
    ? asRoot(plan.command, { password: await sudoPassword(liveHost), host: liveHost.name })
    : plan.command;
  const triggered = await run(liveHost, trigger, "auto", { timeoutMs: SWITCH_TRIGGER_MS, fresh: true });
  // A reboot may cut the link before the reply: 255 is ssh's own failure code.
  const dropped = triggered.code === 255 || triggered.code === 124;
  const said = (triggered.stdout + "\n" + triggered.stderr).trim().split("\n").filter(Boolean).slice(-3).join(" | ");
  if (!triggered.ok && !dropped) {
    report("done", `trigger failed with exit ${triggered.code}; not waiting`);
    throw new Error(`switch trigger on ${liveHost.name} failed (exit ${triggered.code}); ${machine} should still be in ${st.live}`
      + (said ? `: ${said}` : ""));
  }
  report("trigger", triggered.ok
    ? `trigger exit 0${said ? ": " + said : ""}`
    : triggered.code === 124 ? `trigger gave no reply within ${SWITCH_TRIGGER_MS / 1000}s; checking whether ${machine} goes down`
    : `link dropped during the trigger (exit ${triggered.code}); checking whether ${machine} goes down`);
  if (opts.wait === false) {
    report("done", "switch issued; not waiting");
    return { ...base, triggered, wentDown: false, arrived: false, waitedMs: 0, landedIn: null };
  }

  const left = () => timeoutMs - (Date.now() - start);
  // Phase: the source boot must stop answering. If it never does, the trigger
  // did not reboot anything, and waiting for the target would only burn time.
  const downBy = Date.now() + Math.min(120_000, Math.max(0, left()));
  const wentDown = await waitHostState(liveHost, false, downBy, 3000, { probe: probeHost });
  if (!wentDown) {
    const now = await bootState(cfg, machine, { probe: (h) => probeHost(h) });
    report("done", `${liveHost.name} kept answering; no reboot happened`);
    return { ...base, triggered, wentDown, arrived: false, waitedMs: Date.now() - start, landedIn: now.live };
  }
  report("reboot", `${liveHost.name} stopped answering; reboot under way`);
  const want = m.boots[target]!;
  report("wait", `waiting for ${target} on ${want.lan ? `${want.lan} (LAN) or ${want.host} (Tailscale)` : want.host}`);

  let lastDetail = "", lastAt = 0;
  const w = await waitFor(cfg, machine, {
    boot: target, timeoutMs: Math.max(1, left()), intervalMs,
    onTick: (detail) => {
      const now = Date.now();
      if (detail !== lastDetail || now - lastAt >= 30_000) {
        report("wait", `waiting for ${target}: ${detail}`);
        lastDetail = detail; lastAt = now;
      }
    },
  }, { probe: async (h, cap) => {
    const i = pins.autoPin.findIndex((p) => p.name === h.name);
    if (i >= 0) {
      try {
        await hostKey(cfg, h.name, { pin: true });
        pins.autoPin.splice(i, 1);
        report("wait", `pinned ${h.name}'s host key under '${h.hostKeyAlias}'`);
      } catch { /* not up yet, or the wrong boot answered; try again next tick */ }
    }
    return probeHost(h, cap);
  } });
  // The last poll can miss a boot that answers right at the deadline; the
  // machine is where it was sent, so that is an arrival, not a failure.
  const after = w.ok ? null : await bootState(cfg, machine, { probe: (h) => probeHost(h) });
  const arrived = w.ok || after?.live === target;
  const landedIn = arrived ? target : after!.live;
  report("done", arrived ? `${machine} is in ${target}${w.ok ? "" : ` via ${after!.transport} (${after!.liveHost}), answering as the wait ended`}`
    : landedIn ? `${machine} came back in ${landedIn}, not ${target}` : `${machine} answers in no boot yet`);
  return { ...base, triggered, wentDown, arrived, waitedMs: Date.now() - start, landedIn };
}

export interface FirmwareReport {
  machine: string; live: string; host: string;
  order: string[]; esps: EfiPartition[];
  entries: (EntryCheck & { boots: string[] })[];   // boots: machine boots whose firmware label names this entry
  missing: string[];                                // configured labels with no entry
}

/** List a machine's UEFI entries from its live boot, marking which boot each
 *  configured label resolves to and which entries sit off the first EFI
 *  partition. Read-only. */
export async function firmwareEntries(
  cfg: FleetConfig, machine: string, deps: { exec?: typeof exec } = {},
): Promise<FirmwareReport> {
  const m = getMachine(cfg, machine);
  const run = deps.exec ?? exec;
  const st = await bootState(cfg, machine);
  if (!st.live || !st.liveHost) throw new Error(`${machine} is not reachable in any boot`);
  const host = cfg.hosts[st.liveHost]!;
  const os = host.os === "windows" ? "windows" : host.os === "linux" ? "linux" : null;
  if (!os) throw new Error(`${host.name}: firmware entries need Windows or Linux`);
  const [listed, espOut] = await Promise.all([
    run(host, firmwareListCommand(os), "auto", { timeoutMs: 30_000 }),
    run(host, espListCommand(os), "auto", { timeoutMs: 30_000 }),
  ]);
  if (!listed.ok) throw new Error(`${host.name}: ${firmwareListCommand(os)} failed: ${listed.stderr.trim() || "exit " + listed.code}`);
  const table: FirmwareTable = parseFirmwareTable(os, listed.stdout);
  const esps = espOut.ok ? parseEspList(os, espOut.stdout) : [];
  const checked = checkEntries(table, esps);
  const boots = new Map<string, string[]>();
  const missing: string[] = [];
  for (const [bootName, b] of Object.entries(m.boots)) {
    if (!b.firmware) continue;
    try {
      const { entry } = pickFirmwareEntry(table, b.firmware);
      boots.set(entry.id, [...(boots.get(entry.id) ?? []), bootName]);
    } catch { missing.push(`${bootName} ('${b.firmware}')`); }
  }
  return {
    machine, live: st.live, host: host.name, order: table.order, esps,
    entries: checked.map((e) => ({ ...e, boots: boots.get(e.id) ?? [] })), missing,
  };
}

// ── find (locate a machine on the LAN by MAC) ────────────────────────────────
// A boot that comes up on a new DHCP address is invisible to every configured
// host entry. Its NIC's MAC does not change between OSes, so the ARP table
// finds it once the subnet has been touched.

export interface FindHit { ip: string; mac: string }
export interface FindResult {
  query: string; mac?: string; from?: string; hits: FindHit[]; swept: string[];
  stale: { host: string; address: string }[];   // the machine's LAN host entries that point elsewhere
}

export function normalizeMac(mac: string): string {
  return mac.split(/[:-]/).map((p) => p.padStart(2, "0").toLowerCase()).join(":");
}

/** IPv4 → MAC pairs from `arp -an` (macOS), `ip neigh` (Linux) or `arp -a` (Windows). */
export function parseArp(text: string): FindHit[] {
  const hits: FindHit[] = [];
  for (const line of text.split("\n")) {
    const ip = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(line)?.[1];
    const mac = /\b([0-9a-f]{1,2}(?:[:-][0-9a-f]{1,2}){5})\b/i.exec(line)?.[1];
    if (ip && mac && !/^(ff[:-]){5}ff$/i.test(mac)) hits.push({ ip, mac: normalizeMac(mac) });
  }
  return hits;
}

async function readArp(): Promise<FindHit[]> {
  const cmd = process.platform === "linux" ? ["ip", "neigh"] : process.platform === "win32" ? ["arp", "-a"] : ["arp", "-an"];
  const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return parseArp(out);
}

const ipToInt = (ip: string) => ip.split(".").reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
const intToIp = (n: number) => [24, 16, 8, 0].map((b) => (n >>> b) & 255).join(".");

/** Every other address of a private IPv4 network, or null when it is not a
 *  private network or is larger than /22. */
export function subnetAddrs(address: string, bits: number): { cidr: string; addrs: string[] } | null {
  if (!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) || bits < 22 || bits > 30) return null;
  const size = 2 ** (32 - bits);
  const net = (ipToInt(address) & ~(size - 1)) >>> 0;
  const addrs: string[] = [];
  for (let i = 1; i < size - 1; i++) if (net + i !== ipToInt(address)) addrs.push(intToIp(net + i));
  return { cidr: `${intToIp(net)}/${bits}`, addrs };
}

function localSubnets(): { cidr: string; addrs: string[] }[] {
  const nets: { cidr: string; addrs: string[] }[] = [];
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) {
    if (a.family !== "IPv4" || a.internal) continue;
    const bits = a.netmask.split(".").reduce((c, o) => c + Number(o).toString(2).replace(/0/g, "").length, 0);
    const net = subnetAddrs(a.address, bits);
    if (net && !nets.some((n) => n.cidr === net.cidr)) nets.push(net);
  }
  return nets;
}

/** Make the kernel ARP every address: one empty UDP datagram to the discard port each. */
async function touchSubnet(addrs: string[]): Promise<void> {
  const sock = createSocket("udp4");
  await Promise.all(addrs.map((ip) => new Promise<void>((resolve) => sock.send(Buffer.alloc(0), 9, ip, () => resolve()))));
  await Bun.sleep(2000);
  sock.close();
}

/** Where `find` reads ARP from: this controller, or a Linux host on the LAN. */
interface ArpSource { read(): Promise<FindHit[]>; subnets(): Promise<{ cidr: string; addrs: string[] }[]>; sweep(addrs: string[]): Promise<void> }

function localArp(): ArpSource {
  return { read: readArp, subnets: async () => localSubnets(), sweep: touchSubnet };
}

function remoteArp(h: Host, run: typeof exec): ArpSource {
  if (h.os !== "linux") throw new Error(`fleet find --from needs a Linux host (${h.name} is ${h.os})`);
  const must = async (cmd: string) => {
    const r = await run(h, cmd, "auto", { timeoutMs: 30_000 });
    if (!r.ok) throw new Error(`${h.name}: ${r.stderr.trim() || "exit " + r.code}`);
    return r.stdout;
  };
  return {
    read: async () => parseArp(await must("ip neigh")),
    subnets: async () => {
      const out = await must("ip -4 -o addr show scope global");
      const nets: { cidr: string; addrs: string[] }[] = [];
      for (const line of out.split("\n")) {
        const m = /^\d+:\s+(\S+)\s+inet\s+(\d+\.\d+\.\d+\.\d+)\/(\d+)/.exec(line);
        if (!m || /^(docker|br-|veth|virbr|tailscale|zt|wg)/.test(m[1]!)) continue;
        const net = subnetAddrs(m[2]!, Number(m[3]));
        if (net && !nets.some((n) => n.cidr === net.cidr)) nets.push(net);
      }
      return nets;
    },
    sweep: async (addrs) => { await must(`for ip in ${addrs.join(" ")}; do ping -c1 -W1 "$ip" >/dev/null 2>&1 & done; wait`); },
  };
}

/** Find a machine (by name, its configured MAC, or a raw MAC) in the ARP table,
 *  sweeping the local subnets when it is not there yet. */
export async function findHost(
  cfg: FleetConfig, query: string, opts: { from?: string; deps?: { exec?: typeof exec } } = {},
): Promise<FindResult> {
  let from: string | undefined;
  if (opts.from) {
    const hosts = resolveHosts(cfg, await routeSelector(cfg, opts.from));
    if (hosts.length !== 1) throw new Error(`--from needs exactly one host (got ${hosts.length})`);
    from = hosts[0]!.name;
  }
  const src = from ? remoteArp(cfg.hosts[from]!, opts.deps?.exec ?? exec) : localArp();
  let mac: string | undefined;
  let machine: string | undefined;
  if (/^([0-9a-f]{1,2}[:-]){5}[0-9a-f]{1,2}$/i.test(query)) mac = normalizeMac(query);
  else {
    machine = cfg.machines?.[query] ? query
      : Object.entries(cfg.machines ?? {}).find(([, m]) => Object.values(m.boots).some((b) => b.host === query || b.lan === query))?.[0];
    const configured = machine ? cfg.machines![machine]!.mac : undefined;
    if (!configured)
      throw new Error(machine ? `set machines.${machine}.mac to its NIC's MAC address to find it`
        : `'${query}' is not a MAC address or a machine with a configured mac`);
    mac = normalizeMac(configured);
  }
  const table = await src.read();
  let hits = table.filter((h) => h.mac === mac);
  const swept: string[] = [];
  if (!hits.length) {
    for (const net of await src.subnets()) { swept.push(net.cidr); await src.sweep(net.addrs); }
    const after = await src.read();
    if (!from && !table.length && !after.length)
      throw new Error("this controller's ARP table reads empty (recent macOS hides it); run the lookup from a Linux host on the LAN with --from <host>");
    hits = after.filter((h) => h.mac === mac);
  }
  const stale: { host: string; address: string }[] = [];
  if (machine && hits.length) {
    const lan = Object.values(cfg.machines![machine]!.boots).map((b) => b.lan).filter((n): n is string => !!n);
    for (const name of lan) {
      const eff = await sshEffective(cfg.hosts[name]!);
      const addr = eff?.hostname ?? "";
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(addr) && !hits.some((h) => h.ip === addr)) stale.push({ host: name, address: addr });
    }
  }
  return { query, mac, from, hits: [...new Map(hits.map((h) => [h.ip, h])).values()], swept, stale };
}

// ── wait (poll until a condition holds; macOS has no `timeout`) ────────────────
export interface WaitResult { ok: boolean; elapsedMs: number; attempts: number; lastDetail: string; }
export interface WaitCond {
  ssh?: boolean; port?: number; http?: string; status?: number; boot?: string;
  timeoutMs?: number; intervalMs?: number; onTick?: (detail: string, ms: number) => void;
}

/** Per-attempt cap for the ssh probes inside `waitFor`; matches waitHostState's attempts. */
export const WAIT_PROBE_ATTEMPT_MS = 4000;

async function probeOnce(
  cfg: FleetConfig,
  target: string,
  c: WaitCond,
  remainingMs: number,
  probeHost: typeof probe = probe,
  portAddrs: Map<string, string> = new Map(),
): Promise<{ ok: boolean; detail: string }> {
  const deadlineAt = Date.now() + remainingMs;
  const timeLeft = () => Math.max(1, deadlineAt - Date.now());
  // One attempt gets the usual probe cap, not the whole wait: a host that drops SYNs while it reboots
  // would otherwise hold the first attempt (ssh ConnectTimeout = the remaining wait) until the deadline,
  // and a boot that came up meanwhile was reported as a timeout.
  const boundedProbe = (host: Host) => probeHost(host, Math.min(WAIT_PROBE_ATTEMPT_MS, timeLeft()));
  if (c.boot) {
    const st = await bootState(cfg, target, { probe: boundedProbe });
    return { ok: st.live === c.boot, detail: `live=${st.live ?? "off"}` };
  }
  if (c.http) {
    try {
      const res = await fetch(c.http, {
        redirect: "manual",
        signal: AbortSignal.timeout(Math.min(8000, timeLeft())),
      });
      return { ok: res.status === (c.status ?? 200), detail: `http ${res.status}` };
    } catch { return { ok: false, detail: "http err" }; }
  }
  if (c.port != null) {
    const name = await resolveLiveHostOrSelf(cfg, target, boundedProbe);
    if (!cfg.hosts[name] && (cfg.routes?.[target] || cfg.machines?.[target]))
      return { ok: false, detail: "no reachable transport" };
    // A host's ssh field is often an ssh_config alias that DNS cannot resolve;
    // ssh -G names the address ssh itself would dial. The detail names it, so a
    // service bound to another interface (a Tailscale-only listener) reads as
    // such: pass that address as the target instead. One lookup per wait:
    // ssh -G is a process, and the answer does not change between polls.
    const h = cfg.hosts[name];
    let addr = portAddrs.get(name);
    if (!addr) portAddrs.set(name, addr = h ? ((await sshEffective(h))?.hostname || h.ssh) : target);
    const open = await probePort(addr, c.port, timeLeft());
    return { ok: open, detail: `${addr}:${c.port} ${open ? "open" : "closed"}` };
  }
  const name = await resolveLiveHostOrSelf(cfg, target, boundedProbe);
  const h = cfg.hosts[name];
  if (!h) return { ok: false, detail: "no host" };
  const up = await boundedProbe(h);
  return { ok: up, detail: up ? "ssh up" : "ssh down" };
}

export async function waitFor(
  cfg: FleetConfig, target: string, c: WaitCond, deps: { probe?: typeof probe } = {},
): Promise<WaitResult> {
  const timeoutMs = c.timeoutMs ?? 120_000, intervalMs = c.intervalMs ?? 3_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(intervalMs) || intervalMs <= 0)
    throw new Error("wait timeout and interval must be finite positive numbers");
  if (c.boot && !getMachine(cfg, target).boots[c.boot]) throw new Error(`machine ${target} has no boot '${c.boot}'`);
  if (!c.http && c.port == null && !cfg.hosts[target] && !cfg.routes?.[target] && !cfg.machines?.[target])
    throw new Error(`unknown host, route, or machine: ${target}`);
  const start = Date.now(); let attempts = 0, lastDetail = "";
  const portAddrs = new Map<string, string>();
  while (Date.now() - start < timeoutMs) {
    attempts++;
    const remaining = Math.max(1, timeoutMs - (Date.now() - start));
    const { ok, detail } = await probeOnce(cfg, target, c, remaining, deps.probe, portAddrs);
    lastDetail = detail;
    const elapsed = Date.now() - start;
    c.onTick?.(detail, elapsed);
    if (ok) return { ok: true, elapsedMs: elapsed, attempts, lastDetail };
    await Bun.sleep(Math.min(intervalMs, Math.max(0, timeoutMs - (Date.now() - start))));
  }
  return { ok: false, elapsedMs: Date.now() - start, attempts, lastDetail };
}

// ── image delivery (pull + optional local webp transcode) ─────────────────────
let _cwebp: string | null | undefined;
/** Locate cwebp on the local machine (cached). null if not installed. */
async function findCwebp(): Promise<string | null> {
  if (_cwebp !== undefined) return _cwebp;
  const proc = Bun.spawn(["bash", "-lc", "command -v cwebp"], { stdout: "pipe", stderr: "ignore" });
  const out = (await new Response(proc.stdout).text()).trim();
  await proc.exited;
  return (_cwebp = out || null);
}
/** What extension new screenshots default to: the host's shot.format setting,
 *  else webp when cwebp is available. A png never goes through cwebp. */
export async function preferredImageExt(host?: Pick<Host, "settings">, cfg?: FleetConfig | null): Promise<"webp" | "png"> {
  return captureSetting(host, "format", cfg) ?? ((await findCwebp()) ? "webp" : "png");
}
/** Pull a remote image to `finalOut`. If finalOut is .webp and cwebp exists,
 *  transcode locally (lossless — crisp UI text, smaller than PNG); otherwise
 *  fall back to .png. Returns the ExecResult of the pull and the actual path. */
export async function validateImageArtifact(path: string): Promise<void> {
  const file = Bun.file(path);
  if (!await file.exists()) throw new Error(`capture produced no local image: ${path}`);
  const header = Buffer.from(await file.slice(0, 32).arrayBuffer());
  if (header.length < 24) throw new Error(`capture produced an empty or truncated image: ${path}`);
  const png = header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (png) {
    const tail = Buffer.from(await file.slice(-12).arrayBuffer());
    if (header.toString("ascii", 12, 16) === "IHDR" && header.readUInt32BE(16) > 0 && header.readUInt32BE(20) > 0 &&
        tail.equals(Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]))) return;
  } else if (header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP" &&
             header.readUInt32LE(4) + 8 === file.size) return;
  throw new Error(`capture produced an invalid or incomplete PNG/WebP image: ${path}`);
}

export async function deliverImage(
  host: Host, remotePath: string, finalOut: string,
  deps: { pull?: typeof scpPull } = {},
): Promise<{ result: ExecResult; path: string }> {
  const remote = host.os === "windows" ? remotePath.replace(/\\/g, "/") : remotePath;
  const wantWebp = /\.webp$/i.test(finalOut);
  const cwebp = wantWebp ? await findCwebp() : null;

  const path = wantWebp && !cwebp ? finalOut.replace(/\.webp$/i, ".png") : finalOut;
  const parent = dirname(resolve(path));
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, ".fleet-image-"));
  try {
    const png = join(staging, "capture.png");
    const pull = await (deps.pull ?? scpPull)(host, remote, png);
    if (!pull.ok) return { result: pull, path };
    await validateImageArtifact(png);
    let candidate = png;
    if (wantWebp && cwebp) {
      candidate = join(staging, "capture.webp");
      // -z 0 is lossless at the fastest effort: about 13x faster than -lossless
      // on a 3640x1920 desktop (0.17 s vs 2.2 s) for a file about 24% larger.
      const proc = Bun.spawn([cwebp, "-z", "0", "-quiet", png, "-o", candidate], { stdout: "ignore", stderr: "pipe" });
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      if (code !== 0) return { result: { ...pull, ok: false, code, stderr: `cwebp failed: ${stderr}` }, path };
      await validateImageArtifact(candidate);
    }
    // A capture shows whatever was on screen: only you may read it, whether it
    // is the scp'd PNG, the WebP transcode or the PNG fallback.
    await chmod(candidate, 0o600);
    await rename(candidate, resolve(path));
    return { result: pull, path };
  } catch (error) {
    return { result: { host: host.name, ok: false, code: 1, stdout: "",
      stderr: error instanceof Error ? error.message : String(error) }, path };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export interface GridOptions {
  /** Labeled major gridline spacing, in image pixels (default 100). */
  step?: number;
  /** Unlabeled tick spacing along the edges and major lines (default step/4). */
  minorStep?: number;
  /** Bottom status strip stating the coordinate frame the labels are in. */
  caption?: string;
  /** Top warning strip — used when something can eat input (a modal, a popup). */
  banner?: string;
  /** Crosshair at the point a click with these coordinates would land on. */
  probe?: { x: number; y: number; label?: string };
  /** Draw "x,y" labels at interior major crossings, not just at the edges. */
  crossLabels?: boolean;
}

/** Overlay a labeled pixel-coordinate grid on a local image (in place) so an
 *  agent can read off x,y before a cua click.
 *
 *  Labels are RAW IMAGE PIXELS on purpose — do NOT add a HiDPI/logical scale.
 *  cua-driver records a per-pid resize ratio whenever a window capture is
 *  downscaled to `max_image_dimension` (`set_ratio(pid, original_w / output_w)`)
 *  and multiplies every incoming pixel `x,y` by it, so coordinates read off the
 *  returned PNG are exactly what `click` wants. A scale transform here would
 *  double-apply that correction. (`shot --grid` is view-only.)
 *
 *  The ratio is keyed by PID ALONE and is replaced by the next capture of ANY
 *  window of that pid — so whatever capture the coordinates were read off must
 *  be the last one taken before the click. `cuAct` guarantees that ordering;
 *  a hand-rolled sequence of raw `fleet cu` calls does not.
 *
 *  Font path list covers macOS/Linux/Windows; label boxes are sized from real
 *  glyph metrics so the fallback bitmap font still fits. Line and label colours
 *  are chosen per segment from the underlying luminance, because a fixed palette
 *  disappears against saturated artwork.
 *  Best-effort: needs python3 + Pillow locally; returns false if unavailable. */
export async function overlayGrid(imagePath: string, opts: number | GridOptions = {}): Promise<boolean> {
  const o: GridOptions = typeof opts === "number" ? { step: opts } : (opts ?? {});
  let step = o.step ?? 100;
  if (!Number.isFinite(step) || step <= 0) step = 100;   // guard: range(…, 0) throws
  let minor = o.minorStep ?? Math.round(step / 4);
  if (!Number.isFinite(minor) || minor <= 0 || minor >= step) minor = Math.max(1, Math.round(step / 4));
  const spec = JSON.stringify({
    step, minor,
    caption: o.caption ?? "",
    banner: o.banner ?? "",
    probe: o.probe && Number.isFinite(o.probe.x) && Number.isFinite(o.probe.y)
      ? { x: Math.round(o.probe.x), y: Math.round(o.probe.y), label: o.probe.label ?? "" }
      : null,
    cross: o.crossLabels !== false,
  });
  const py = `
import json, sys
from PIL import Image, ImageDraw, ImageFont
path = sys.argv[1]
o = json.loads(sys.argv[2])
step, minor = int(o["step"]), int(o["minor"])
im = Image.open(path).convert("RGB")
w, h = im.size
src = im.load()
ov = Image.new("RGBA", im.size, (0, 0, 0, 0))
d = ImageDraw.Draw(ov)
# first available monospace across macOS / Linux / Windows (falls back to PIL's
# tiny bitmap font only if none exist — then label boxes still fit, see measure())
font = None
tiny = None
for cand in ("/System/Library/Fonts/Menlo.ttc",
             "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
             "/usr/share/fonts/TTF/DejaVuSansMono.ttf",
             "/Library/Fonts/Arial.ttf",
             "C:\\\\Windows\\\\Fonts\\\\consola.ttf"):
    try:
        font = ImageFont.truetype(cand, 12)
        tiny = ImageFont.truetype(cand, 10)
        break
    except Exception:
        pass
if font is None:
    font = ImageFont.load_default()
if tiny is None:
    tiny = font

def measure(s, f):
    l, t, r, b = f.getbbox(s)
    return r - l, b - t

def lum(x, y):
    x = 0 if x < 0 else (w - 1 if x >= w else x)
    y = 0 if y < 0 else (h - 1 if y >= h else y)
    p = src[x, y]
    return 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]

def lum_line(x0, y0, x1, y1, n=9):
    t = 0.0
    for i in range(n):
        f = i / (n - 1) if n > 1 else 0.0
        t += lum(int(x0 + (x1 - x0) * f), int(y0 + (y1 - y0) * f))
    return t / n

def lum_box(x0, y0, x1, y1):
    t, n = 0.0, 0
    sx = max(1, (x1 - x0) // 4)
    sy = max(1, (y1 - y0) // 3)
    for x in range(int(x0), int(x1) + 1, sx):
        for y in range(int(y0), int(y1) + 1, sy):
            t += lum(x, y); n += 1
    return t / n if n else 0.0

# ── gridlines, coloured per segment against what is underneath ───────────────
def seg(x0, y0, x1, y1):
    bright = lum_line(x0, y0, x1, y1) > 140
    under = (255, 255, 255, 130) if bright else (0, 0, 0, 150)
    over = (0, 0, 0, 205) if bright else (95, 210, 255, 215)
    d.line([(x0, y0), (x1, y1)], fill=under, width=3)
    d.line([(x0, y0), (x1, y1)], fill=over, width=1)

for x in range(0, w, step):
    for y0 in range(0, h, step):
        seg(x, y0, x, min(y0 + step, h - 1))
for y in range(0, h, step):
    for x0 in range(0, w, step):
        seg(x0, y, min(x0 + step, w - 1), y)

# ── minor ticks: unlabeled, for sub-cell aim on ~30px toolbar icons ──────────
def tick(x0, y0, x1, y1):
    bright = lum_line(x0, y0, x1, y1, 3) > 140
    d.line([(x0, y0), (x1, y1)], fill=(0, 0, 0, 165) if bright else (255, 255, 255, 165), width=1)

for x in range(0, w, minor):
    if x % step == 0:
        continue
    tick(x, 0, x, 6); tick(x, h - 7, x, h - 1)
    for gy in range(0, h, step):
        tick(x, gy - 3, x, gy + 3)
for y in range(0, h, minor):
    if y % step == 0:
        continue
    tick(0, y, 6, y); tick(w - 7, y, w - 1, y)
    for gx in range(0, w, step):
        tick(gx - 3, y, gx + 3, y)

# ── labels: opaque plate + luminance-picked ink, so saturated art stays legible
def tag(x, y, s, f=font, alpha=235):
    tw, th = measure(s, f)
    x = max(1, min(int(x), w - tw - 4))
    y = max(1, min(int(y), h - th - 4))
    bright = lum_box(x - 1, y - 1, x + tw + 2, y + th + 2) > 140
    ink = (255, 255, 255, 255) if bright else (150, 255, 150, 255)
    edge = (255, 255, 255, 190) if bright else (0, 0, 0, 230)
    d.rectangle([x - 2, y - 2, x + tw + 3, y + th + 3], fill=(0, 0, 0, alpha), outline=edge)
    d.text((x, y), s, fill=ink, font=f)
    return tw, th

banner = o.get("banner") or ""
caption = o.get("caption") or ""
top_pad = 24 if banner else 0
bot_pad = 22 if caption else 0

# label every gridline near both edges so a coordinate is always close to a click
for x in range(0, w, step):
    tag(x + 3, top_pad + 2, str(x))
    tag(x + 3, h - bot_pad - 17, str(x))
for y in range(step, h, step):
    s = str(y)
    tw, _ = measure(s, font)
    tag(3, y + 2, s)
    tag(w - tw - 5, y + 2, s)

# interior crossings: "x,y" at every other major, so the centre of a big capture
# does not require tracing a line back to an edge
if o.get("cross"):
    cx_step, cy_step = step * 2, step * 2
    for x in range(cx_step, w, cx_step):
        for y in range(cy_step, h, cy_step):
            if y < top_pad + 20 or y > h - bot_pad - 20:
                continue
            tag(x + 4, y + 4, "%d,%d" % (x, y), tiny, 205)

probe = o.get("probe")
if probe:
    cx, cy = int(probe["x"]), int(probe["y"])
    for r, col, wd in ((0, (0, 0, 0, 220), 4), (0, (255, 60, 220, 255), 2)):
        d.line([(cx - 20, cy), (cx - 5, cy)], fill=col, width=wd)
        d.line([(cx + 5, cy), (cx + 20, cy)], fill=col, width=wd)
        d.line([(cx, cy - 20), (cx, cy - 5)], fill=col, width=wd)
        d.line([(cx, cy + 5), (cx, cy + 20)], fill=col, width=wd)
    d.ellipse([cx - 11, cy - 11, cx + 11, cy + 11], outline=(0, 0, 0, 220), width=4)
    d.ellipse([cx - 11, cy - 11, cx + 11, cy + 11], outline=(255, 60, 220, 255), width=2)
    tag(cx + 16, cy + 16, probe.get("label") or ("click -> %d,%d" % (cx, cy)))

# ── strips last, so nothing is drawn over the warning ────────────────────────
if banner:
    d.rectangle([0, 0, w, top_pad - 1], fill=(150, 20, 20, 240))
    d.text((6, 5), banner[:220], fill=(255, 255, 255, 255), font=font)
if caption:
    d.rectangle([0, h - bot_pad, w, h], fill=(16, 16, 20, 240))
    d.text((6, h - bot_pad + 4), caption[:260], fill=(190, 230, 255, 255), font=font)

Image.alpha_composite(im.convert("RGBA"), ov).convert("RGB").save(path)
`;
  const proc = Bun.spawn(["python3", "-c", py, imagePath, spec], { stdout: "ignore", stderr: "pipe" });
  if (await proc.exited === 0) return true;
  return false;
}

// ── screenshot (capture the remote desktop, pull the PNG back) ────────────────
/** Per-OS command that captures the screen to a temp file and prints the path
 *  as its last stdout line. Best-effort on Linux (needs grim/scrot/imagemagick
 *  + a reachable display). Windows/mac capture the active interactive session. */
/** What to capture: the whole desktop (no target), or one rectangle of the
 *  layout. `output` is set when the rectangle is a whole monitor, so Wayland can
 *  capture that output natively. Windows resolves its screens inside the user's
 *  session, so it takes the raw selector and region fractions instead. */
export interface CaptureTarget {
  rect?: Rect; scale?: number; output?: string; wholeOutput?: boolean;
  winOutput?: string; winRegion?: [number, number, number, number];
  /** Windows: switch sleeping monitors on before the capture (they stay on). */
  winWake?: boolean;
  macDisplay?: number;
  /** Wayland outputs that are powered off: turned on for the capture, then off again. */
  wake?: { source: MonitorSource; outputs: string[] };
}

/** How long a Linux capture may take. grim waits for a frame, and a compositor
 *  renders none for an output that is off, so an unbounded grim hangs. */
const LINUX_CAPTURE_TIMEOUT_S = 20;

/** PowerShell lines that declare per-monitor DPI awareness, so screen bounds
 *  come in physical pixels. Windows PowerShell is not DPI aware: under display
 *  scaling Windows reports it a shrunken screen. Reflection.Emit binds user32
 *  without the csc compile that Add-Type -MemberDefinition costs. */
export const PS_DPI_AWARE = [
  `try {`,
  `  $tb=[Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly((New-Object Reflection.AssemblyName 'FleetDpi'),'Run').DefineDynamicModule('FleetDpi').DefineType('FleetDpi','Public,Class')`,
  `  $pinvoke={ param($name,$types) [void]$tb.DefinePInvokeMethod($name,'user32.dll','Public,Static,PinvokeImpl',[Reflection.CallingConventions]::Standard,[bool],$types,[Runtime.InteropServices.CallingConvention]::Winapi,[Runtime.InteropServices.CharSet]::Auto) }`,
  `  & $pinvoke 'SetProcessDpiAwarenessContext' ([Type[]]@([IntPtr])); & $pinvoke 'SetProcessDPIAware' $null`,
  `  $dpi=$tb.CreateType(); $aware=$false`,
  `  try { $aware=$dpi::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch {}`,
  `  if (-not $aware) { [void]$dpi::SetProcessDPIAware() }`,
  `} catch {}`,
];

export function captureCmd(os: Host["os"], target: CaptureTarget = {}): { cmd: string; shell: Shell } {
  const hidden = psHiddenLaunch("$psexe", "$psarg");
  if (os === "windows") return { shell: "powershell", cmd: [
    // sshd runs in session 0 (no desktop), so a direct CopyFromScreen captures a
    // blank virtual screen. Run the grab inside the logged-in user's interactive
    // session via a one-shot scheduled task (/IT), then collect the file.
    `$ErrorActionPreference='Stop'`,
    `$out = Join-Path $env:TEMP ('fleet_shot_' + [guid]::NewGuid().ToString('N') + '.png')`,
    `$ps1 = [System.IO.Path]::ChangeExtension($out,'ps1')`,
    `$script = @'`,
    `$ErrorActionPreference='Stop'`,
    `$out=[IO.Path]::ChangeExtension($MyInvocation.MyCommand.Path,'png')`,
    `$code=0; $bmp=$null; $g=$null`,
    `$fleetOutput='${psEsc(target.winOutput ?? "")}'; $fleetRegion='${target.winRegion ? target.winRegion.join(",") : ""}'; $fleetWake=$${target.winWake ? "true" : "false"}`,
    `try {`,
    // Without DPI awareness, CopyFromScreen copies only the top-left part of
    // a scaled screen.
    ...PS_DPI_AWARE.map((line) => `  ${line}`),
    // --wake: Windows captures fine with the monitors asleep, so this is for the
    // person in front of them. Broadcast monitor power-on, nudge the mouse one
    // pixel and back (real input resets the idle timer), and ask for the display.
    `  if ($fleetWake) {`,
    `    try {`,
    `      $wb=[Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly((New-Object Reflection.AssemblyName 'FleetWake'),'Run').DefineDynamicModule('FleetWake').DefineType('FleetWake','Public,Class')`,
    `      $def={ param($dll,$name,$ret,$types) [void]$wb.DefinePInvokeMethod($name,$dll,'Public,Static,PinvokeImpl',[Reflection.CallingConventions]::Standard,$ret,$types,[Runtime.InteropServices.CallingConvention]::Winapi,[Runtime.InteropServices.CharSet]::Auto) }`,
    `      & $def 'user32.dll' 'SendMessageTimeoutW' ([IntPtr]) ([Type[]]@([IntPtr],[uint32],[IntPtr],[IntPtr],[uint32],[uint32],[IntPtr]))`,
    `      & $def 'user32.dll' 'mouse_event' ([void]) ([Type[]]@([uint32],[int],[int],[uint32],[IntPtr]))`,
    `      & $def 'kernel32.dll' 'SetThreadExecutionState' ([uint32]) ([Type[]]@([uint32]))`,
    `      $wk=$wb.CreateType()`,
    `      [void]$wk::SendMessageTimeoutW([IntPtr]0xffff,0x0112,[IntPtr]0xF170,[IntPtr](-1),2,2000,[IntPtr]::Zero)`,
    `      $wk::mouse_event(1,1,0,0,[IntPtr]::Zero); Start-Sleep -Milliseconds 80; $wk::mouse_event(1,-1,0,0,[IntPtr]::Zero)`,
    `      [void]$wk::SetThreadExecutionState(2)`,
    `      Start-Sleep -Milliseconds 1500`,
    `    } catch {}`,
    `  }`,
    `  Add-Type -AssemblyName System.Windows.Forms,System.Drawing`,
    `  $vs=[System.Windows.Forms.SystemInformation]::VirtualScreen`,
    `  $r=New-Object System.Drawing.Rectangle($vs.X,$vs.Y,$vs.Width,$vs.Height)`,
    // Screens are only visible from inside the user's session, so --output
    // resolves here: main, a 1-based index, or a device name (DISPLAY2).
    `  if ($fleetOutput) {`,
    `    $all=@([System.Windows.Forms.Screen]::AllScreens)`,
    `    $s = if ($fleetOutput -eq 'main' -or $fleetOutput -eq 'primary') { $all | Where-Object Primary | Select-Object -First 1 }`,
    `      elseif ($fleetOutput -match '^\\d+$') { if ([int]$fleetOutput -ge 1 -and [int]$fleetOutput -le $all.Count) { $all[[int]$fleetOutput - 1] } }`,
    `      else { $all | Where-Object { $_.DeviceName -ieq $fleetOutput -or $_.DeviceName -ieq ('\\\\.\\' + $fleetOutput) } | Select-Object -First 1 }`,
    `    if (-not $s) { throw ("no monitor '" + $fleetOutput + "' (have: " + ((@(for ($i = 0; $i -lt $all.Count; $i++) { [string]($i + 1) + ':' + $all[$i].DeviceName.TrimStart('\\.') + $(if ($all[$i].Primary) { ' (main)' } else { '' }) })) -join ', ') + ")") }`,
    `    $r=$s.Bounds`,
    `  }`,
    `  if ($fleetRegion) {`,
    `    $f=@($fleetRegion.Split(',') | ForEach-Object { [double]$_ })`,
    `    $x=[int][math]::Round($r.X + $f[0] * $r.Width); $y=[int][math]::Round($r.Y + $f[1] * $r.Height)`,
    `    $x2=[int][math]::Round($r.X + ($f[0] + $f[2]) * $r.Width); $y2=[int][math]::Round($r.Y + ($f[1] + $f[3]) * $r.Height)`,
    `    $r=New-Object System.Drawing.Rectangle($x,$y,($x2 - $x),($y2 - $y))`,
    `  }`,
    `  $bmp=New-Object System.Drawing.Bitmap($r.Width,$r.Height)`,
    `  $g=[System.Drawing.Graphics]::FromImage($bmp)`,
    `  $g.CopyFromScreen($r.Location,[System.Drawing.Point]::Empty,$r.Size)`,
    `  $bmp.Save($out,[System.Drawing.Imaging.ImageFormat]::Png)`,
    `} catch { $code=1; [IO.File]::WriteAllText("$out.error",[string]$_) }`,
    `finally { if($g){$g.Dispose()}; if($bmp){$bmp.Dispose()} }`,
    `[IO.File]::WriteAllText("$out.done",[string]$code)`,
    `exit $code`,
    `'@`,
    `Set-Content -LiteralPath $ps1 -Value $script -Encoding UTF8`,
    `$tn = 'fleet_shot_' + [guid]::NewGuid().ToString('N')`,
    `$created=$false; $captured=$false`,
    `try {`,
    `$psexe=(Get-Process -Id $PID).Path`,
    `$psarg='-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $ps1 + '"'`,
    // The Task Scheduler COM API registers, starts and deletes the task in
    // milliseconds. The ScheduledTasks cmdlets load a CIM module first, and
    // Stop-ScheduledTask waits on a task that has already finished.
    `$svc=New-Object -ComObject Schedule.Service; $svc.Connect(); $root=$svc.GetFolder('\\')`,
    `$def=$svc.NewTask(0)`,
    `$def.Settings.DisallowStartIfOnBatteries=$false; $def.Settings.StopIfGoingOnBatteries=$false`,
    `$act=$def.Actions.Create(0); $act.Path=${hidden.exe}; $act.Arguments=${hidden.args}`,
    // 6 = create or update; 3 = run in the user's interactive session.
    `$task=$root.RegisterTaskDefinition($tn,$def,6,$env:USERNAME,$null,3); $created=$true`,
    `[void]$task.Run($null)`,
    `$deadline=(Get-Date).AddSeconds(12)`,
    `while(-not (Test-Path -LiteralPath "$out.done") -and (Get-Date) -lt $deadline){ Start-Sleep -Milliseconds 50 }`,
    `$taskResult=$task.LastTaskResult`,
    `if(-not (Test-Path -LiteralPath "$out.done")){throw "capture task did not finish (task result $taskResult); is a user logged in interactively?"}`,
    `$captureCode=[IO.File]::ReadAllText("$out.done").Trim()`,
    `if($captureCode -ne '0'){ $detail=Get-Content -LiteralPath "$out.error" -Raw -ErrorAction SilentlyContinue; throw "capture task failed (exit $captureCode; task result $taskResult): $detail" }`,
    `if(-not (Test-Path -LiteralPath $out) -or (Get-Item -LiteralPath $out).Length -le 0){throw "capture task completed without a nonempty image (task result $taskResult)"}`,
    `$captured=$true`,
    `Write-Output $out`,
    `exit 0`,
    `} catch { Write-Error $_ -ErrorAction Continue; exit 4 } finally {`,
    `  if($created){ if(-not $captured){ try { $task.Stop(0) } catch {} }; try { $root.DeleteTask($tn,0) } catch {} }`,
    `  Remove-Item -LiteralPath $ps1,"$out.done","$out.error" -Force -ErrorAction SilentlyContinue`,
    `  if(-not $captured){Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue}`,
    `}`,
  ].join("\n") };
  if (os === "mac") {
    const r = target.rect;
    const which = target.macDisplay && target.wholeOutput ? `-D ${target.macDisplay} `
      : r ? `-R ${r.x},${r.y},${r.width},${r.height} ` : "";
    return { shell: "bash", cmd: [
      `set -e`,
      SHOT_DIR_SH,
      `trap '[ "$?" = 0 ] || rm -rf -- "$fleet_shot_dir"' EXIT`,
      `screencapture -x ${which}"$p"; [ -s "$p" ]; echo "$p"`,
    ].join("\n") };
  }
  const r = target.rect;
  const out = target.output && /^[A-Za-z0-9._-]+$/.test(target.output) ? target.output : undefined;
  const grim = !r ? `grim "$p"`
    : target.wholeOutput && out ? `grim -o '${out}' "$p"`
    : `grim -s ${target.scale ?? 1} -g '${r.x},${r.y} ${r.width}x${r.height}' "$p"`;
  const x11 = r
    ? [`elif command -v import >/dev/null 2>&1; then DISPLAY="\${DISPLAY:-:0}" import -window root -crop ${r.width}x${r.height}+${r.x}+${r.y} +repage "$p"`,
       `elif command -v scrot >/dev/null 2>&1; then scrot -a ${r.x},${r.y},${r.width},${r.height} "$p"`]
    : [`elif command -v scrot >/dev/null 2>&1; then scrot "$p"`,
       `elif command -v import >/dev/null 2>&1; then DISPLAY="\${DISPLAY:-:0}" import -window root "$p"`];
  // Outputs that were off are switched on for the capture and off again on
  // exit, so the capture leaves the power state as it found it.
  const names = (target.wake?.outputs ?? []).filter((n) => /^[A-Za-z0-9._-]+$/.test(n));
  const power = (state: "on" | "off") => names.map((n) => target.wake!.source === "sway"
    ? `swaymsg output '${n}' power ${state} >/dev/null`
    // Hyprland 0.56 reads dispatch arguments as Lua; older releases take the classic form.
    : `{ hyprctl dispatch dpms ${state} '${n}' >/dev/null 2>&1 || hyprctl dispatch 'hl.dsp.dpms({ action = "${state}", monitor = "${n}" })' >/dev/null; }`).join("; ");
  // A failed capture removes its private directory; a good one leaves it for
  // the pull, after which rmCmd removes the file and the directory.
  const onExit = [`rc=$?; [ "$rc" = 0 ] || rm -rf -- "$fleet_shot_dir"`, ...(names.length ? [power("off")] : [])].join("; ");
  return { shell: "bash", cmd: [
    GRAPHICAL_ENV_SH,
    `set -e`,
    SHOT_DIR_SH,
    `trap '${onExit.replace(/'/g, `'\\''`)}' EXIT`,
    ...(names.length ? [`${power("on")}`, `sleep 1`] : []),
    // KDE Plasma's KWin has no wlr-screencopy, so grim cannot capture there and
    // spectacle can. X tools under Wayland see only XWayland: never fall back to them.
    // The user manager may not carry XDG_CURRENT_DESKTOP; KWin's process says the same.
    `fleet_kde=""; case "\${XDG_CURRENT_DESKTOP:-}" in *KDE*) fleet_kde=1;; esac`,
    `[ -n "$fleet_kde" ] || ! pgrep -x -u "$(id -u)" kwin_wayland >/dev/null 2>&1 || fleet_kde=1`,
    `fleet_grim() { timeout ${LINUX_CAPTURE_TIMEOUT_S} ${grim} || { rc=$?; [ "$rc" = 124 ] && echo "grim got no frame in ${LINUX_CAPTURE_TIMEOUT_S}s; a monitor may be off (fleet shot --wake)" >&2; exit "$rc"; }; }`,
    `if [ -n "\${WAYLAND_DISPLAY:-}" ]; then`,
    `  if [ -z "$fleet_kde" ] && command -v grim >/dev/null 2>&1; then fleet_grim`,
    r
      ? `  elif command -v spectacle >/dev/null 2>&1; then echo "spectacle captures only the whole desktop; drop --output/--region on this KDE session" >&2; exit 3`
      : `  elif command -v spectacle >/dev/null 2>&1; then timeout ${LINUX_CAPTURE_TIMEOUT_S} spectacle -b -n -f -o "$p" >/dev/null 2>&1 || { echo "spectacle failed to capture the desktop" >&2; exit 3; }`,
    `  elif command -v grim >/dev/null 2>&1; then fleet_grim`,
    `  else echo "no Wayland screenshot tool: install grim (Hyprland, sway) or spectacle (KDE Plasma)" >&2; exit 3; fi`,
    ...x11,
    `else echo "no screenshot tool (install grim, scrot, or imagemagick)" >&2; exit 3; fi`,
    `[ -s "$p" ] || { echo "capture produced no image" >&2; exit 4; }`,
    `echo "$p"`,
  ].join("\n") };
}
/** The capture writes into a fresh 0700 directory from `mktemp -d`, never a
 *  guessable name in a shared /tmp another local user could pre-create or read. */
const SHOT_DIR_SH = `fleet_shot_dir="$(mktemp -d "\${TMPDIR:-/tmp}/fleet_shot.XXXXXX")"; chmod 700 "$fleet_shot_dir"; p="$fleet_shot_dir/shot.png"`;

/** Remove a pulled capture. On POSIX also remove its private directory; rmdir
 *  only removes an empty one, so an unexpected path cannot widen the delete. */
function rmCmd(os: Host["os"], remote: string): { cmd: string; shell: Shell } {
  if (os === "windows")
    return { shell: "powershell", cmd: `Remove-Item -LiteralPath '${psEsc(remote)}' -ErrorAction SilentlyContinue` };
  const dir = remote.slice(0, remote.lastIndexOf("/"));
  return { shell: "bash", cmd: `rm -f -- '${bashEsc(remote)}'`
    + (/\/fleet_shot\.[^/]+$/.test(dir) ? `; rmdir -- '${bashEsc(dir)}' 2>/dev/null; true` : "") };
}

export interface MonitorList { host: string; source: MonitorSource; monitors: Monitor[]; main?: string }

/** The monitor layout as the host's compositor reports it (Linux: Hyprland,
 *  sway or X11; macOS: NSScreen). Windows screens are visible only inside the
 *  user's session, so Windows is not listed here. */
export async function listMonitors(
  cfg: FleetConfig, sel: string, deps: { exec?: typeof exec } = {},
): Promise<MonitorList> {
  const host = resolveHosts(cfg, sel)[0]!;
  if (host.os === "windows") throw new Error(`${host.name}: listing monitors is not supported on Windows; --output main|<n>|DISPLAYn still works`);
  const script = host.os === "mac" ? MAC_MONITORS_SH : `${GRAPHICAL_ENV_SH}\n${LINUX_MONITORS_SH}`;
  const r = await (deps.exec ?? exec)(host, script, "bash", { timeoutMs: 20_000 });
  if (!r.ok) throw new Error(`${host.name}: could not read the monitor layout: ${r.stderr.trim() || "exit " + r.code}`);
  const { source, monitors } = parseMonitors(r.stdout);
  if (source === "none")
    throw new Error(`${host.name}: no monitor source (needs Hyprland's hyprctl, swaymsg, or xrandr with a DISPLAY)`);
  return { host: host.name, source, monitors, main: mainMonitor(monitors)?.name };
}

/** Turn `--output`/`--region` into a capture target. A region alone applies to
 *  the main monitor. */
export async function captureTarget(
  cfg: FleetConfig, host: Host, opts: { output?: string; region?: string; wake?: boolean }, deps: { exec?: typeof exec } = {},
): Promise<CaptureTarget> {
  if (host.os === "linux" && !host.android) return linuxCaptureTarget(cfg, host, opts, deps);
  const winWake = host.os === "windows" && opts.wake ? { winWake: true } : {};
  if (!opts.output && !opts.region) return winWake;
  const fractions = opts.region ? parseRegion(opts.region) : undefined;
  if (host.os === "windows") {
    const out = opts.output ?? "main";
    if (!/^[A-Za-z0-9._\\-]+$/.test(out)) throw new Error(`--output must be main, a number, or a device name like DISPLAY2 (got '${out}')`);
    return { winOutput: out, winRegion: fractions, ...winWake };
  }
  const { monitors } = await listMonitors(cfg, host.name, deps);
  const m = pickMonitor(monitors, opts.output ?? "main");
  return { rect: regionRect(m, opts.region), macDisplay: Number(m.name) || undefined, wholeOutput: !opts.region };
}

/** Linux: read the layout even for a whole-desktop capture, because a Wayland
 *  output that is off (DPMS, usually idle) makes grim wait forever. Refuse
 *  with the reason, or with `wake` switch those outputs on for the capture. */
async function linuxCaptureTarget(
  cfg: FleetConfig, host: Host, opts: { output?: string; region?: string; wake?: boolean }, deps: { exec?: typeof exec },
): Promise<CaptureTarget> {
  let layout: MonitorList | undefined;
  try { layout = await listMonitors(cfg, host.name, deps); }
  catch (e) { if (opts.output || opts.region) throw e; }   // no layout source: plain capture still works
  const monitors = layout?.monitors ?? [];
  const m = opts.output || opts.region ? pickMonitor(monitors, opts.output ?? "main") : undefined;
  const target: CaptureTarget = m
    ? { rect: regionRect(m, opts.region), scale: m.scale, output: m.name, wholeOutput: !opts.region }
    : {};
  const involved = m ? [m] : monitors;
  const off = involved.filter((x) => x.on === false).map((x) => x.name);
  if (off.length && layout && (layout.source === "hyprland" || layout.source === "sway")) {
    if (!opts.wake)
      throw new Error(`${host.name}: ${off.join(", ")} ${off.length === 1 ? "is" : "are"} off (DPMS, usually idle), `
        + `and the compositor renders no frames to capture. Pass --wake to switch ${off.length === 1 ? "it" : "them"} on `
        + `for the capture and back off afterwards.`);
    target.wake = { source: layout.source, outputs: off };
  }
  return target;
}

export interface ScreenshotResult {
  host: string; localPath: string; remotePath: string;
  capture: ExecResult; pull: ExecResult;
}

/** List or photograph one camera. Local capture avoids SSH's macOS permission context. */
export async function captureWebcam(
  cfg: FleetConfig, sel: string, localPath?: string,
  opts: { device?: string; list?: boolean } = {},
  deps: { exec?: typeof exec } = {},
): Promise<{ host: string; cameras: Camera[]; device?: string; localPath?: string }> {
  const local = sel === "local";
  const hosts = local ? [] : resolveHosts(cfg, sel);
  assertFeature(hosts, "webcam", cfg);
  if (!local && hosts.length !== 1) throw new Error("webcam requires exactly one host");
  const host = hosts[0];
  const os = host?.os ?? (process.platform === "darwin" ? "mac" : process.platform === "win32" ? "windows" : "linux");
  if (host?.android) throw new Error("webcam supports desktop hosts; Android cameras are not supported");
  if (!opts.list && (!localPath || !localPath.toLowerCase().endsWith(".png"))) throw new Error("webcam --out must name a PNG file");
  const run = async (device?: string): Promise<ExecResult> => {
    const script = webcamScript(os, device);
    if (host) return (deps.exec ?? exec)(host, script.cmd, script.shell, { timeoutMs: 30000 });
    const proc = Bun.spawn(os === "windows" ? ["powershell", "-NoProfile", "-Command", "-"] : ["bash", "-s"], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 30000, killSignal: "SIGKILL",
    });
    proc.stdin.write(script.cmd + "\n\n");
    proc.stdin.end();
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { host: "local", stdout, stderr, code, ok: code === 0 };
  };
  // An absent --device takes the host's webcam.device setting (defaults.webcam.device for local).
  const wanted = opts.device ?? webcamDevice(host, cfg);
  let cameras: Camera[] = [];
  if (opts.list || wanted === undefined) {
    const result = await run();
    if (!result.ok) throw new Error(result.stderr || "Camera discovery failed");
    cameras = parseCameras(os, result.stdout);
    if (opts.list) return { host: host?.name ?? "local", cameras };
  }
  const device = wanted ?? cameras[0]?.device;
  validateWebcamDevice(os, device);
  const result = await run(device);
  if (!result.ok) throw new Error(result.stderr || "Camera unavailable, busy, or permission denied");
  const data = result.stdout.replace(/\s/g, "");
  if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error("Camera produced no valid image data");
  const path = resolve(localPath!);
  const staging = `${path}.fleet-${crypto.randomUUID()}.png`;
  try {
    await writeFile(staging, Buffer.from(data, "base64"), { mode: 0o600 });
    await validateImageArtifact(staging);
    await rename(staging, path);
  } finally { await rm(staging, { force: true }); }
  return { host: host?.name ?? "local", cameras, device, localPath: path };
}

/** Prepare a camera producer without terminal output or interactive process-global state. */
export async function prepareWebcamStream(
  cfg: FleetConfig, sel: string,
  opts: { device?: string; fps?: number; width?: number; durationS?: number; vo?: string; window?: boolean; viewport: WebcamViewport },
  deps: {
    exec?: typeof exec;
    startProducer?: (host: Host | undefined, script: { cmd: string; shell: Shell }) => WebcamStreamProc;
    env?: (key: string) => string | undefined;
  } = {},
): Promise<{
  meta: { host: string; device: string; vo: WebcamVo; width: number; height: number; fps: number; durationS?: number };
  cameras: Camera[]; startProducer: () => WebcamStreamProc;
}> {
  validateWebcamStreamOptions(opts);
  const local = sel === "local";
  const hosts = local ? [] : resolveHosts(cfg, sel);
  assertFeature(hosts, "webcam", cfg);
  if (!local && hosts.length !== 1) throw new Error("webcam requires exactly one host");
  const host = hosts[0];
  const os = host?.os ?? (process.platform === "darwin" ? "mac" : process.platform === "win32" ? "windows" : "linux");
  if (host?.android) throw new Error("webcam supports desktop hosts; Android cameras are not supported");
  const vo = detectWebcamVo({ vo: opts.vo, window: opts.window }, deps.env);
  const wanted = opts.device ?? webcamDevice(host, cfg);
  let cameras: Camera[] = [];
  if (wanted === undefined) {
    const listScript = webcamScript(os);
    const res = host
      ? await (deps.exec ?? exec)(host, listScript.cmd, listScript.shell, { timeoutMs: 30000 })
      : await (async () => {
          const proc = Bun.spawn(os === "windows" ? ["powershell", "-NoProfile", "-Command", "-"] : ["bash", "-s"], {
            stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 30000, killSignal: "SIGKILL",
          });
          proc.stdin.write(listScript.cmd + "\n\n");
          proc.stdin.end();
          const [stdout, stderr, code] = await Promise.all([
            new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
          ]);
          return { host: "local", stdout, stderr, code, ok: code === 0 };
        })();
    if (!res.ok) throw new Error(res.stderr || "Camera discovery failed");
    cameras = parseCameras(os, res.stdout);
  }
  const device = wanted ?? cameras[0]?.device;
  validateWebcamDevice(os, device);
  const view = opts.viewport;
  const maxW = opts.width ?? (vo === "window" || local ? 1280 : 640);
  const maxH = opts.width ? Math.max(2, Math.round((opts.width * 9) / 16) & ~1) : (vo === "window" || local ? 720 : 360);
  const surface = vo === "text"
    ? {
        width: opts.width ?? Math.max(20, Math.min(120, view.columns - 2)),
        height: Math.max(10, Math.min(100, (view.rows > 2 ? view.rows - 2 : view.rows) * 2)) & ~1,
      }
    : renderSize(view, maxW, maxH);
  const script = webcamStreamScript(os, device, {
    vo, fps: opts.fps, width: surface.width, height: surface.height, durationS: opts.durationS,
  });
  const winBin = host?.os === "windows" && !deps.startProducer ? await resolveWinBin(host, 30000) : undefined;
  const startProducer = (): WebcamStreamProc => {
    if (deps.startProducer) return deps.startProducer(host, script);
    const built = host ? buildArgs(host, script.cmd, script.shell, winBin, undefined, true) : undefined;
    const windows = os === "windows" ? webcamPowerShellSubmission(script.cmd) : undefined;
    const argv = windows
      ? [...(built ? built.args.slice(0, -2) : ["powershell", "-NoProfile", "-NonInteractive"]), ...windows.args]
      : built?.args ?? ["bash", "-s"];
    const proc = Bun.spawn(argv, {
      stdin: "pipe", stdout: "pipe", stderr: "pipe", ...(host ? { env: sshEnv() } : {}),
    });
    proc.stdin.write(windows?.stdin ?? built?.stdin ?? script.cmd + "\n\n");
    // The producer owns stdin until cancellation; EOF is its disconnect signal.
    let closing = false;
    let finished = false;
    let killTimer: NodeJS.Timeout | undefined;
    const exited = proc.exited.finally(() => { finished = true; clearTimeout(killTimer); });
    return { stdout: proc.stdout, stderr: proc.stderr, exited, kill: () => {
      if (closing || finished) return;
      closing = true;
      try { proc.stdin.end(); } catch {}
      killTimer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 2000);
    } };
  };
  return {
    meta: { host: host?.name ?? "local", device, vo, width: script.width, height: script.height, fps: script.fps, durationS: opts.durationS },
    cameras, startProducer,
  };
}
/** Capture a screenshot on the first selected host and pull it to `localPath`.
 *  An absent output or region takes the host's shot settings. */
export async function captureScreenshot(
  cfg: FleetConfig, sel: string, localPath: string,
  deps: { exec?: typeof exec; deliver?: typeof deliverImage; pull?: typeof scpPull } = {},
  opts: { output?: string; region?: string; wake?: boolean } = {},
): Promise<ScreenshotResult> {
  assertFeature(resolveHosts(cfg, sel).slice(0, 1), "shot", cfg);
  return screenshotUngated(cfg, sel, localPath, deps, opts);
}

/** captureScreenshot without the `shot` gate, for cu's own desktop fallback. */
async function screenshotUngated(
  cfg: FleetConfig, sel: string, localPath: string,
  deps: { exec?: typeof exec; deliver?: typeof deliverImage; pull?: typeof scpPull } = {},
  opts: { output?: string; region?: string; wake?: boolean } = {},
): Promise<ScreenshotResult> {
  const host = resolveHosts(cfg, sel)[0]!;
  const run = deps.exec ?? exec;
  const target = { ...opts, output: opts.output ?? captureSetting(host, "output", cfg), region: opts.region ?? captureSetting(host, "region", cfg) };
  const { cmd, shell } = captureCmd(host.os, await captureTarget(cfg, host, target, { exec: run }));
  const capture = await run(host, cmd, shell);
  if (!capture.ok) throw new Error(
    `screenshot capture failed on ${host.name}: ${capture.stderr || capture.stdout || "exit " + capture.code}`);

  const remotePath = capture.stdout.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
  if (!remotePath) throw new Error(`screenshot produced no output path on ${host.name}`);

  // deliverImage normalizes the Windows path for scp and optionally transcodes
  // to webp locally; `path` is the actual file written (.webp or .png fallback).
  // The remote file is deleted as soon as the pull ends, while the transcode runs.
  const rm = rmCmd(host.os, remotePath);
  let cleanup: Promise<unknown> | undefined;
  const removeRemote = () => cleanup ??= run(host, rm.cmd, rm.shell).catch(() => {});
  const pullThenRemove: typeof scpPull = async (...args) => {
    try { return await (deps.pull ?? scpPull)(...args); } finally { void removeRemote(); }
  };
  try {
    const { result: pull, path } = await (deps.deliver ?? deliverImage)(host, remotePath, localPath, { pull: pullThenRemove });
    if (!pull.ok) throw new Error(`could not pull screenshot from ${host.name}: ${pull.stderr || "scp exit " + pull.code}`);
    await validateImageArtifact(path);
    return { host: host.name, localPath: path, remotePath, capture, pull };
  } finally {
    await removeRemote();
  }
}

// ── computer-use (cua-driver passthrough) ────────────────────────────────────
// fleet drives the trycua/cua "Cua Driver" — a self-contained binary that runs a
// background `serve` daemon in the interactive session and exposes computer-use
// tools (list_apps, get_window_state, click, type_text, press_key, scroll, …).
// We shell out to its CLI over the quoting-proof channel: `cua-driver <args>`.
// Needs a logged-in interactive desktop on the target (same as `fleet shot`).

/** Quote one arg for the target's remote shell (the SSH layer is quoting-proof,
 *  but the remote PowerShell/bash still parses the command string we build). */
function shellQuote(arg: string, os: Host["os"]): string {
  if (/^[A-Za-z0-9_./:=-]+$/.test(arg)) return arg;     // safe bareword
  if (os === "windows") return "'" + arg.replace(/'/g, "''") + "'";
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

/** Remote prelude + invocation token that resolves the cua-driver binary,
 *  falling back to the known install path when it isn't on PATH (the installer
 *  only updates User-scope PATH, which a fresh non-interactive shell may miss). */
function cuaBin(os: Host["os"]): { prelude: string; invoke: string } {
  if (os === "windows") return {
    prelude: `$fcd=(Get-Command cua-driver -EA SilentlyContinue).Source; `
      + `if(-not $fcd){ $fcd=Join-Path $env:LOCALAPPDATA 'Programs\\Cua\\cua-driver\\bin\\cua-driver.exe' }`,
    invoke: `& $fcd`,
  };
  return {
    prelude: `fcd="$(command -v cua-driver 2>/dev/null || echo "$HOME/.local/bin/cua-driver")"`,
    invoke: `"$fcd"`,
  };
}

/** Windows prelude that multiplexes every driver call in one remote script over
 *  a single `cua-driver mcp` process.
 *
 *  Each `cua-driver <tool>` process on Windows pays ~600-900 ms to reach the
 *  daemon from the ssh session, even for `get_config`. One `mcp` process pays
 *  that once and answers every later call in milliseconds, so a verified click
 *  (capture, act, capture, capture) costs one connection instead of four.
 *  `--socket` names the daemon's pipe explicitly: without it, `mcp` refuses to
 *  run from ssh's Session 0.
 *
 *  `Invoke-FleetCua <tool> <json>` writes the raw JSON-RPC reply and sets
 * $LASTEXITCODE (1 on isError). An incompatible driver can fall back to its
 * per-call CLI at startup; a timed-out handshake does not admit fallback.
 *  After dispatch, never replay a call whose reply was lost. */
export function cuWinSession(timeoutMs = 25_000, expiresAt?: number): string {
  return [
    `$script:fcuP = $null; $script:fcuId = 0; $script:fcuUtf8 = New-Object System.Text.UTF8Encoding($false)`,
    `$script:fcuClock = [Diagnostics.Stopwatch]::StartNew(); $script:fcuDeadline = ${timeoutMs}; $script:fcuTimeout = $false; $script:fcuResponse = $null`,
    ...(expiresAt === undefined ? [] : [`$script:fcuDeadline = [Math]::Min($script:fcuDeadline, ${expiresAt}L - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())`]),
    `$script:fcuReserve = 0`,
    `function Wait-FleetCuaTask($task) {`,
    `  $left = $script:fcuDeadline - $script:fcuReserve - $script:fcuClock.ElapsedMilliseconds`,
    `  if ($left -le 0 -or -not $task.Wait([int]$left)) { $script:fcuTimeout = $true; throw 'cua-driver MCP request deadline elapsed' }`,
    `}`,
    `function Write-FleetCuaLine([string]$line) {`,
    `  $b = $script:fcuUtf8.GetBytes($line + [char]10); $s = $script:fcuP.StandardInput.BaseStream`,
    `  Wait-FleetCuaTask ($s.WriteAsync($b, 0, $b.Length)); Wait-FleetCuaTask ($s.FlushAsync())`,
    `}`,
    `function Send-FleetCua([string]$method, [string]$params) {`,
    `  $script:fcuId++; $id = $script:fcuId; $script:fcuResponse = $null`,
    `  try {`,
    `    if ($script:fcuClock.ElapsedMilliseconds + $script:fcuReserve -ge $script:fcuDeadline) { $script:fcuTimeout = $true; return $null }`,
    `    Write-FleetCuaLine ('{"jsonrpc":"2.0","id":' + $id + ',"method":"' + $method + '","params":' + $params + '}')`,
    `    while ($true) {`,
    `      $read = $script:fcuP.StandardOutput.ReadLineAsync(); Wait-FleetCuaTask $read`,
    `      $line = $read.Result; if ($null -eq $line) { return $null }`,
    `      try { $msg = ConvertFrom-Json -InputObject $line -ErrorAction Stop } catch { continue }`,
    `      if ($msg.jsonrpc -ceq '2.0' -and ($msg.id -is [int] -or $msg.id -is [long]) -and $msg.id -eq $id) {`,
    `        $hasResult = $msg.PSObject.Properties.Name -contains 'result'; $hasError = $msg.PSObject.Properties.Name -contains 'error'`,
    `        if ($hasResult -eq $hasError -or ($hasResult -and $msg.result -isnot [pscustomobject]) -or ($hasError -and $msg.error -isnot [pscustomobject])) { return $null }`,
    `        $script:fcuResponse = $msg; return $line`,
    `      }`,
    `    }`,
    `  } catch { return $null }`,
    `}`,
    `function Stop-FleetCua {`,
    `  if (-not $script:fcuP) { return }`,
    `  try { if (-not $script:fcuTimeout) { $script:fcuP.StandardInput.Close(); $null = $script:fcuP.WaitForExit(1000) } } catch {}`,
    `  try { if (-not $script:fcuP.HasExited) { $script:fcuP.Kill() } } catch {}`,
    `  $script:fcuP.Dispose(); $script:fcuP = $null`,
    `}`,
    `function Start-FleetCua {`,
    `  try {`,
    `    $psi = New-Object System.Diagnostics.ProcessStartInfo`,
    `    $psi.FileName = $fcd; $psi.Arguments = 'mcp --socket \\\\.\\pipe\\cua-driver'`,
    `    $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true`,
    `    $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true`,
    `    $psi.StandardOutputEncoding = $script:fcuUtf8`,
    `    $script:fcuP = [System.Diagnostics.Process]::Start($psi)`,
    `    $null = $script:fcuP.StandardError.ReadToEndAsync()`,
    `    $init = Send-FleetCua 'initialize' '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"fleet","version":"1"}}'`,
    `    if (-not $init -or -not $script:fcuResponse.result -or $script:fcuResponse.error) { throw 'cua-driver mcp did not initialize' }`,
    `    Write-FleetCuaLine '{"jsonrpc":"2.0","method":"notifications/initialized"}'`,
    `  } catch {`,
    `    Stop-FleetCua`,
    `  }`,
    `  $script:fcuCli = -not $script:fcuP -and -not $script:fcuTimeout`,
    `}`,
    `function Invoke-FleetCuaCli([string]$tool, [string]$json) {`,
    `  $cli = $null`,
    `  try {`,
    `    $psi = New-Object Diagnostics.ProcessStartInfo`,
    `    if ($tool -cnotmatch '^[a-z][a-z0-9_]*$') { $global:LASTEXITCODE = 123; return }`,
    `    $psi.FileName = $fcd; $psi.Arguments = $tool`,
    `    $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true`,
    `    $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true`,
    `    $psi.StandardOutputEncoding = $script:fcuUtf8; $psi.StandardErrorEncoding = $script:fcuUtf8`,
    `    $cli = [Diagnostics.Process]::Start($psi)`,
    `    $stdout = $cli.StandardOutput.ReadToEndAsync(); $stderr = $cli.StandardError.ReadToEndAsync()`,
    `    $bytes = $script:fcuUtf8.GetBytes($json + [char]10)`,
    `    Wait-FleetCuaTask ($cli.StandardInput.BaseStream.WriteAsync($bytes, 0, $bytes.Length)); $cli.StandardInput.BaseStream.Close()`,
    `    Wait-FleetCuaTask $stdout; Wait-FleetCuaTask $stderr`,
    `    $left = $script:fcuDeadline - $script:fcuReserve - $script:fcuClock.ElapsedMilliseconds`,
    `    if ($left -le 0 -or -not $cli.WaitForExit([int]$left)) { throw 'cua-driver CLI deadline elapsed' }`,
    `    if ($stdout.Result) { Write-Output $stdout.Result }; if ($stderr.Result) { [Console]::Error.Write($stderr.Result) }`,
    `    $global:LASTEXITCODE = $cli.ExitCode`,
    `  } catch {`,
    `    Write-Output 'cua-driver CLI did not finish before the desktop request deadline; its outcome is unknown'; $global:LASTEXITCODE = 124`,
    `  } finally { if ($cli) { try { if (-not $cli.HasExited) { $cli.Kill() } } catch {}; $cli.Dispose() } }`,
    `}`,
    `function Invoke-FleetCua([string]$tool, [string]$json) {`,
    `  if ($script:fcuClock.ElapsedMilliseconds + $script:fcuReserve -ge $script:fcuDeadline) {`,
    `    Write-Output 'desktop request deadline elapsed before this call; it was not sent'; $global:LASTEXITCODE = 123; return`,
    `  }`,
    `  if ($script:fcuCli) { Invoke-FleetCuaCli $tool $json; return }`,
    `  if (-not $script:fcuP) {`,
    `    Write-Output 'cua-driver MCP is closed before this call; it was not sent'; $global:LASTEXITCODE = 123; return`,
    `  }`,
    `  $reply = Send-FleetCua 'tools/call' ('{"name":"' + $tool + '","arguments":' + $json + '}')`,
    `  if ($null -eq $reply) { Stop-FleetCua; Write-Output 'cua-driver MCP reply lost, malformed, or expired after dispatch; its outcome is unknown'; $global:LASTEXITCODE = 125; return }`,
    `  Write-Output $reply`,
    `  $global:LASTEXITCODE = if ($script:fcuResponse.error -or $script:fcuResponse.result.isError -eq $true) { 1 } else { 0 }`,
    `}`,
    `Start-FleetCua`,
  ].join("\n");
}

/** A PowerShell expression that evaluates to one JSON argument string. With
 *  `outVar`, the capture path lands in `screenshot_out_file` at run time, so
 *  $env:TEMP-style paths expand remotely and never have to be guessed here. */
function psJsonExpr(json: string, outVar = ""): string {
  if (!outVar) return `'${json.replace(/'/g, "''")}'`;
  const prefix = json.trim().replace(/\}\s*$/, "");
  const comma = prefix.trimEnd().endsWith("{") ? "" : ",";
  const pre = `'${(prefix + comma).replace(/'/g, "''")}"screenshot_out_file":"'`;
  return `(${pre} + ($${outVar} -replace '\\\\','\\\\') + '"}')`;
}

/** One driver call inside a `cuWinSession` script. */
function cuWinCall(tool: string, json: string, outVar = ""): string {
  return `Invoke-FleetCua '${tool.replace(/'/g, "''")}' ${psJsonExpr(json, outVar)}`;
}

/** Normalize one driver reply to what the per-call CLI prints: a JSON-RPC
 *  envelope from a `cuWinSession` becomes its structured payload (pretty JSON)
 *  or its text, and anything else passes through unchanged. Every parser below
 *  reads this form, so a session and the CLI fallback look identical to it. */
export function cuReplyText(body: string): string {
  const trimmed = body.trim();
  if (!trimmed.startsWith("{") || !trimmed.includes('"jsonrpc"')) return body;
  let envelope;
  try { envelope = JSON.parse(trimmed); } catch { return body; }
  if (envelope?.jsonrpc !== "2.0") return body;
  if (envelope.error) return String(envelope.error.message ?? JSON.stringify(envelope.error));
  const result = envelope?.result ?? {};
  if (result.structuredContent && typeof result.structuredContent === "object")
    return JSON.stringify(result.structuredContent, null, 2);
  const text = (Array.isArray(result.content) ? result.content : [])
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text as string)
    .join("\n");
  return text.replace(/^✅\s*/, "");
}

// Inline image transfer: a capture's bytes ride back base64-encoded in the same
// ssh stdout, instead of costing an scp pull plus a cleanup exec per image.
export const B64_SENTINEL = "__FLEET_B64__";
export const B64_END = "__FLEET_B64END__";

/** Remote lines that print one capture file base64-encoded under `tag`, then
 *  delete it. Nothing is printed when the file is missing or empty, so a failed
 *  capture reads as "no image", never as an empty one. */
export function emitImage(os: Host["os"], pathVar: string, tag: string): string {
  if (os === "windows") return [
    `if ($${pathVar} -and (Test-Path -LiteralPath $${pathVar}) -and (Get-Item -LiteralPath $${pathVar}).Length -gt 0) {`,
    `  $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($${pathVar}))`,
    `  Write-Output '${B64_SENTINEL}${tag}'`,
    `  for ($i = 0; $i -lt $b64.Length; $i += 65536) { Write-Output $b64.Substring($i, [Math]::Min(65536, $b64.Length - $i)) }`,
    `  Write-Output '${B64_END}'`,
    `}`,
    `if ($${pathVar}) { Remove-Item -LiteralPath $${pathVar} -Force -EA SilentlyContinue }`,
  ].join("\n");
  return [
    `if [ -s "$${pathVar}" ]; then echo '${B64_SENTINEL}${tag}'; base64 < "$${pathVar}"; echo '${B64_END}'; fi`,
    `rm -f "$${pathVar}"`,
  ].join("\n");
}

/** Every inline image in an exec's stdout, by tag, plus the stdout without them. */
export function takeInlineImages(stdout: string): { images: Map<string, Uint8Array>; rest: string } {
  const images = new Map<string, Uint8Array>();
  const kept: string[] = [];
  let tag: string | undefined;
  let chunks: string[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (tag === undefined && trimmed.startsWith(B64_SENTINEL)) {
      tag = trimmed.slice(B64_SENTINEL.length);
      chunks = [];
    } else if (tag !== undefined && trimmed === B64_END) {
      images.set(tag, Uint8Array.from(Buffer.from(chunks.join(""), "base64")));
      tag = undefined;
    } else if (tag !== undefined) {
      chunks.push(trimmed);
    } else {
      kept.push(line);
    }
  }
  return { images, rest: kept.join("\n") };
}

/** A `deliverImage` pull that writes bytes already in hand. */
function inlinePull(host: Host, bytes: Uint8Array): typeof scpPull {
  return async (_host, _remote, local) => {
    await writeFile(local, bytes);
    return { host: host.name, ok: true, code: 0, stdout: "", stderr: "" };
  };
}

/** Borrow the graphical session's environment on Linux. An ssh login carries
 *  none of it, so grim fails with "failed to create display" and X tools find
 *  no DISPLAY. The user manager holds what the compositor imported (Hyprland,
 *  sway and GNOME all import WAYLAND_DISPLAY and friends). When it does not,
 *  the first Wayland socket in the runtime dir stands in. */
export const GRAPHICAL_ENV_SH = [
  `while IFS= read -r fleet_kv; do`,
  `  case "$fleet_kv" in`,
  `    WAYLAND_DISPLAY=*|XDG_RUNTIME_DIR=*|HYPRLAND_INSTANCE_SIGNATURE=*|SWAYSOCK=*|DISPLAY=*|XAUTHORITY=*|XDG_SESSION_TYPE=*|XDG_CURRENT_DESKTOP=*) export "$fleet_kv" ;;`,
  `  esac`,
  `done <<FLEET_ENV_EOF`,
  `$(systemctl --user show-environment 2>/dev/null)`,
  `FLEET_ENV_EOF`,
  `unset fleet_kv`,
  `: "\${XDG_RUNTIME_DIR:=/run/user/$(id -u)}"; export XDG_RUNTIME_DIR`,
  // The manager can hold a previous login's values; a dead socket or a missing
  // Hyprland instance directory is ignored in favour of the live one.
  `[ -z "\${WAYLAND_DISPLAY:-}" ] || [ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] || unset WAYLAND_DISPLAY`,
  `if [ -d "$XDG_RUNTIME_DIR/hypr" ] && { [ -z "\${HYPRLAND_INSTANCE_SIGNATURE:-}" ] || [ ! -d "$XDG_RUNTIME_DIR/hypr/$HYPRLAND_INSTANCE_SIGNATURE" ]; }; then`,
  `  fleet_sig=$(ls -t "$XDG_RUNTIME_DIR/hypr" 2>/dev/null | head -n1)`,
  `  [ -z "$fleet_sig" ] || export HYPRLAND_INSTANCE_SIGNATURE="$fleet_sig"`,
  `  unset fleet_sig`,
  `fi`,
  `if [ -z "\${WAYLAND_DISPLAY:-}" ]; then`,
  `  for fleet_sock in "$XDG_RUNTIME_DIR"/wayland-[0-9]*; do`,
  `    case "$fleet_sock" in *.lock) continue ;; esac`,
  `    [ -S "$fleet_sock" ] && { WAYLAND_DISPLAY="\${fleet_sock##*/}"; export WAYLAND_DISPLAY; break; }`,
  `  done`,
  `  unset fleet_sock`,
  `fi`,
].join("\n");

/** The systemd user unit that runs the daemon on Linux.
 *
 *  cua-driver does not write this itself: its `autostart enable` is Windows-only
 *  as of 0.26, and the Linux recipe lives in install-local.sh, which builds from
 *  a repo checkout and is marked not-for-end-users. So a fresh Linux host has
 *  the binary and no service, and `systemctl --user restart` on it fails with
 *  "Unit cua-driver.service not found" — which is what this install used to do.
 *
 *  DISPLAY matters: the daemon drives the desktop, so it needs the graphical
 *  session rather than the environment an SSH login happens to carry. */
const CUA_LINUX_UNIT = [
  "[Unit]",
  "Description=cua-driver computer-use daemon",
  "After=graphical-session.target",
  "PartOf=graphical-session.target",
  "",
  "[Service]",
  "Type=simple",
  "Environment=DISPLAY=:0",
  "ExecStart=%h/.local/bin/cua-driver serve --socket %h/.cache/cua-driver/cua-driver.sock",
  "Restart=on-failure",
  "RestartSec=2",
  "",
  "[Install]",
  "WantedBy=graphical-session.target default.target",
].join("\n");

/** The daemon's start script on Linux. It finds the running session at every
 *  start instead of at install time: a Wayland socket name and a Hyprland
 *  instance signature change with every login, so values baked into the unit
 *  go stale after the next reboot. Values the user manager holds win while
 *  they still point at a live socket. A Wayland host with no compositor yet
 *  (the unit is also wanted by default.target, which starts before it) exits
 *  1, and systemd retries until the compositor is up. */
export const CUA_START_SH = [
  `: "\${XDG_RUNTIME_DIR:=/run/user/$(id -u)}"; export XDG_RUNTIME_DIR`,
  `if [ "$fleet_session" = wayland ]; then`,
  `  if [ -z "\${WAYLAND_DISPLAY:-}" ] || [ ! -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ]; then`,
  `    WAYLAND_DISPLAY=`,
  `    for s in "$XDG_RUNTIME_DIR"/wayland-[0-9]*; do`,
  `      case "$s" in *.lock) continue ;; esac`,
  `      [ -S "$s" ] && { WAYLAND_DISPLAY="\${s##*/}"; break; }`,
  `    done`,
  `  fi`,
  `  [ -n "$WAYLAND_DISPLAY" ] || { echo "cua-driver: no Wayland compositor socket in $XDG_RUNTIME_DIR yet; retrying" 1>&2; exit 1; }`,
  `  export WAYLAND_DISPLAY CUA_DRIVER_RS_ENABLE_WAYLAND=1`,
  `  if [ -d "$XDG_RUNTIME_DIR/hypr" ]; then`,
  `    sig="\${HYPRLAND_INSTANCE_SIGNATURE:-}"`,
  `    [ -n "$sig" ] && [ -d "$XDG_RUNTIME_DIR/hypr/$sig" ] || sig=$(ls -t "$XDG_RUNTIME_DIR/hypr" 2>/dev/null | head -n1)`,
  `    [ -z "$sig" ] || export HYPRLAND_INSTANCE_SIGNATURE="$sig"`,
  `  fi`,
  `fi`,
  `[ -n "\${DISPLAY:-}" ] || export DISPLAY=:0`,
  `exec "$HOME/.local/bin/cua-driver" serve --socket "$HOME/.cache/cua-driver/cua-driver.sock"`,
].join("\n");

/** Point the daemon at the start script with a drop-in the install rewrites
 *  every time. The drop-in holds no session values: `Environment=` empty
 *  drops the base unit's DISPLAY=:0 so the manager's own DISPLAY comes
 *  through, and the script resolves the rest when the daemon starts. Only the
 *  session TYPE is recorded, from the user manager at install time. */
const CUA_SESSION_DROPIN_SH = [
  `fleet_env=$(systemctl --user show-environment 2>/dev/null)`,
  `fleet_get() { printf '%s\\n' "$fleet_env" | sed -n "s/^$1=//p" | head -n1; }`,
  `fleet_session=$(fleet_get XDG_SESSION_TYPE)`,
  `[ -n "$(fleet_get WAYLAND_DISPLAY)" ] && fleet_session=wayland`,
  `[ "$fleet_session" = wayland ] || fleet_session=x11`,
  `starter="$HOME/.config/cua-driver/fleet-start.sh"`,
  `mkdir -p "$(dirname "$starter")"`,
  `{`,
  `  printf '#!/bin/sh\\n# Written by fleet cu install; rewritten on every install.\\nfleet_session=%s\\n' "$fleet_session"`,
  `  cat <<'FLEET_START'`,
  CUA_START_SH,
  `FLEET_START`,
  `} > "$starter"`,
  `chmod 755 "$starter"`,
  `dropin="$HOME/.config/systemd/user/cua-driver.service.d/fleet-session.conf"`,
  `mkdir -p "$(dirname "$dropin")"`,
  `printf '%s\\n' "# Written by fleet cu install for a $fleet_session session; rewritten on every install." \\`,
  `  "# No session values here: $starter finds them at every start." \\`,
  `  "[Service]" "Environment=" "ExecStart=" "ExecStart=%h/.config/cua-driver/fleet-start.sh" "RestartSec=5" > "$dropin"`,
].join("\n");

/** The cua-driver installer fleet runs. Upstream's install.sh hands off to
 *  `_install-rust.sh`, which sources `_install-common.sh`, and install.ps1
 *  imports `_install-common.psm1`; each script takes its helper from beside
 *  itself and otherwise downloads it from cua.ai, unpinned. So every host
 *  fetches all five scripts at one immutable commit into one directory, checks
 *  one sha256 over their bytes in `CUA_INSTALLER_FILES` order, and only then
 *  runs its OS's entry script from that directory. `driverVersion` reaches the
 *  installer as CUA_DRIVER_RS_VERSION, so it installs that release rather than
 *  whatever is newest; the installer checks the release archive against the
 *  release's SHA256SUMS itself. `fleet cu <sel> install --ref REF --sha256 HEX`
 *  replaces `ref` and `sha256` for one call. */
export const CUA_INSTALLER = {
  repo: "trycua/cua",
  /** Commit of tag cua-driver-rs-v0.38.0 (scripts identical to main on 2026-10-26). */
  ref: "85e2b1318bd77ccf3cfa88ccdf875a4bb7eaed19",
  sha256: "8a17808786a8404e52ab31339d154b51550aa8812593e75be35191ea4ed36685",
  /** Upstream's published release (`.github/release-state/cua-driver-rs-published-version`). */
  driverVersion: "0.37.0",
} as const;
/** The scripts the installer digest covers, in digest order. */
export const CUA_INSTALLER_FILES = ["install.sh", "_install-rust.sh", "_install-common.sh", "install.ps1", "_install-common.psm1"] as const;
export interface CuInstallerPin { ref: string; sha256: string; driverVersion: string }

/** The pin one install call uses: the constants, or a `--ref`/`--sha256` pair.
 *  Either option alone is refused, so a moved ref never runs unverified. */
export function cuInstallerPin(override: { ref?: string; sha256?: string } = {}): CuInstallerPin {
  const { ref, sha256 } = override;
  if (ref === undefined && sha256 === undefined) return { ...CUA_INSTALLER };
  if (ref === undefined || sha256 === undefined)
    throw new Error("--ref and --sha256 go together: name the installer ref and the sha256 of its scripts");
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || ref.includes(".."))
    throw new Error(`--ref must be a git tag, branch or commit of ${CUA_INSTALLER.repo} (got '${ref}')`);
  if (!/^[0-9a-fA-F]{64}$/.test(sha256)) throw new Error(`--sha256 must be 64 hex digits (got '${sha256}')`);
  return { ref, sha256: sha256.toLowerCase(), driverVersion: CUA_INSTALLER.driverVersion };
}

function cuInstallerUrl(ref: string): string {
  return `https://raw.githubusercontent.com/${CUA_INSTALLER.repo}/${ref}/libs/cua-driver/scripts`;
}

/** Install the pinned release, then restart the host's desktop daemon. */
export function cuInstallCmd(os: Host["os"], pin: CuInstallerPin = CUA_INSTALLER): { cmd: string; shell: Shell } {
  const where = `${CUA_INSTALLER.repo}@${pin.ref}`;
  const files = CUA_INSTALLER_FILES.join(" ");
  if (os === "windows") return {
    shell: "powershell",
    cmd: [
      `$ErrorActionPreference='Stop'`,
      `$fleetCuaProgress=$ProgressPreference; $ProgressPreference='SilentlyContinue'`,
      `$fleetCuaDir=Join-Path ([IO.Path]::GetTempPath()) ('fleet-cua-' + [Guid]::NewGuid().ToString('N'))`,
      `New-Item -ItemType Directory -Path $fleetCuaDir | Out-Null`,
      `try {`,
      `  $fleetCuaBytes=New-Object System.IO.MemoryStream`,
      `  foreach ($fleetCuaFile in @(${CUA_INSTALLER_FILES.map((f) => `'${f}'`).join(",")})) {`,
      `    $fleetCuaPath=Join-Path $fleetCuaDir $fleetCuaFile`,
      `    Invoke-WebRequest -UseBasicParsing -Uri ('${cuInstallerUrl(pin.ref)}/' + $fleetCuaFile) -OutFile $fleetCuaPath`,
      `    $fleetCuaData=[IO.File]::ReadAllBytes($fleetCuaPath)`,
      `    $fleetCuaBytes.Write($fleetCuaData, 0, $fleetCuaData.Length)`,
      `  }`,
      `  $fleetCuaBytes.Position=0`,
      `  $fleetCuaGot=(Get-FileHash -InputStream $fleetCuaBytes -Algorithm SHA256).Hash.ToLowerInvariant()`,
      `  if ($fleetCuaGot -ne '${pin.sha256}') { throw "cua-driver installer at ${where} has sha256 $fleetCuaGot, expected ${pin.sha256}; refusing to run it" }`,
      `  "fleet: installer source ${where} verified; installing cua-driver release ${pin.driverVersion}"`,
      `  $env:CUA_DRIVER_RS_VERSION='${pin.driverVersion}'`,
      // A child process, so the installer's own `exit 1` reaches $LASTEXITCODE
      // and $PSScriptRoot points at the verified helpers beside it.
      `  & (Get-Process -Id $PID).Path -NoProfile -ExecutionPolicy Bypass -File (Join-Path $fleetCuaDir 'install.ps1')`,
      `  if ($LASTEXITCODE -ne 0) { throw "cua-driver installer exited with $LASTEXITCODE" }`,
      `} finally {`,
      `  Remove-Item Env:CUA_DRIVER_RS_VERSION -EA SilentlyContinue`,
      `  $ProgressPreference=$fleetCuaProgress`,
      `  Remove-Item -LiteralPath $fleetCuaDir -Recurse -Force -EA SilentlyContinue`,
      `}`,
      `& "$env:LOCALAPPDATA\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe" autostart kick`,
    ].join("\n"),
  };
  // Run install.sh as a file from the verified directory: it then execs the
  // `_install-rust.sh` beside it, which sources the `_install-common.sh` beside
  // it, instead of fetching either from cua.ai.
  const install = [
    `fleet_cua_dir=$(mktemp -d "\${TMPDIR:-/tmp}/fleet-cua.XXXXXX") || exit 1`,
    `trap 'rm -rf "$fleet_cua_dir"' EXIT`,
    `for f in ${files}; do`,
    `  curl -fsSL -o "$fleet_cua_dir/$f" "${cuInstallerUrl(pin.ref)}/$f" || exit $?`,
    `done`,
    `if command -v sha256sum >/dev/null 2>&1; then fleet_cua_sum=sha256sum; else fleet_cua_sum="shasum -a 256"; fi`,
    `fleet_cua_got=$(cd "$fleet_cua_dir" && cat ${files} | $fleet_cua_sum | cut -d' ' -f1)`,
    `if [ "$fleet_cua_got" != ${pin.sha256} ]; then`,
    `  echo "fleet: cua-driver installer at ${where} has sha256 \${fleet_cua_got:-unknown}, expected ${pin.sha256}; refusing to run it" >&2`,
    `  exit 1`,
    `fi`,
    `echo "fleet: installer source ${where} verified; installing cua-driver release ${pin.driverVersion}"`,
    `CUA_DRIVER_RS_VERSION=${pin.driverVersion} /bin/bash "$fleet_cua_dir/install.sh" || exit $?`,
  ].join("\n");
  if (os !== "linux") return {
    shell: "bash",
    cmd: `${install}\n`
      + `"$(command -v cua-driver || echo "$HOME/.local/bin/cua-driver")" autostart kick`,
  };
  return {
    shell: "bash",
    cmd: `${install}\n`
      + `unit="$HOME/.config/systemd/user/cua-driver.service"\n`
      + `if [ ! -f "$unit" ]; then\n`
      + `  mkdir -p "$(dirname "$unit")"\n`
      + `  cat > "$unit" <<'CUA_UNIT'\n${CUA_LINUX_UNIT}\nCUA_UNIT\n`
      + `  systemctl --user enable cua-driver.service\n`
      + `fi\n`
      + CUA_SESSION_DROPIN_SH + `\n`
      + `systemctl --user daemon-reload\n`
      + `systemctl --user restart cua-driver.service || exit $?\n`
      + `echo "fleet: cua-driver runs for a $fleet_session session (drop-in $dropin)"`,
  };
}

/** Install cua-driver across every host a selector resolves to, in parallel.
 *  Fans out like `restart`/`reboot`: `fleet cu @windows install` provisions the
 *  whole group from one call instead of silently doing only the first host. */
export async function cuInstall(
  cfg: FleetConfig,
  sel: string,
  deps: { exec?: typeof exec; ref?: string; sha256?: string } = {},
): Promise<CuInstallAction[]> {
  const pin = cuInstallerPin({ ref: deps.ref, sha256: deps.sha256 });
  const run = deps.exec ?? exec;
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "cu", cfg);
  return Promise.all(hosts.map(async (h) => {
    const { cmd, shell } = cuInstallCmd(h.os, pin);
    return { host: h.name, os: h.os, installer: pin, result: await run(h, cmd, shell) };
  }));
}

export interface CuInstallAction { host: string; os: Host["os"]; installer: CuInstallerPin; result: ExecResult; }
export interface CuResult { host: string; result: ExecResult; localImage?: string; }

/** Build the piped/quoted `<bin> <args>` invocation for one cua-driver call.
 *  A JSON positional arg is piped via stdin (Windows PowerShell 5.1 strips the
 *  quotes around field names on native-command args; piping preserves them). */
function cuInvocation(args: string[], os: Host["os"], invoke: string, outVar = ""): string {
  let jsonArg = args.find((a) => /^\s*[[{]/.test(a));
  const flags = args.filter((a) => a !== jsonArg).map((a) => shellQuote(a, os)).join(" ");
  if (outVar) {
    // cua-driver ≥0.22 takes the capture path as the `screenshot_out_file` JSON
    // input (the old --screenshot-out-file flag is gone). Splice the shell
    // variable into the JSON at run time so $TMPDIR-style paths expand.
    const base = (jsonArg ?? "{}").trim();
    const prefix = base.replace(/\}\s*$/, "");
    const comma = prefix.trimEnd().endsWith("{") ? "" : ",";
    if (os === "windows") {
      const pre = `'${(prefix + comma).replace(/'/g, "''")}"screenshot_out_file":"'`;
      return `((${pre} + ($${outVar} -replace '\\\\','\\\\') + '"}')) | ${invoke} ${flags}`;
    }
    const pre = `'${(prefix + comma).replace(/'/g, "'\\''")}"screenshot_out_file":"'`;
    return `printf '%s' ${pre}"$${outVar}"'"}' | ${invoke} ${flags}`;
  }
  const pipe = jsonArg
    ? (os === "windows"
      ? `'${jsonArg.replace(/'/g, "''")}' | `
      : `printf '%s' '${jsonArg.replace(/'/g, "'\\''")}' | `)
    : "";
  return `${pipe}${invoke} ${flags}`;
}

/** Run `cua-driver <args>` on a host. If `imageOut` is set, the call is given
 *  `--screenshot-out-file` to a remote temp PNG which is pulled to `imageOut`.
 *  If no image is produced (e.g. the call errored), cua-driver's own message is
 *  surfaced via the returned ExecResult — never masked by a pull/scp error. */
export async function cuRun(
  cfg: FleetConfig, sel: string, args: string[], imageOut?: string,
  deps: { exec?: typeof exec } = {},
): Promise<CuResult> {
  const host = resolveHosts(cfg, sel)[0]!;
  assertFeature([host], "cu", cfg);
  // Desktop-wide calls on Linux: cua-driver refuses them on a multi-monitor
  // Wayland layout, and its own grim waits forever on a powered-off monitor.
  // Check the layout first and answer those cases here.
  if (host.os === "linux" && !host.android && (args[0] === "get_screen_size" || args[0] === "get_desktop_state") && !deps.exec) {
    let layout: MonitorList | undefined;
    try { layout = await listMonitors(cfg, host.name); } catch { /* no layout source: let cua-driver answer */ }
    const off = layout?.monitors.filter((m) => m.on === false).map((m) => m.name) ?? [];
    if (args[0] === "get_desktop_state" && off.length && (layout?.source === "hyprland" || layout?.source === "sway"))
      return { host: host.name, result: { host: host.name, ok: false, code: 1, stdout: "",
        stderr: `fleet: ${off.join(", ")} ${off.length === 1 ? "is" : "are"} off (DPMS, usually idle); a desktop capture would wait forever. `
          + `Check fleet session ${host.name}, or capture with fleet shot ${host.name} --wake.` } };
    if (layout && layout.monitors.length > 1 && (layout.source === "hyprland" || layout.source === "sway")) {
      const fb = await cuDesktopFallback(cfg, host, args, imageOut, deps);
      if (fb) return fb;
    }
  }
  const r = await cuRunInner(cfg, sel, args, imageOut, deps);
  const note = cuLimitNote(r.result.stdout + "\n" + r.result.stderr);
  if (!note) return r;
  if (host.os === "linux" && !host.android) {
    const fb = await cuDesktopFallback(cfg, host, args, imageOut, deps);
    if (fb) return fb;
  }
  return { ...r, result: { ...r.result, stderr: [r.result.stderr, note].filter(Boolean).join("\n") } };
}

/** Answer the desktop-wide calls cua-driver refuses on a multi-monitor
 *  Wayland layout ("requires exactly one active output") from the
 *  compositor's own monitor list and fleet's grim capture. Both describe the
 *  main monitor, as get_screen_size does on a single-monitor desktop. */
async function cuDesktopFallback(
  cfg: FleetConfig, host: Host, args: string[], imageOut: string | undefined, deps: { exec?: typeof exec },
): Promise<CuResult | undefined> {
  const tool = args[0];
  if (tool !== "get_screen_size" && tool !== "get_desktop_state") return undefined;
  const fail = (stderr: string): CuResult => ({ host: host.name, result: { host: host.name, ok: false, code: 1, stdout: "", stderr } });
  let layout: MonitorList;
  try { layout = await listMonitors(cfg, host.name, deps); }
  catch (e) { return fail(`${cuLimitNote("exactly one active output")}\n${(e as Error).message}`); }
  const m = mainMonitor(layout.monitors);
  if (!m) return undefined;
  const size = { width: m.width, height: m.height, scale_factor: m.scale, monitor: m.name };
  const note = `fleet: cua-driver refuses desktop-wide calls with ${layout.monitors.length} active monitors; `
    + `answered from ${layout.source} for the main monitor ${m.name}`;
  if (tool === "get_screen_size") return { host: host.name, result: { host: host.name, ok: true, code: 0,
    stdout: JSON.stringify({ ...size, monitors: layout.monitors, source: `fleet (${layout.source})` }, null, 2), stderr: note } };
  if (!imageOut) return fail(`${note}. Pass --out FILE for the main monitor's image, or use fleet shot ${host.name} --output ${m.name}.`);
  try {
    const shot = await screenshotUngated(cfg, host.name, imageOut, { exec: deps.exec }, { output: m.name });
    return { host: host.name, localImage: shot.localPath,
      result: { host: host.name, ok: true, code: 0, stdout: JSON.stringify(size, null, 2), stderr: note } };
  } catch (e) { return fail(`${note}; ${(e as Error).message}`); }
}

/** Plain words for driver limits whose raw error reads like a fleet bug. */
export function cuLimitNote(text: string): string | undefined {
  if (/exactly one active output/i.test(text))
    return "fleet: cua-driver's full-desktop commands on this compositor work only with one active monitor. "
      + "Target a window instead (fleet cu <host> windows, then a window-scoped command), "
      + "or use fleet shot <host>, which captures every monitor.";
  return undefined;
}

async function cuRunInner(
  cfg: FleetConfig, sel: string, args: string[], imageOut: string | undefined,
  deps: { exec?: typeof exec },
): Promise<CuResult> {
  const host = resolveHosts(cfg, sel)[0]!;
  const win = host.os === "windows";
  const { prelude, invoke } = cuaBin(host.os);
  const shell: Shell = win ? "powershell" : "bash";
  const runExec = deps.exec ?? exec;

  if (!imageOut) {
    const result = await runExec(host, `${prelude}\n${cuInvocation(args, host.os, invoke)}`, shell);
    // cua-driver's CLI exits 0 even when it refused or failed; its reply says so.
    const refusal = result.ok ? cuReplyRefusal(result.stdout) : undefined;
    if (refusal) return { host: host.name, result: { ...result, ok: false, code: 1,
      stderr: [result.stderr, `fleet: ${refusal}`].filter(Boolean).join("\n") } };
    return { host: host.name, result };
  }

  // Image call: run cua with screenshot_out_file, echo its own output, then the
  // image itself inline IFF the file was actually written. One round trip: no
  // scp pull and no cleanup exec afterwards.
  const cmd = win
    ? [prelude,
       `$out = Join-Path $env:TEMP ('cua_' + [guid]::NewGuid().ToString('N') + '.png')`,
       // Uncaptured on purpose: capturing a cua-driver call's output on
       // Windows adds ~600 ms. It prints straight to ssh's stdout instead.
       `$global:LASTEXITCODE = 0`,
       `${cuInvocation(args, host.os, invoke, "out")}; $driverSucceeded = $?; $driverCode = $LASTEXITCODE`,
       emitImage(host.os, "out", "image"),
       `if (-not $driverSucceeded) { if ($null -ne $driverCode -and $driverCode -ne 0) { exit $driverCode }; exit 1 }`,
       `if ($null -ne $driverCode -and $driverCode -ne 0) { exit $driverCode }`].join("\n")
    : [prelude,
       `out="${"${TMPDIR:-/tmp}"}/cua_shot_$$_$RANDOM.png"; rm -f "$out"`,
       `${cuInvocation(args, host.os, invoke, "out")} 2>&1`,
       `driver_code=$?`,
       emitImage(host.os, "out", "image"),
       `exit "$driver_code"`].join("\n");
  const raw = await runExec(host, cmd, shell);
  const { images, rest } = takeInlineImages(raw.stdout);
  const result: ExecResult = { ...raw, stdout: rest.trimEnd() };
  const bytes = images.get("image");
  if (!bytes) return { host: host.name, result: {
    ...result, ok: false, code: result.code || 1,
    stderr: [result.stderr, "cua-driver produced no requested image"].filter(Boolean).join("\n"),
  } };

  try {
    if (!result.ok) return { host: host.name, result };
    const { result: pull, path } = await deliverImage(host, "inline", imageOut, { pull: inlinePull(host, bytes) });
    if (!pull.ok) return { host: host.name,
      result: { ...result, ok: false, code: pull.code || 1, stderr: `${result.stderr}\nimage pull failed: ${pull.stderr}`.trim() } };
    return { host: host.name, result, localImage: path };
  } catch (error) {
    return { host: host.name, result: { ...result, ok: false, code: 1,
      stderr: error instanceof Error ? error.message : String(error) } };
  }
}

export interface CuOpenResult extends CuResult {
  /** What was opened, for the report line. */
  what: string;
  /** The window to address next, when one appeared in time. */
  window?: CuWindowInfo;
  /** The name to pass as TARGET to later commands. */
  targetName?: string;
  /** Why Fleet could not identify a window, independently of launch success. */
  windowReason?: string;
}

/** Start an app and return an exact window of the reported process, never a
 *  coincidentally new window from another app. */
export async function cuOpen(
  cfg: FleetConfig, sel: string, app: string | undefined, url: string | undefined,
  opts: { waitMs?: number } = {},
  deps: { run?: typeof cuRun; snapshot?: typeof cuSnapshot; sleep?: (ms: number) => Promise<void> } = {},
): Promise<CuOpenResult> {
  const run = deps.run ?? cuRun;
  const snapshot = deps.snapshot ?? cuSnapshot;
  const browser = !app || /^(browser|default|default browser)$/i.test(app.trim());
  if (browser && !url) throw new Error("open needs an app, a URL, or both");
  const waitMs = opts.waitMs ?? 6000;
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 2_147_483_647)
    throw new Error("--wait must be an integer from 0 to 2147483647 milliseconds");
  const args: Record<string, unknown> = url
    ? (browser ? { urls: [url] } : { name: app, additional_arguments: [url] })
    : { name: app };
  const what = url ? `${url}${browser ? "" : ` in ${app}`}` : app!;
  const observe = async (timeoutMs: number) => {
    const expiry = Promise.withResolvers<undefined>();
    const timer = setTimeout(expiry.resolve, timeoutMs, undefined);
    try {
      const snap = await Promise.race([
        snapshot(cfg, sel, { exec: (host, command, shell, opts) => exec(host, command, shell, { ...opts, timeoutMs }) }),
        expiry.promise,
      ]);
      return snap?.result.ok ? snap.windows : undefined;
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  };
  const before = await observe(Math.min(waitMs || 5000, 5000));
  const launched = await run(cfg, sel, ["launch_app", JSON.stringify(args)]);
  if (!launched.result.ok) return { ...launched, what };
  let launch: unknown;
  try { launch = extractJson(launched.result.stdout); } catch { /* launch produced no identity */ }
  const pid = Number(launch && typeof launch === "object" && "pid" in launch ? launch.pid : undefined);
  if (!Number.isSafeInteger(pid) || pid <= 0)
    return { ...launched, what, windowReason: "the driver did not identify the launched process" };
  if (!before) return { ...launched, what, windowReason: "could not establish which windows existed before launch" };
  const old = new Set(before.filter((w) => w.pid === pid).map((w) => w.window_id));
  const visible = (windows: CuWindowInfo[]) => windows.filter((w) => w.pid === pid
    && w.window_id > 0 && w.on_screen && !w.minimized && w.width > 1 && w.height > 1);
  let latest: CuWindowInfo[] = [];
  if (launch && typeof launch === "object" && "windows" in launch && Array.isArray(launch.windows)) {
    latest = visible(launch.windows.flatMap((raw: unknown) => {
      const window = normalizeWindow(raw, pid);
      return window ? [window] : [];
    }));
  }

  const deadline = performance.now() + waitMs;
  for (;;) {
    const fresh = latest.filter((w) => !old.has(w.window_id));
    if (fresh.length > 1) return { ...launched, what, windowReason: `process ${pid} opened multiple new windows` };
    const window = fresh[0];
    if (window) return { ...launched, what, window, targetName: `w${window.window_id}` };
    const left = Math.floor(deadline - performance.now());
    if (left <= 0) break;
    const after = await observe(left);
    if (!after || performance.now() >= deadline) { latest = []; break; }
    latest = visible(after);
    if (latest.some((w) => !old.has(w.window_id))) continue;
    const remaining = deadline - performance.now();
    if (remaining > 0) await (deps.sleep ?? Bun.sleep)(Math.min(250, remaining));
  }
  const reactivated = latest.length === 1 && old.size === 1 ? latest[0] : undefined;
  if (reactivated) return { ...launched, what, window: reactivated, targetName: `w${reactivated.window_id}` };
  return { ...launched, what, windowReason: `no unambiguous visible window of process ${pid} was observed within ${waitMs} ms` };
}

/** Self-documenting cua-driver tool list, with an optional case-insensitive
 * substring filter over its line-oriented output. */
export async function cuTools(
  cfg: FleetConfig, sel: string, filter?: string,
  deps: { run?: typeof cuRun } = {},
): Promise<CuResult> {
  const run = deps.run ?? cuRun;
  const response = await run(cfg, sel, ["list-tools"]);
  if (!filter || !response.result.ok) return response;
  const needle = filter.toLowerCase();
  return {
    ...response,
    result: {
      ...response.result,
      stdout: response.result.stdout.split("\n")
        .filter((line) => line.toLowerCase().includes(needle))
        .join("\n"),
    },
  };
}

/** Describe one cua-driver tool using the same binary-resolution and quoting
 * path as raw `fleet cu` calls. */
export async function cuDescribe(
  cfg: FleetConfig, sel: string, tool: string,
  deps: { run?: typeof cuRun } = {},
): Promise<CuResult> {
  return (deps.run ?? cuRun)(cfg, sel, ["describe", tool]);
}

export interface CdpTarget {
  id?: string;
  title?: string;
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
  [key: string]: unknown;
}
export interface BrowseResult {
  host: string;
  endpoint: string;
  version: Record<string, unknown>;
  targets: CdpTarget[];
}

/** Resolve and verify a host's configured CDP endpoint. If `url` is present,
 * ask Chromium to open it before returning the current target list. */
export async function browseHost(
  cfg: FleetConfig,
  sel: string,
  url?: string,
  deps: { fetch?: (input: string, init?: RequestInit) => Promise<Response>; timeoutMs?: number } = {},
): Promise<BrowseResult> {
  const host = resolveHosts(cfg, sel)[0]!;
  assertFeature([host], "browse", cfg);
  if (!host.cdp) throw new Error(
    `host ${host.name} has no CDP endpoint; add \"cdp\": \"http://host:port\" to hosts.${host.name} in fleet.config.json`,
  );
  const endpoint = host.cdp.replace(/\/+$/, "");
  const request = deps.fetch ?? fetch;
  const readJson = async (path: string, init?: RequestInit): Promise<unknown> => {
    let response: Response;
    const signal = init?.signal ?? AbortSignal.timeout(deps.timeoutMs ?? 10_000);
    try { response = await request(`${endpoint}${path}`, { ...init, signal }); }
    catch (error) {
      throw new Error(`CDP endpoint ${endpoint} did not answer ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) throw new Error(`CDP endpoint ${endpoint} returned HTTP ${response.status} for ${path}`);
    try { return await response.json(); }
    catch { throw new Error(`CDP endpoint ${endpoint} returned invalid JSON for ${path}`); }
  };

  const version = await readJson("/json/version") as Record<string, unknown>;
  if (url) await readJson(`/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  const targets = await readJson("/json/list");
  if (!Array.isArray(targets)) throw new Error(`CDP endpoint ${endpoint} returned a non-array target list`);
  return { host: host.name, endpoint, version, targets: targets as CdpTarget[] };
}

export interface CuRecordingState {
  enabled: boolean;
  output_dir: string | null;
  next_turn?: number;
  last_error?: string | null;
  last_video_path?: string | null;
  recording?: boolean;
  video_active?: boolean;
  [key: string]: unknown;
}
export interface CuRecordingStatus extends CuResult { state?: CuRecordingState; }
export interface CuRecordingStart extends CuRecordingStatus { remoteDir: string; }
export interface CuRecordingStop extends CuRecordingStatus {
  stateBefore?: CuRecordingState;
  pull?: ExecResult;
  localPaths: string[];
}

function parseRecordingState(result: ExecResult): CuRecordingState | undefined {
  if (!result.ok) return undefined;
  const value = extractJson(result.stdout);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("cua-driver returned an invalid recording state");
  return value as CuRecordingState;
}

function defaultRecordingDir(now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return `~/.fleet/recordings/${stamp}`;
}

export async function cuRecordStatus(
  cfg: FleetConfig, sel: string,
  deps: { run?: typeof cuRun } = {},
): Promise<CuRecordingStatus> {
  const response = await (deps.run ?? cuRun)(cfg, sel, ["get_recording_state"]);
  return { ...response, state: parseRecordingState(response.result) };
}

/** Start a persistent trajectory recording. The one-shot `start_recording`
 * tool belongs to its CLI transport and auto-stops when that process exits.
 * cua-driver's `recording start` sub-API creates the same recorder without a
 * transport owner, so a later Fleet invocation can inspect and stop it. */
export async function cuRecordStart(
  cfg: FleetConfig, sel: string, remoteDir = defaultRecordingDir(),
  deps: { run?: typeof cuRun } = {},
): Promise<CuRecordingStart> {
  const run = deps.run ?? cuRun;
  const started = await run(cfg, sel, ["recording", "start", remoteDir]);
  if (!started.result.ok) return { ...started, remoteDir };
  const response = await run(cfg, sel, ["get_recording_state"]);
  return { ...response, remoteDir, state: parseRecordingState(response.result) };
}

async function localFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.push(path);
    }
  };
  await walk(root);
  return files.sort();
}

/** Stop the active recorder. When `localOut` is present, capture the remote
 * output directory before stop resets state, then pull the directory contents
 * with Fleet's normal scp path. */
export async function cuRecordStop(
  cfg: FleetConfig,
  sel: string,
  localOut?: string,
  deps: {
    run?: typeof cuRun;
    pull?: typeof pullFile;
    makeDir?: (path: string) => Promise<unknown>;
    listLocalFiles?: typeof localFiles;
  } = {},
): Promise<CuRecordingStop> {
  const run = deps.run ?? cuRun;
  const beforeResponse = await run(cfg, sel, ["get_recording_state"]);
  const stateBefore = parseRecordingState(beforeResponse.result);
  const response = await run(cfg, sel, ["stop_recording", "{}"]);
  const state = parseRecordingState(response.result);
  if (!response.result.ok || !localOut) return { ...response, state, stateBefore, localPaths: [] };
  if (!stateBefore?.output_dir) throw new Error("cua-driver has no recording output directory to pull");

  // A recording holds screen captures: a 0700 directory keeps them private.
  await (deps.makeDir ?? (async (path) => { await mkdir(path, { recursive: true, mode: 0o700 }); }))(localOut);
  const pull = await (deps.pull ?? pullUngated)(cfg, sel, `${stateBefore.output_dir}/.`, localOut, true);
  if (!pull.ok) throw new Error(`could not pull recording from ${response.host}: ${pull.stderr || `scp exit ${pull.code}`}`);
  const localPaths = await (deps.listLocalFiles ?? localFiles)(localOut);
  return { ...response, state, stateBefore, pull, localPaths: localPaths.length ? localPaths : [localOut] };
}

// ── computer-use conveniences (item 3: cut the list→list→build-JSON loop) ─────
/** Slice the first JSON value out of mixed output (defensive against stray lines). */
function extractJson(s: string): any {
  const start = s.search(/[[{]/);
  if (start < 0) throw new Error("no JSON in cua-driver output");
  const open = s[start], close = open === "{" ? "}" : "]";
  const end = s.lastIndexOf(close);
  return JSON.parse(s.slice(start, end + 1));
}

export interface CuApp { name: string; pid: number; active?: boolean; kind?: string; }
export interface CuWindow { window_id: number; title: string; pid: number; width?: number; height?: number; }

/** `list_apps` → typed app list (optionally name-filtered, case-insensitive).
 *  On Linux, cua-driver lists every process, kernel threads included, so only
 *  processes that own a window are kept unless `all` is set. */
export async function cuApps(
  cfg: FleetConfig, sel: string, filter?: string, opts: { all?: boolean } = {},
): Promise<{ apps: CuApp[]; result: ExecResult; hidden: number }> {
  const host = resolveHosts(cfg, sel)[0]!;
  assertFeature([host], "cu", cfg);
  let apps: CuApp[];
  let result: ExecResult;
  let hidden = 0;
  if (host.os === "linux" && !host.android && !opts.all) {
    const snap = await cuSnapshot(cfg, sel);
    result = snap.result;
    if (!result.ok) return { apps: [], result, hidden };
    const owners = new Set(snap.windows.map((w) => w.pid));
    // No windows at all means the driver cannot see the desktop (a Wayland
    // session without the Wayland backend); filtering would then hide everything.
    apps = owners.size ? snap.apps.filter((a) => owners.has(a.pid)) : snap.apps;
    hidden = snap.apps.length - apps.length;
  } else {
    result = (await cuRun(cfg, sel, ["list_apps"])).result;
    if (!result.ok) return { apps: [], result, hidden };
    const data = extractJson(result.stdout);
    apps = Array.isArray(data) ? data : data.apps ?? [];
  }
  if (filter) apps = apps.filter((a) => a.name?.toLowerCase().includes(filter.toLowerCase()));
  return { apps, result, hidden };
}

/** `list_windows {pid}` → typed window list. */
export async function cuWindows(
  cfg: FleetConfig, sel: string, pid: number,
): Promise<{ windows: CuWindow[]; result: ExecResult }> {
  const { result } = await cuRun(cfg, sel, ["list_windows", JSON.stringify({ pid })]);
  if (!result.ok) return { windows: [], result };
  const data = extractJson(result.stdout);
  const windows: CuWindow[] = Array.isArray(data) ? data : data.windows ?? [];
  return { windows, result };
}

// ── computer-use: window model, targeting, coordinate space, verified acts ───
// Everything below resolves a caller's fuzzy target ("Playnite", "Playnite.
// DesktopApp", a pid, a window title) to ONE exact (pid, window_id) and keeps
// that pair attached to every call it makes. Two facts from cua-driver drive the
// design and are worth stating once:
//
//  1. `click`/`press_key`/`hotkey`/`scroll` take `window_id` as OPTIONAL and
//     "pick the frontmost window of pid" when it is omitted. With a modal open,
//     the frontmost window IS the modal, so window-local coordinates get
//     anchored to the dialog's frame and land somewhere unrelated — the class of
//     bug that reads as "the coordinate space is inconsistent". Fleet always
//     sends an explicit window_id.
//  2. `get_window_state` downscales its screenshot to `max_image_dimension` and
//     records the resize ratio PER PID (not per window). Incoming pixel x,y are
//     multiplied by that ratio, so coordinates are in the returned PNG's space —
//     but only until the next capture of any window of the same pid. Captures
//     are therefore ordered so the targeted window is always captured LAST.

const SEP_SENTINEL = "__FLEET_SEP__";
const CAP_SENTINEL = "__FLEET_CAP__";
const END_SENTINEL = "__FLEET_END__";
const HASH_SENTINEL = "__FLEET_HASH__";

/** One top-level window, normalized across cua-driver's two reported shapes:
 *  `windows[]` (nested `bounds`) and `_legacy_windows[]` (flat x/y/width/height).
 *  `z_index` counts UP toward the front — the desktop's Program Manager is 0. */
export interface CuWindowInfo {
  window_id: number; pid: number; title: string; app_name?: string;
  x: number; y: number; width: number; height: number;
  on_screen: boolean; minimized: boolean; z_index: number;
}

/** Everything one `list_apps` + `list_windows` + `get_config` round-trip yields.
 *  Target resolution is a pure function of this, so every subcommand matches
 *  names identically and the matching is unit-testable without a host. */
export interface CuSnapshot {
  apps: CuApp[]; windows: CuWindowInfo[]; maxImageDimension: number; result: ExecResult;
  /** A host timestamp sampled before the controller finished receiving this snapshot. */
  clock?: { hostMs: number; receivedAt: number };
}

export interface CuCaptureSize { width: number; height: number; scale: number }

/** A resolved, unambiguous target: one pid, one window, and what else that pid
 *  has on screen that could be eating the input. */
export interface CuTarget {
  pid: number;
  name: string;
  /** Which identity matched the caller's query — reported so a surprising
   *  resolution is visible instead of silent. */
  matched: "pid" | "window" | "process" | "app" | "title";
  window: CuWindowInfo;
  /** Other on-screen, non-minimized windows owned by the same pid. */
  siblings: CuWindowInfo[];
  /** Siblings sitting ABOVE the target window. On Windows these are owned
   *  popups and modal dialogs; a modal one swallows input to the parent while
   *  a capture of the parent alone still looks completely normal. */
  blockers: CuWindowInfo[];
  /** Predicted `get_window_state` screenshot size — the space `x,y` live in. */
  capture: CuCaptureSize;
}

function normalizeWindow(value: unknown, fallbackPid?: number): CuWindowInfo | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const b = raw.bounds && typeof raw.bounds === "object" ? raw.bounds as Record<string, unknown> : raw;
  const id = Number(raw.window_id);
  const pid = Number(raw.pid ?? fallbackPid);
  if (!Number.isFinite(id) || !Number.isFinite(pid)) return undefined;
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    window_id: id, pid,
    title: String(raw.title ?? ""),
    app_name: raw.app_name ? String(raw.app_name) : undefined,
    x: num(b.x), y: num(b.y), width: num(b.width), height: num(b.height),
    on_screen: raw.is_on_screen !== false,
    minimized: raw.minimized === true,
    z_index: num(raw.z_index),
  };
}

/** `list_windows` output → typed windows, tolerant of all three shapes it has
 *  shipped (bare array, `{windows}`, `{_legacy_windows}`). */
export function parseCuWindows(data: any): CuWindowInfo[] {
  const rows = Array.isArray(data) ? data : data?.windows ?? data?._legacy_windows ?? [];
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((r) => { const w = normalizeWindow(r); return w ? [w] : []; });
}

/** Predict the screenshot `get_window_state` will return for a window. The
 *  driver fits the long edge to `max_image_dimension` and floors, so this is the
 *  exact pixel space `click` coordinates live in — known before any capture. */
export function cuCaptureSize(win: { width: number; height: number }, maxDim: number): CuCaptureSize {
  const long = Math.max(win.width, win.height);
  const scale = maxDim > 0 && long > maxDim ? maxDim / long : 1;
  return {
    width: Math.max(1, Math.floor(win.width * scale)),
    height: Math.max(1, Math.floor(win.height * scale)),
    scale,
  };
}

/** One round trip for everything targeting needs: the app list (display names),
 *  the full window list (process names, titles, bounds, z-order) and the driver
 *  config (the downscale ceiling). */
export async function cuSnapshot(
  cfg: FleetConfig, sel: string, deps: { exec?: typeof exec } = {},
): Promise<CuSnapshot> {
  const host = resolveHosts(cfg, sel)[0]!;
  assertFeature([host], "cu", cfg);
  const win = host.os === "windows";
  const { prelude, invoke } = cuaBin(host.os);
  const mark = win ? `Write-Output '${SEP_SENTINEL}'` : `echo '${SEP_SENTINEL}'`;
  // Direct calls, deliberately: their output goes straight to ssh's stdout. On
  // Windows, capturing or redirecting a cua-driver call's output costs ~600 ms
  // more per call; left uncaptured, each of these costs tens of milliseconds.
  const listWindows = win
    ? `$global:LASTEXITCODE=0; ${invoke} list_windows; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`
    : `${invoke} list_windows || exit $?`;
  const clockSample = win ? `[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()` : `date +%s`;
  const cmd = [prelude, `${invoke} list_apps`, mark, listWindows, mark, `${invoke} get_config`, mark, clockSample]
    .join("\n");
  const result = await (deps.exec ?? exec)(host, cmd, win ? "powershell" : "bash");
  const receivedAt = performance.now();
  if (!result.ok) return { apps: [], windows: [], maxImageDimension: 0, result };

  const [appsRaw = "", windowsRaw = "", configRaw = "", clockRaw = ""] = result.stdout.split(SEP_SENTINEL);
  const safe = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };
  const appData = safe(() => extractJson(appsRaw), null);
  const apps: CuApp[] = Array.isArray(appData) ? appData : appData?.apps ?? [];
  const windowData: unknown = safe(() => extractJson(windowsRaw), undefined);
  const windowRows = Array.isArray(windowData) ? windowData : windowData && typeof windowData === "object"
    && !("error" in windowData && windowData.error) && !cuReplyRefusal(windowsRaw)
    ? ("windows" in windowData ? windowData.windows : "_legacy_windows" in windowData ? windowData._legacy_windows : undefined)
    : undefined;
  const windows = parseCuWindows(windowRows);
  if (!Array.isArray(windowRows) || windows.length !== windowRows.length || windows.some((w) => w.pid <= 0 || w.window_id <= 0)) {
    return { apps, windows: [], maxImageDimension: 0, result: { ...result, ok: false, code: 1,
      stderr: [result.stderr, "cua-driver did not return a valid window inventory"].filter(Boolean).join("\n") } };
  }
  const maxImageDimension = safe(() => Number(extractJson(configRaw)?.max_image_dimension) || 0, 0);
  const sampled = /^\d+$/.test(clockRaw.trim()) ? Number(clockRaw.trim()) : 0;
  const clock = sampled > 0 && Number.isSafeInteger(sampled) ? { hostMs: sampled * (win ? 1 : 1000), receivedAt } : undefined;
  return { apps, windows, maxImageDimension, result, clock };
}

/** Match key for a process/app name: case- and extension-insensitive, so
 *  "Playnite.DesktopApp.exe", "Playnite.DesktopApp" and "playnite" all meet. */
const stripExe = (s: string) => s.toLowerCase().replace(/\.(exe|app)$/i, "").trim();
/** The same trim WITHOUT lowercasing — display names keep the process's own
 *  capitalization, which is what the caller typed and will recognize. */
const displayName = (s: string) => s.replace(/\.(exe|app)$/i, "").trim();

/** Every name a pid answers to, gathered from BOTH sources. `list_apps` reports
 *  the display name ("Playnite") and `list_windows` the process image name
 *  ("Playnite.DesktopApp.exe") plus window titles — so a query that matches any
 *  of them resolves, instead of only whichever list a given subcommand happened
 *  to call. */
function identitiesByPid(snap: CuSnapshot): Map<number, { names: string[]; display: string; active: boolean }> {
  const byPid = new Map<number, { names: string[]; display: string; active: boolean }>();
  const add = (pid: number, name: string | undefined, display?: string, active?: boolean) => {
    // Windows lists installed apps that are not running with pid 0. They have
    // no window to address, and keyed together they would shadow a live title.
    if (!Number.isFinite(pid) || pid <= 0) return;
    const entry = byPid.get(pid) ?? { names: [], display: display ?? name ?? String(pid), active: false };
    if (name) {
      for (const variant of [name, stripExe(name)]) {
        const v = variant.toLowerCase().trim();
        if (v && !entry.names.includes(v)) entry.names.push(v);
      }
    }
    if (display) entry.display = display;
    if (active) entry.active = true;
    byPid.set(pid, entry);
  };
  for (const a of snap.apps) add(a.pid, a.name, a.name, a.active === true);
  // Titles are matched separately below. Folding them in here would make a
  // title hit report itself as a process-name hit, hiding WHY a query resolved.
  for (const w of snap.windows)
    add(w.pid, w.app_name, byPid.get(w.pid)?.display ?? (displayName(w.app_name ?? "") || undefined));
  return byPid;
}

/** Pick the window Fleet will address for a pid: the biggest on-screen,
 *  non-minimized one. Deliberately NOT the frontmost — a modal dialog is
 *  frontmost and small, and anchoring window-local coordinates to it is exactly
 *  the failure this module exists to prevent. Area already separates a dialog
 *  from its parent, so equal-area windows tie-break toward the front: two
 *  document windows of the same size means the visible one is the one meant. */
function mainWindowFor(windows: CuWindowInfo[]): CuWindowInfo | undefined {
  const usable = windows.filter((w) => w.on_screen && !w.minimized && w.width > 0 && w.height > 0);
  const pool = usable.length ? usable : windows;
  return [...pool].sort((a, b) =>
    (b.width * b.height) - (a.width * a.height) || b.z_index - a.z_index)[0];
}

const overlaps = (a: CuWindowInfo, b: CuWindowInfo) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** True when `w` looks like a modal dialog over `main` rather than a second
 *  document window: above it, smaller than it, and drawn over it. */
export function cuLooksModal(main: CuWindowInfo, w: CuWindowInfo): boolean {
  return w.z_index > main.z_index
    && w.width * w.height < main.width * main.height
    && overlaps(main, w);
}

/** Resolve a fuzzy query against a snapshot. Pure — no host access.
 *  Accepts a pid, a window_id (bare or as `w123`), a process image name (with
 *  or without `.exe`), an app display name, or a window title, exact-first then
 *  prefix then substring. */
export function cuResolveTargetFrom(snap: CuSnapshot, query: string): CuTarget {
  const q = query.trim();
  if (!q) throw new Error("an app, process, PID, or window title is required");
  const byPid = identitiesByPid(snap);
  const windowsFor = (pid: number) => snap.windows.filter((w) => w.pid === pid);

  let pid: number | undefined;
  let matched: CuTarget["matched"] = "pid";
  let byId: CuWindowInfo | undefined;

  // `windows` lists window_id first and every result line prints `w<id>`, so a
  // number copied from either is as likely a window as a pid. A live pid wins;
  // a number that owns no window but names one targets that window.
  const idForm = /^w(\d+)$/i.exec(q);
  if (idForm || /^\d+$/.test(q)) {
    const n = Number(idForm ? idForm[1] : q);
    const win = snap.windows.find((w) => w.window_id === n);
    if (!idForm && windowsFor(n).length) pid = n;
    else if (win) { byId = win; pid = win.pid; matched = "window"; }
    else if (idForm) throw new Error(
      `no window w${n} on screen — window ids change when a window is recreated; `
      + `re-read them with: fleet cu <host> windows`);
    else pid = n;
  } else {
    const needle = q.toLowerCase();
    const bare = stripExe(q);
    const score = (pidKey: number) => {
      const entry = byPid.get(pidKey)!;
      const titles = windowsFor(pidKey).map((w) => w.title.toLowerCase());
      const procs = entry.names;
      if (procs.some((n) => n === needle || n === bare)) return { rank: 0, how: "process" as const };
      if (titles.some((t) => t === needle)) return { rank: 1, how: "title" as const };
      if (procs.some((n) => n.startsWith(bare))) return { rank: 2, how: "process" as const };
      if (procs.some((n) => n.includes(bare))) return { rank: 3, how: "app" as const };
      if (titles.some((t) => t.includes(needle))) return { rank: 4, how: "title" as const };
      return undefined;
    };
    const ranked = [...byPid.keys()]
      .flatMap((p) => { const s = score(p); return s ? [{ pid: p, ...s }] : []; })
      .sort((a, b) => a.rank - b.rank
        || Number(windowsFor(b.pid).some((w) => w.on_screen)) - Number(windowsFor(a.pid).some((w) => w.on_screen))
        || Number(byPid.get(b.pid)!.active) - Number(byPid.get(a.pid)!.active)
        || windowsFor(b.pid).length - windowsFor(a.pid).length);
    if (ranked[0]) { pid = ranked[0].pid; matched = ranked[0].how; }
  }

  if (pid === undefined) {
    const known = [...new Set([...byPid.values()].map((e) => e.display))].sort().slice(0, 12);
    throw new Error(
      `no app, process, or window title matching "${query}"`
      + (known.length ? ` (on screen: ${known.join(", ")}…)` : "")
      + ` — try: fleet cu <host> apps  |  fleet cu <host> windows`);
  }

  const mine = windowsFor(pid);
  const titleMatches = matched === "title"
    ? mine.filter((w) => w.title.toLowerCase() === q.toLowerCase())
    : [];
  const window = byId ?? mainWindowFor(matched === "title"
    ? (titleMatches.length ? titleMatches : mine.filter((w) => w.title.toLowerCase().includes(q.toLowerCase())))
    : mine);
  const name = byPid.get(pid)?.display ?? String(pid);
  if (!window) throw new Error(
    `${name} (pid ${pid}) has no top-level windows cua-driver can address`
    + (matched === "pid"
      ? ` and no window has id ${pid} — pass a pid, a window_id from \`fleet cu <host> windows\`, or an app name`
      : ` — it may be running without a desktop window, or in another session`));

  const siblings = mine.filter((w) =>
    w.window_id !== window.window_id && w.on_screen && !w.minimized && w.width > 1 && w.height > 1);
  const blockers = siblings.filter((w) => w.z_index > window.z_index);
  return {
    pid, name, matched, window, siblings, blockers,
    capture: cuCaptureSize(window, snap.maxImageDimension),
  };
}

/** Snapshot + resolve in one call. */
export async function cuResolveTarget(
  cfg: FleetConfig, sel: string, query: string,
  deps: { snapshot?: typeof cuSnapshot; exec?: typeof exec } = {},
): Promise<{ target: CuTarget; snapshot: CuSnapshot }> {
  const snapshot = await (deps.snapshot ?? cuSnapshot)(cfg, sel, { exec: deps.exec });
  if (!snapshot.result.ok) throw new Error(
    `cua-driver could not list the desktop on ${snapshot.result.host}: `
    + (snapshot.result.stderr || snapshot.result.stdout || `exit ${snapshot.result.code}`));
  return { target: cuResolveTargetFrom(snapshot, query), snapshot };
}

/** One line naming what could be eating input, for a warning banner. */
export function cuBlockerNote(target: CuTarget): string | undefined {
  if (!target.blockers.length) return undefined;
  const describe = (w: CuWindowInfo) =>
    `${w.title || "(untitled)"} [w${w.window_id} ${w.width}x${w.height}]`
    + (cuLooksModal(target.window, w) ? " modal" : "");
  return `BLOCKED? ${target.name} owns ${target.blockers.length} window(s) above the captured one: `
    + target.blockers.map(describe).join(" · ");
}

/** Translate a caller's point into the window-local screenshot pixels `click`
 *  expects, and REFUSE anything that resolves outside the target window rather
 *  than letting it land in whatever app happens to be there. */
export function cuResolvePoint(
  target: CuTarget, x: number, y: number, space: "window" | "screen" = "window",
): { x: number; y: number } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("x and y must be finite numbers");
  if (space !== "window" && space !== "screen") throw new Error("space must be window or screen");
  const { capture, window: win } = target;
  const local = space === "screen"
    ? { x: (x - win.x) * (capture.width / Math.max(1, win.width)),
        y: (y - win.y) * (capture.height / Math.max(1, win.height)) }
    : { x, y };
  const px = Math.round(local.x);
  const py = Math.round(local.y);
  if (px < 0 || py < 0 || px >= capture.width || py >= capture.height) {
    const frame = `${win.width}x${win.height} at (${win.x},${win.y})`;
    throw new Error(
      `(${x}, ${y}) in ${space} space resolves to (${px}, ${py}), outside ${target.name} `
      + `w${win.window_id} — its click space is 0..${capture.width - 1} x 0..${capture.height - 1} `
      + `(window bounds ${frame}).\n`
      + `Read coordinates off \`shot-window ${target.name} --grid\`, or pass `
      + `--space ${space === "window" ? "screen" : "window"} if they were in the other frame.`);
  }
  return { x: px, y: py };
}

/** The caption burned into every window capture, so the frame the numbers are in
 *  is never something the reader has to remember or infer. */
export function cuGridCaption(target: CuTarget): string {
  const { window: w, capture } = target;
  return `window-local px · ${target.name} · pid ${target.pid} · window_id ${w.window_id}`
    + ` · origin = this window's top-left · ${capture.width}x${capture.height}`
    + (capture.scale < 1 ? ` (window ${w.width}x${w.height} downscaled ${capture.scale.toFixed(3)}x)` : "");
}

// ── window capture (with owned popups composited in) ─────────────────────────

export interface CuCapture {
  window: CuWindowInfo;
  remotePath: string;
  localPath?: string;
  width: number; height: number;
  bounds: { x: number; y: number; width: number; height: number };
}

/** Per-capture remote block. `cuInvocation(..., outVar)` splices the shell's own
 *  temp path into the JSON, so no path has to be guessed locally.
 *  `include_accessibility_tree:false` skips the UIA walk entirely — the capture
 *  is ~2x faster and the reply is a few hundred bytes instead of a tree. */
function cuCaptureBlock(os: Host["os"], invoke: string, pid: number, windowId: number, idx: number): string {
  const json = JSON.stringify({ pid, window_id: windowId, include_accessibility_tree: false });
  if (os === "windows") return [
    `$out = Join-Path $env:TEMP ('fleet_cu_' + [guid]::NewGuid().ToString('N') + '.png')`,
    `Write-Output ('${CAP_SENTINEL}${windowId}|' + $out)`,
    `${cuWinCall("get_window_state", json, "out")} 2>&1 | Write-Output`,
    `Write-Output '${END_SENTINEL}'`,
    emitImage(os, "out", String(windowId)),
  ].join("\n");
  return [
    `out="\${TMPDIR:-/tmp}/fleet_cu_$$_${idx}.png"; rm -f "$out"`,
    `echo '${CAP_SENTINEL}${windowId}|'"$out"`,
    `${cuInvocation(["get_window_state", json], os, invoke, "out")} 2>&1`,
    `echo '${END_SENTINEL}'`,
    emitImage(os, "out", String(windowId)),
  ].join("\n");
}

function parseCaptureBlocks(stdout: string): { windowId: number; remotePath: string; body: string }[] {
  const out: { windowId: number; remotePath: string; body: string }[] = [];
  let cursor = 0;
  for (;;) {
    const start = stdout.indexOf(CAP_SENTINEL, cursor);
    if (start < 0) break;
    const headEnd = stdout.indexOf("\n", start);
    if (headEnd < 0) break;
    const head = stdout.slice(start + CAP_SENTINEL.length, headEnd).trim();
    const bar = head.indexOf("|");
    const end = stdout.indexOf(END_SENTINEL, headEnd);
    const body = stdout.slice(headEnd + 1, end < 0 ? undefined : end);
    if (bar > 0) out.push({
      windowId: Number(head.slice(0, bar)),
      remotePath: head.slice(bar + 1).trim(),
      body,
    });
    if (end < 0) break;
    cursor = end + END_SENTINEL.length;
  }
  return out;
}

function captureFromBlock(
  win: CuWindowInfo, remotePath: string, body: string, fallback: CuCaptureSize,
): CuCapture {
  let width = fallback.width, height = fallback.height;
  let bounds = { x: win.x, y: win.y, width: win.width, height: win.height };
  try {
    const json = extractJson(cuReplyText(body));
    if (Number(json?.screenshot_width) > 0) width = Number(json.screenshot_width);
    if (Number(json?.screenshot_height) > 0) height = Number(json.screenshot_height);
    const b = json?.window_bounds;
    if (b && Number.isFinite(Number(b.width))) bounds = {
      x: Number(b.x) || 0, y: Number(b.y) || 0,
      width: Number(b.width), height: Number(b.height),
    };
  } catch { /* driver printed a message instead of JSON; sizes stay predicted */ }
  return { window: win, remotePath, width, height, bounds };
}

export interface CuShotWindowResult extends CuResult {
  target: CuTarget;
  /** Back-compat with the pre-targeting shape. */
  app: CuApp;
  window: CuWindow;
  main?: CuCapture;
  composited: CuWindowInfo[];
  warning?: string;
}

/** Capture a window by pid / process name / app name / window title.
 *
 *  Owned popups and modal dialogs are captured too and composited onto the
 *  result, because a lone capture of a blocked window looks completely normal —
 *  the single most expensive failure mode this tool had. The target window is
 *  captured LAST on purpose: cua-driver's resize ratio is keyed by pid alone, so
 *  the final capture is the one that defines the click coordinate space. */
export async function cuShotWindow(
  cfg: FleetConfig, sel: string, query: string, imageOut: string,
  deps: {
    exec?: typeof exec; deliver?: typeof deliverImage; snapshot?: typeof cuSnapshot;
    composite?: typeof compositeWindows;
  } = {},
  opts: { composite?: boolean } = {},
): Promise<CuShotWindowResult> {
  const host = resolveHosts(cfg, sel)[0]!;
  assertFeature([host], "cu", cfg);
  const run = deps.exec ?? exec;
  const { target } = await cuResolveTarget(cfg, sel, query, { snapshot: deps.snapshot, exec: deps.exec });
  const { prelude, invoke } = cuaBin(host.os);

  const wantComposite = opts.composite !== false && target.blockers.length > 0;
  const order = [...(wantComposite ? target.blockers.slice(0, 4) : []), target.window];
  const win = host.os === "windows";
  const script = [
    win ? `$ErrorActionPreference='Continue'` : `set +e`,
    prelude,
    ...(win ? [cuWinSession()] : []),
    ...order.map((w, i) => cuCaptureBlock(host.os, invoke, target.pid, w.window_id, i)),
    ...(win ? [`Stop-FleetCua`] : []),
  ].join("\n");

  const executed = await run(host, script, win ? "powershell" : "bash");
  const { images, rest } = takeInlineImages(executed.stdout);
  const raw = { ...executed, stdout: rest };
  const blocks = parseCaptureBlocks(raw.stdout);
  const byId = new Map(blocks.map((b) => [b.windowId, b]));
  const mainBlock = byId.get(target.window.window_id);

  const app: CuApp = { name: target.name, pid: target.pid };
  const window: CuWindow = {
    window_id: target.window.window_id, title: target.window.title, pid: target.pid,
    width: target.window.width, height: target.window.height,
  };
  const fail = (stderr: string): CuShotWindowResult => ({
    host: host.name, target, app, window, composited: [],
    result: { ...raw, ok: false, code: raw.code || 1, stderr: [raw.stderr, stderr].filter(Boolean).join("\n") },
  });
  const mainBytes = images.get(String(target.window.window_id));
  if (!mainBlock || !mainBytes) return fail(
    `cua-driver produced no requested window image for ${target.name} w${target.window.window_id}`
    + (raw.stdout.trim() ? `\n${raw.stdout.trim()}` : ""));

  const main = captureFromBlock(target.window, mainBlock.remotePath, mainBlock.body, target.capture);
  // The predicted size comes from get_config; the capture just reported the real
  // one. Prefer it, so a probe and any later bounds check are exact even if the
  // config read was the part that failed.
  target.capture = { ...target.capture, width: main.width, height: main.height };
  const extras = order.slice(0, -1).flatMap((w) => {
    const b = byId.get(w.window_id);
    return b && images.has(String(w.window_id)) ? [captureFromBlock(w, b.remotePath, b.body, cuCaptureSize(w, 0))] : [];
  });

  // The script already deleted every remote capture after printing it, so
  // delivery below is local-only: no scp pull and no cleanup round trip.
  const deliver = deps.deliver ?? deliverImage;
  const warning = cuBlockerNote(target);
  try {
    const { result: pull, path } = await deliver(host, main.remotePath, imageOut, { pull: inlinePull(host, mainBytes) });
    if (!pull.ok) return fail(`image pull failed: ${pull.stderr || `scp exit ${pull.code}`}`);
    await validateImageArtifact(path);
    main.localPath = path;

    const composited: CuWindowInfo[] = [];
    for (const extra of extras) {
      const staged = `${path}.blocker-${extra.window.window_id}.png`;
      const got = await deliver(host, extra.remotePath, staged,
        { pull: inlinePull(host, images.get(String(extra.window.window_id))!) });
      if (!got.result.ok) continue;
      extra.localPath = got.path;
      if (await (deps.composite ?? compositeWindows)(path, main, extra)) composited.push(extra.window);
      await rm(got.path, { force: true }).catch(() => {});
    }

    return {
      host: host.name, target, app, window, main, composited, warning,
      result: { ...raw, stdout: "" }, localImage: path,
    };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

/** Paste one owned popup onto the target window's capture at its true relative
 *  position, rescaled into the target's pixel space (each capture is downscaled
 *  by its own long edge, so the two are not in the same scale). Outlined and
 *  labeled so a composited dialog is never mistaken for part of the app.
 *  Best-effort: needs python3 + Pillow, same as the grid. */
export async function compositeWindows(
  basePath: string, base: CuCapture, overlay: CuCapture,
): Promise<boolean> {
  if (!overlay.localPath) return false;
  const sx = base.width / Math.max(1, base.bounds.width);
  const sy = base.height / Math.max(1, base.bounds.height);
  const spec = JSON.stringify({
    src: overlay.localPath,
    x: Math.round((overlay.bounds.x - base.bounds.x) * sx),
    y: Math.round((overlay.bounds.y - base.bounds.y) * sy),
    w: Math.max(1, Math.round(overlay.bounds.width * sx)),
    h: Math.max(1, Math.round(overlay.bounds.height * sy)),
    label: (overlay.window.title || "dialog").slice(0, 60),
  });
  const py = `
import json, sys
from PIL import Image, ImageDraw, ImageFont
base_path, spec = sys.argv[1], json.loads(sys.argv[2])
base = Image.open(base_path).convert("RGB")
over = Image.open(spec["src"]).convert("RGB").resize((spec["w"], spec["h"]), Image.LANCZOS)
x, y = spec["x"], spec["y"]
base.paste(over, (x, y))
d = ImageDraw.Draw(base)
d.rectangle([x, y, x + spec["w"] - 1, y + spec["h"] - 1], outline=(255, 60, 60), width=3)
font = None
for cand in ("/System/Library/Fonts/Menlo.ttc",
             "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
             "/usr/share/fonts/TTF/DejaVuSansMono.ttf"):
    try: font = ImageFont.truetype(cand, 12); break
    except Exception: pass
if font is None: font = ImageFont.load_default()
tag = "composited: " + spec["label"]
l, t, r, b = font.getbbox(tag)
th = b - t
# above the popup when there is room, otherwise inside its top edge — a dialog
# that covers the whole capture would push the label off-canvas entirely.
ty = y - th - 6 if y - th - 6 >= 0 else y + 2
d.rectangle([x, ty, x + (r - l) + 8, ty + th + 6], fill=(190, 30, 30))
d.text((x + 4, ty + 3), tag, fill=(255, 255, 255), font=font)
base.save(base_path)
`;
  const proc = Bun.spawn(["python3", "-c", py, basePath, spec], { stdout: "ignore", stderr: "pipe" });
  return await proc.exited === 0;
}

// ── verified actions (before/after bitmap hash instead of "unverifiable") ────

export type CuEffect = "changed" | "no_change" | "indeterminate";

export interface CuActResult extends CuResult {
  target: CuTarget;
  /** What the window's pixels actually did — the thing cua-driver's own
   *  `effect: "unverifiable"` never tells you. */
  effect: CuEffect;
  reason?: string;
  /** cua-driver's own reply to the action call, verbatim. */
  driverOutput: string;
  /** The control the action addressed, when it was addressed by label. */
  element?: CuElement;
  /** The perception region a region click hit, in its capture's pixels. */
  region?: CuRegion;
  /** Why the driver says the input was refused or not delivered. */
  refusal?: string;
  /** The request may have arrived, but the driver did not confirm it. */
  unconfirmed?: true;
  /** The addressed control's value read back after set_value / type_text, when
   *  the pixels alone could not confirm the input. */
  valueAfter?: string | null;
  hashes: string[];
  payload: Record<string, unknown>;
}

function cuHashBlock(os: Host["os"], invoke: string, pid: number, windowId: number, tag: string): string {
  const json = JSON.stringify({ pid, window_id: windowId, include_accessibility_tree: false });
  const args = ["get_window_state", json];
  if (os === "windows") return [
    `$out${tag} = Join-Path $env:TEMP ('fleet_cu_' + [guid]::NewGuid().ToString('N') + '.png')`,
    `$null = (${cuWinCall("get_window_state", json, `out${tag}`)} 2>&1)`,
    `$h${tag} = if (Test-Path -LiteralPath $out${tag}) { (Get-FileHash -LiteralPath $out${tag} -Algorithm SHA256).Hash } else { '' }`,
    `Write-Output ('${HASH_SENTINEL}${tag}|' + $h${tag})`,
  ].join("\n");
  return [
    `out${tag}="\${TMPDIR:-/tmp}/fleet_cu_$$_${tag}.png"; rm -f "$out${tag}"`,
    `${cuInvocation(args, os, invoke, `out${tag}`)} >/dev/null 2>&1`,
    `h${tag}="$(_fleet_hash "$out${tag}")"`,
    `echo "${HASH_SENTINEL}${tag}|$h${tag}"`,
  ].join("\n");
}

export interface CuInputOptions {
  settleMs?: number;
  imageOut?: string;
  space?: "window" | "screen";
  point?: { x: number; y: number; space?: "window" | "screen" };
  /** The window size the caller's pixels were read at; another size refuses before any input. */
  expectSize?: { width: number; height: number; pid?: number; capture?: { width: number; height: number } };
  /** Address a control by accessibility instead of by pixel. */
  element?: CuElementLocator;
  /** Address a click by a Cua Perception region of a fresh capture. */
  region?: CuRegionLocator;
}

function cuInputPayload(target: CuTarget, payload: Record<string, unknown>, opts: CuInputOptions): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new Error("action arguments must be a JSON object");
  for (const key of ["pid", "window_id", "target"])
    if (Object.hasOwn(payload, key)) throw new Error(`${key} is supplied by Fleet; select the target by app, PID, or window title`);
  if (payload.scope !== undefined && payload.scope !== "window")
    throw new Error("verified actions require window scope");
  if (payload.from_zoom !== undefined && payload.from_zoom !== false)
    throw new Error("verified actions use full-window coordinates; use raw cu for from_zoom");
  if (opts.space !== undefined && opts.space !== "window" && opts.space !== "screen")
    throw new Error("space must be window or screen");
  const full = { ...payload };
  for (const [xKey, yKey] of [["x", "y"], ["from_x", "from_y"], ["to_x", "to_y"]] as const) {
    if (!Object.hasOwn(payload, xKey) && !Object.hasOwn(payload, yKey)) continue;
    const x = payload[xKey], y = payload[yKey];
    if (typeof x !== "number" || typeof y !== "number")
      throw new Error(`${xKey} and ${yKey} must be given together as finite numbers`);
    const point = cuResolvePoint(target, x, y, opts.space ?? "window");
    full[xKey] = point.x;
    full[yKey] = point.y;
  }
  if (opts.point) Object.assign(full, cuResolvePoint(target, opts.point.x, opts.point.y, opts.point.space ?? opts.space ?? "window"));
  return { ...full, pid: target.pid, window_id: target.window.window_id };
}

interface CuRequestDeadline { end: number; hostExpiresAt?: number }

function cuRequestDeadline(ms: number): CuRequestDeadline {
  return { end: performance.now() + ms };
}

function cuSetHostCutoff(deadline: CuRequestDeadline, clock: CuSnapshot["clock"]): void {
  // The host sampled its own clock before we finished receiving the reply.
  // Adding only the time remaining at receipt is conservative even with a
  // fixed clock offset. The remote run converts this cutoff to monotonic time.
  if (clock) deadline.hostExpiresAt = Math.floor(clock.hostMs + deadline.end - clock.receivedAt - 1000);
}

function cuExecWithin(deadline: CuRequestDeadline, run: typeof exec = exec): typeof exec {
  return (host, command, shell, opts) => {
    const left = Math.floor(deadline.end - performance.now());
    if (left <= 0) throw new Error("desktop request deadline elapsed before dispatch; no input sent");
    return run(host, command, shell, { ...opts, timeoutMs: Math.min(opts?.timeoutMs ?? left, left) });
  };
}

function cuSettleMs(opts: CuInputOptions): number {
  const settle = opts.settleMs ?? 400;
  if (!Number.isInteger(settle) || settle < 0 || settle > 10000) throw new Error("settleMs must be an integer from 0 to 10000");
  return settle;
}

/** Run one input action against an exact (pid, window_id) and report what the
 *  window's pixels did.
 *
 *  Capture A, act, capture B. A == B is a definitive no-op in two captures. When
 *  they differ, a third capture separates "the action changed something" from
 *  "this window repaints on its own" (a clock, a spinner, playing video), which
 *  a single before/after hash would report as a false positive.
 *
 *  All of it is ONE ssh round trip; the captures are local to the host and cost
 *  ~1s each. That replaces the screenshot-after-every-action loop that
 *  `effect: "unverifiable"` forced. */
export async function cuAct(
  cfg: FleetConfig, sel: string, query: string, tool: string, payload: Record<string, unknown>,
  opts: CuInputOptions = {},
  deps: { exec?: typeof exec; deliver?: typeof deliverImage; snapshot?: typeof cuSnapshot; elements?: typeof cuElements } = {},
): Promise<CuActResult> {
  const host = resolveHosts(cfg, sel)[0]!;
  assertFeature([host], "cu", cfg);
  if (host.os === "windows" && (opts.element?.token || ["element_index", "element_token", "snapshot_id"].some((key) => Object.hasOwn(payload ?? {}, key))))
    throw new Error("Windows verified actions cannot use a saved element handle; use --label (and --role or --nth if needed)");
  if (opts.region) validateRegionLocator(opts.region);
  cuSettleMs(opts);
  const deadline = cuRequestDeadline(35_000);
  const bounded = { ...deps, deadline, exec: cuExecWithin(deadline, deps.exec) };
  const { target, snapshot } = await cuResolveTarget(cfg, sel, query, bounded);
  const { width, height } = target.window;
  if (opts.expectSize && (opts.expectSize.width !== width || opts.expectSize.height !== height))
    throw new Error(`the window is now ${width}x${height}, not ${opts.expectSize.width}x${opts.expectSize.height}; take a new image. No input sent.`);
  if (opts.expectSize) {
    const { pid, capture } = opts.expectSize;
    // `target.capture` is predicted and can round one pixel away from the real image.
    const rescaled = capture && (Math.abs(capture.width - target.capture.width) > 1 || Math.abs(capture.height - target.capture.height) > 1);
    if ((pid !== undefined && pid !== target.pid) || rescaled)
      throw new Error("The window owner or capture scale changed. Take a new image. No input sent.");
    const blocker = target.blockers.find(w => overlaps(target.window, w));
    if (blocker) throw new Error(`Window w${blocker.window_id} covers the target. Inspect it first. No input sent.`);
  }
  cuSetHostCutoff(deadline, snapshot.clock);
  if (opts.region) return cuConfirmClosed(cfg, sel, await cuActOnRegion(host, target, tool, payload, opts, bounded), bounded);
  let element: CuElement | undefined;
  let readElements: typeof cuElements | undefined;
  if (opts.element) {
    readElements = deps.elements ?? ((cfg, sel, query, options, lookup) =>
      cuElements(cfg, sel, query, options, { ...lookup, run: (cfg, sel, args) => cuRun(cfg, sel, args, undefined, { exec: bounded.exec }) }));
    if (opts.point || ["x", "y", "element_index", "element_token"].some((key) => Object.hasOwn(payload ?? {}, key)))
      throw new Error("address the control by element or by x,y — not both");
    if (host.os === "windows") {
      validateNamedElement(opts.element);
      const full = cuInputPayload(target, payload, opts);
      const input = { prelude: CU_WIN_ELEMENT, invoke: cuWinNamedCall(tool, full, opts.element), single: true };
      const acted = await cuActOnTarget(host, target, tool, full, opts, bounded, input);
      const confirmed = await cuConfirmClosed(cfg, sel, acted, bounded);
      return cuConfirmByValue(cfg, sel, query, tool, payload, confirmed, opts.element, readElements);
    }
    // A token needs no lookup; a label costs one tree read, projected host-side.
    element = opts.element.token && !opts.element.label && !opts.element.role
      ? { index: -1, token: opts.element.token, role: "", label: "", actions: [] }
      : cuPickElement((await readElements(cfg, sel, query, { filter: opts.element.label }, { target })).elements, opts.element);
    if (!element.token) throw new Error(`element #${element.index} has no element_token; update cua-driver`);
    payload = { ...payload, element_token: element.token };
  }
  const full = cuInputPayload(target, payload, opts);
  let result = await cuActOnTarget(host, target, tool, full, opts, bounded,
    element && element.index >= 0 ? elementSessionInput(tool, full, element) : undefined);
  result = await cuConfirmClosed(cfg, sel, result, bounded);
  if (!element || element.index < 0) return result;
  return cuConfirmByValue(cfg, sel, query, tool, payload, { ...result, element }, opts.element!, readElements);
}

function validateNamedElement(loc: CuElementLocator): void {
  if (!loc.label?.trim() && !loc.role?.trim()) throw new Error("an element needs a label or a role");
  if (loc.nth !== undefined && (!Number.isInteger(loc.nth) || loc.nth < 1)) throw new Error("--nth must be a positive integer");
}

const CU_ELEMENT_MARKER = "__FLEET_ELEMENT__";

// A Windows bitmap observation also publishes an empty snapshot and replaces
// the control cache. Resolve the label *after* the before-capture, and don't
// publish another observation between the tree and the action.
const CU_WIN_ELEMENT = String.raw`
function Write-FleetElementRefusal($code, $message) {
  Write-Output (@{status='refused'; refusal=@{code=$code; message=$message}} | ConvertTo-Json -Depth 4 -Compress)
  $global:LASTEXITCODE = 1
}
function Get-FleetWindowTree($target) {
  if ($script:fcuCli -or -not $script:fcuP) { throw 'a live cua-driver MCP session is required' }
  $argsJson = @{pid=$target.pid; window_id=$target.window_id; include_screenshot=$false} | ConvertTo-Json -Compress
  $reply = Invoke-FleetCua 'get_window_state' $argsJson
  if ($LASTEXITCODE -ne 0) { throw ($reply -join [Environment]::NewLine) }
  $state = $reply | ConvertFrom-Json -ErrorAction Stop
  if ($state.error -or $state.result.isError -or -not $state.result.structuredContent) { throw 'no structured tree in the driver reply' }
  return $state.result.structuredContent
}
function Find-FleetElement($state, $locator) {
  $label = ([string]$locator.label).Trim()
  $role = ([string]$locator.role).Trim() -creplace '^AX(?=[A-Z])', ''
  $rows = @($state.elements | Where-Object { $null -ne $_.element_index })
  $pool = @($rows | Where-Object {
    -not $role -or ( ([string]$_.role).Trim() -creplace '^AX(?=[A-Z])', '' ).Equals($role, [StringComparison]::OrdinalIgnoreCase)
  })
  if ($label) {
    $exact = @($pool | Where-Object { ([string]$_.label).Trim().Equals($label, [StringComparison]::OrdinalIgnoreCase) })
    if ($exact.Count) { $pool = $exact }
    else { $pool = @($pool | Where-Object { ([string]$_.label).IndexOf($label, [StringComparison]::OrdinalIgnoreCase) -ge 0 }) }
  }
  if (-not $pool.Count) { throw "no element matches label '$label' and role '$role'" }
  if ($null -ne $locator.nth) {
    if ($locator.nth -gt $pool.Count) { throw ('--nth must be from 1 to ' + $pool.Count) }
    return $pool[$locator.nth - 1]
  }
  if ($pool.Count -eq 1) { return $pool[0] }
  $choices = @($pool | Select-Object -First 12 | ForEach-Object { "  #$($_.element_index) $($_.role) '$($_.label)'" })
  throw (($pool.Count.ToString() + ' elements match; pass --role or --nth N:') + [Environment]::NewLine + ($choices -join [Environment]::NewLine))
}
function Invoke-FleetNamedInput([string]$encoded) {
  $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) | ConvertFrom-Json
  try { $state = Get-FleetWindowTree $request.payload }
  catch { Write-FleetElementRefusal 'tree_unavailable' ('could not read the target controls; nothing was sent: ' + $_.Exception.Message); return }
  try { $pick = Find-FleetElement $state $request.locator }
  catch { Write-FleetElementRefusal 'element_lookup_failed' ($_.Exception.Message + '; nothing was sent'); return }
  if (-not $pick.element_token) { Write-FleetElementRefusal 'element_token_unavailable' 'the selected control has no token; nothing was sent'; return }
  $request.payload | Add-Member -NotePropertyName element_token -NotePropertyValue $pick.element_token
  if ($request.reportElement) { Write-Output ('__FLEET_ELEMENT__' + ($pick | ConvertTo-Json -Depth 16 -Compress)) }
  Invoke-FleetCua $request.tool ($request.payload | ConvertTo-Json -Depth 100 -Compress)
}`;

function cuWinNamedCall(tool: string, payload: Record<string, unknown>, locator: CuElementLocator, reportElement = true): string {
  const encoded = Buffer.from(JSON.stringify({ tool, payload, locator, reportElement })).toString("base64");
  return `Invoke-FleetNamedInput '${encoded}'`;
}

/** On macOS (and Linux) the driver honours an element token only inside the
 *  session that read it: a token from a separate `get_window_state` call comes
 *  back `stale_element_token`, even straight from the newest snapshot. So a
 *  label-addressed action re-reads the tree and acts in ONE `cua-driver mcp`
 *  session, picking the control with the same role and label nearest to where
 *  the resolve found it. It prints the tool's JSON-RPC reply as-is; a control
 *  that is gone comes back as a refusal and nothing is sent. */
const ELEMENT_PY = String.raw`
import base64, json, os, subprocess, sys, threading, time
fcd, cfg = sys.argv[1], json.loads(base64.b64decode(sys.argv[2]).decode())
def refuse(code, message):
    print(json.dumps({"status": "refused", "refusal": {"code": code, "message": message}})); sys.exit(1)
deadline = float(os.environ["FLEET_CU_DISPATCH_UNTIL"])
def expired(): return time.monotonic() >= deadline
def refuse_deadline(): refuse("deadline_elapsed", "desktop request deadline elapsed before input; no input sent")
if expired(): refuse_deadline()
sock = None
try:
    for line in subprocess.run([fcd, "status"], capture_output=True, text=True, timeout=min(20, max(0.001, deadline-time.monotonic()))).stdout.splitlines():
        if line.strip().startswith("socket:"): sock = line.split(":", 1)[1].strip(); break
except Exception: pass
if expired(): refuse_deadline()
argv = [fcd, "mcp"] + (["--socket", sock] if sock else [])
p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
watchdog = threading.Timer(max(0, deadline-time.monotonic()), p.kill)
watchdog.daemon = True
watchdog.start()
n = [0]
${CU_PY_READ_RPC}
def call(method, params, mutation=False):
    n[0] += 1
    message = (json.dumps({"jsonrpc":"2.0", "id":n[0], "method":method, "params":params}) + "\n").encode()
    if mutation and expired(): refuse_deadline()
    try: p.stdin.write(message); p.stdin.flush()
    except OSError: return None, None
    return read_rpc_reply(p.stdout, n[0], method)
init, _ = call("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "fleet", "version": "1"}})
if expired(): refuse_deadline()
if not init or "result" not in init: p.kill(); refuse("session_unavailable", "cua-driver mcp did not initialize")
p.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); p.stdin.flush()
want = cfg["element"]
read = {"pid": cfg["args"]["pid"], "window_id": cfg["args"]["window_id"], "include_screenshot": False}
if want.get("label"): read["query"] = want["label"]
state, _ = call("tools/call", {"name": "get_window_state", "arguments": read})
if expired(): refuse_deadline()
sc = ((state or {}).get("result") or {}).get("structuredContent") or {}
def center(e):
    f = e.get("frame") or {}
    return (f.get("x", 0) + f.get("w", 0) / 2, f.get("y", 0) + f.get("h", 0) / 2)
wc = center(want)
same = [e for e in sc.get("elements") or [] if e.get("role") == want.get("role") and (e.get("label") or "") == (want.get("label") or "")]
if not same: p.kill(); refuse("element_not_found", "the control is no longer in the window; nothing was sent")
pick = min(same, key=lambda e: (center(e)[0] - wc[0]) ** 2 + (center(e)[1] - wc[1]) ** 2)
if not pick.get("element_token"): p.kill(); refuse("element_token_unavailable", "the selected control has no token; nothing was sent")
args = cfg["args"]
args.pop("snapshot_id", None)
args["element_token"] = pick["element_token"]
reply, raw = call("tools/call", {"name": cfg["tool"], "arguments": args}, mutation=True)
received_in_time = not expired()
try: p.stdin.close(); p.wait(1)
except (OSError, subprocess.TimeoutExpired): p.kill()
watchdog.cancel()
if raw is None or not received_in_time:
    print(json.dumps({"execution_state":"unknown", "message":"the driver did not acknowledge the input; inspect the window before issuing more input"})); sys.exit(125)
print(raw)
sys.exit(1 if reply.get("error") or (reply.get("result") or {}).get("isError") else 0)
`;

function elementSessionInput(tool: string, full: Record<string, unknown>, element: CuElement): { prelude: string; invoke: string; single: boolean } {
  const cfg = Buffer.from(JSON.stringify({ tool, args: full,
    element: { role: element.role, label: element.label, frame: element.frame } })).toString("base64");
  return {
    prelude: [
      `_fleet_element() {`,
      `  command -v python3 >/dev/null 2>&1 || { echo '{"status":"refused","refusal":{"code":"python3_missing","message":"python3 is required for a label-addressed action"}}'; return 1; }`,
      `  FLEET_CU_DISPATCH_UNTIL="$_fleet_dispatch_until" python3 -c ${shellQuote(ELEMENT_PY, "linux")} "$fcd" '${cfg}'`,
      `}`,
    ].join("\n"),
    invoke: "_fleet_element",
    single: true,
  };
}

/** A click addressed by a perception region. Capture, parse, pick and click run
 *  in one `cua-driver mcp` session inside the verified-action script, because a
 *  `capture_id` resolves nowhere else. The click carries that id and a point in
 *  the capture's own pixels; the driver maps it and consumes the capture. A
 *  failed parse or pick sends no input and throws. */
async function cuActOnRegion(
  host: Host, target: CuTarget, tool: string, payload: Record<string, unknown>,
  opts: CuInputOptions, deps: { exec?: typeof exec; deliver?: typeof deliverImage; deadline: CuRequestDeadline },
): Promise<CuActResult> {
  if (!["click", "right_click", "double_click"].includes(tool))
    throw new Error("a region addresses click, right_click, and double_click only");
  if (opts.element || opts.point || ["x", "y", "element_index", "element_token", "capture_id"].some((key) => Object.hasOwn(payload ?? {}, key)))
    throw new Error("address the click by region, by element, or by x,y — only one");
  const loc = opts.region!;
  const args = cuInputPayload(target, payload, { ...opts, point: undefined });
  const config = encodeRegionConfig({ pid: target.pid, window_id: target.window.window_id, options: {},
    pick: { ...(loc.text !== undefined ? { text: loc.text } : {}), ...(loc.at ? { at: { x: loc.at.x, y: loc.at.y } } : {}),
      ...(loc.kind ? { kind: loc.kind } : {}), ...(loc.nth !== undefined ? { nth: loc.nth } : {}) },
    click: { tool, args } });
  const input = host.os === "windows"
    ? { prelude: regionPs(), invoke: `Invoke-FleetRegions '${config}'` }
    : { prelude: [
        `_fleet_regions() {`,
        `  command -v python3 >/dev/null 2>&1 || { echo '${PV_SENTINEL}error|{"code":"session_unavailable","message":"python3 is required for perception"}'; return 3; }`,
        `  FLEET_CU_DISPATCH_UNTIL="$_fleet_dispatch_until" python3 -c ${shellQuote(REGION_PY, host.os)} "$fcd" '${config}'`,
        `}`,
      ].join("\n"), invoke: "_fleet_regions" };
  const r = await cuActOnTarget(host, target, tool, args, opts, deps, input);
  const events = parseRegionEvents(r.driverOutput);
  const parsed = events.regions;
  const fail = (message: string): never => { throw new Error(message + (r.result.stderr ? `\n${r.result.stderr}` : "")); };
  if (events.error?.code === "session_lost" || (r.unconfirmed && !events.click)) {
    const reason = events.error ? regionFailure(events.error, host.name)
      : "the click outcome is unknown; inspect the window before sending more input";
    return cuApplyInputReceipt({ ...r, region: events.pick?.region }, { kind: "unconfirmed", reason });
  }
  if (events.error) fail(regionFailure(events.error, host.name));
  if (!parsed) fail("the perception parse did not report; nothing was clicked" + (r.driverOutput ? `:\n${r.driverOutput}` : ""));
  if (!("regions" in parsed!)) fail(regionFailure(parsed as CuRegionError, host.name));
  const regions = (parsed as CuRegionParse).regions;
  if (!events.pick?.region) {
    // The remote rule refused; the local copy of it names the candidates.
    cuPickRegion(regions, loc);
    fail(`the region pick was refused on the host (${events.pick?.error ?? "no pick reported"}); nothing was clicked`);
  }
  const region = events.pick!.region!;
  const wire = events.click;
  const driverOutput = wire === undefined ? "" : cuReplyText(wire).trim();
  const receipt = wire === undefined
    ? { kind: "unconfirmed" as const, reason: "the click did not report; inspect the window before sending more input" }
    : cuInputReceipt(wire);
  const captureId = (events.capture as { capture_id?: string } | undefined)?.capture_id;
  return cuApplyInputReceipt({ ...r, region, driverOutput, result: { ...r.result, stdout: driverOutput },
    payload: { ...args, x: region.center.x, y: region.center.y, ...(captureId ? { capture_id: captureId } : {}) } }, receipt);
}

function regionFailure(error: CuRegionError, host: string): string {
  const hint = regionErrorHint(error.code, host);
  const outcome = error.code === "session_lost"
    ? "the click outcome is unknown; inspect the window before sending more input"
    : "nothing was clicked";
  return `perception ${error.code}: ${error.message}${error.detail ? ` (${error.detail})` : ""}; ${outcome}`
    + (hint ? `\n${hint}` : "");
}

/** A window captured before the input but not after it has usually closed: a
 *  Close button, an OK on a dialog, Alt+F4. One window listing tells that apart
 *  from a failed capture, and only this case pays for it. */
async function cuConfirmClosed(
  cfg: FleetConfig, sel: string, r: CuActResult, deps: { exec?: typeof exec; snapshot?: typeof cuSnapshot },
): Promise<CuActResult> {
  if (r.effect !== "indeterminate" || r.hashes.length !== 1 || r.refusal || !r.result.ok) return r;
  try {
    const snap = await (deps.snapshot ?? cuSnapshot)(cfg, sel, { exec: deps.exec });
    if (!snap.result.ok || snap.windows.some((w) => w.window_id === r.target.window.window_id)) return r;
  } catch { return r; }
  return { ...r, effect: "changed", reason: `the window closed (w${r.target.window.window_id} is no longer listed)` };
}

/** Text input into a control is checked by the control's value when the pixels
 *  cannot settle it: a field with a blinking caret or a live clock nearby reads
 *  `indeterminate`, and cua-driver's synthetic-events route reports
 *  `delivery_failed` for type_text whose every character arrived. The value
 *  must differ from the one read before the input and hold the text, so a
 *  field that already said it proves nothing. One extra tree read, only when
 *  the pixels did not already say `changed` or the driver refused. */
async function cuConfirmByValue(
  cfg: FleetConfig, sel: string, query: string, tool: string, payload: Record<string, unknown>,
  r: CuActResult, loc: CuElementLocator, elements: typeof cuElements = cuElements,
): Promise<CuActResult> {
  const text = tool === "set_value" ? payload.value : tool === "type_text" ? payload.text : undefined;
  const toggle = tool === "click" && r.element?.actions.includes("toggle") && typeof r.element.selected === "boolean";
  if (r.unconfirmed) return r;
  if (!r.element) return r;
  if (toggle) return cuConfirmToggle(cfg, sel, query, r, loc, elements);
  if (typeof text !== "string" || !text.trim() || (r.effect === "changed" && !r.refusal)) return r;
  let after: CuElement;
  try {
    after = cuPickElement((await elements(cfg, sel, query, { filter: loc.label }, { target: r.target })).elements,
      { label: loc.label, role: loc.role, nth: loc.nth });
  } catch { return r; }
  const was = String(r.element.value ?? "").trim();
  const now = String(after.value ?? "").trim();
  const want = text.trim();
  const arrived = now !== was && (tool === "set_value" ? now === want : now.includes(want));
  if (!arrived) return { ...r, valueAfter: after.value ?? null };
  const note = `the control now reads ${JSON.stringify(now.length > 80 ? now.slice(0, 77) + "..." : now)}`
    + (r.refusal ? ` although cua-driver said ${r.refusal}` : "") + " — confirmed by value, not pixels";
  const { refusal, ...rest } = r;
  let result = r.result;
  if (refusal && !result.ok) {
    // cuActOnTarget appends the refusal as the last stderr line when the exec
    // itself succeeded; only then is the refusal the sole reason for failure.
    const lines = result.stderr.split("\n");
    if (lines[lines.length - 1] === refusal)
      result = { ...result, ok: true, code: 0, stderr: lines.slice(0, -1).join("\n") };
    else return { ...r, valueAfter: after.value ?? null };
  }
  return { ...rest, effect: "changed", reason: note, valueAfter: after.value ?? null, result };
}

/** A click on a checkbox or toggle button is judged by its toggle state, read
 *  back, because a caret blinking elsewhere in the window makes the pixels
 *  report `changed` for a click that toggled nothing. */
async function cuConfirmToggle(
  cfg: FleetConfig, sel: string, query: string,
  r: CuActResult, loc: CuElementLocator, elements: typeof cuElements,
): Promise<CuActResult> {
  let after: CuElement;
  try {
    after = cuPickElement((await elements(cfg, sel, query, { filter: loc.label }, { target: r.target })).elements,
      { label: loc.label, role: loc.role, nth: loc.nth });
  } catch { return r; }
  if (typeof after.selected !== "boolean") return r;
  const label = JSON.stringify(r.element!.label);
  if (after.selected !== r.element!.selected) return { ...r, effect: "changed",
    reason: `${label} is now ${after.selected ? "on" : "off"} — confirmed by toggle state, not pixels` };
  if (r.refusal) return r;
  return { ...r, effect: "no_change",
    reason: `${label} is still ${after.selected ? "on" : "off"}`
      + (r.effect === "changed" ? " although the window's pixels moved" : "") };
}

export const CU_BATCH_TOOLS = [
  "click", "right_click", "double_click", "drag", "scroll", "press_key", "hotkey", "type_text", "set_value", "invoke_menu",
] as const;

export type CuBatchAction = {
  tool: typeof CU_BATCH_TOOLS[number];
  args?: Record<string, unknown>;
  space?: "window" | "screen";
  element?: Omit<CuElementLocator, "token">;
  delayMs?: number;
} | {
  tool: "verify_state";
  args: { expect: unknown[]; timeout_ms?: number; stable_samples?: number };
  space?: never;
  element?: never;
  delayMs?: never;
};

export interface CuBatchStep {
  index: number;
  tool: string;
  payload: Record<string, unknown>;
  status: "completed" | "verified" | "failed" | "not_run" | "unconfirmed";
  code: number | null;
  driverOutput: string;
  refusal?: string;
}

export interface CuBatchResult extends CuResult {
  target: CuTarget;
  effect: CuEffect;
  reason?: string;
  hashes: string[];
  actions: CuBatchStep[];
}

// Legacy Cua CLI tool successes are emitted with a checkmark; arbitrary text
// and empty output are not proof of acknowledgement.
const CU_LEGACY_INPUT_ACK = String.raw`^✅\s+\S`;

function cuBatchReplyCheck(os: Host["os"]): string {
  if (os === "windows") return [
    "function Test-FleetSatisfied($body) {",
    "  try { $reply = $body | ConvertFrom-Json -ErrorAction Stop } catch { return $false }",
    "  if ($reply.jsonrpc -eq '2.0') { return $reply.result.structuredContent.status -ceq 'satisfied' }",
    "  return $reply.status -ceq 'satisfied'",
    "}",
    "function Test-FleetInputRefusal($body) {",
    `  try { $reply = $body | ConvertFrom-Json -ErrorAction Stop } catch { return $body.TrimStart() -match '${CU_FOREGROUND_REFUSAL}' }`,
    "  if ($reply.jsonrpc -and $reply.error) { return $true }",
    "  if ($reply.jsonrpc -and $reply.result) { $reply = $reply.result }",
    "  if ($reply.isError -eq $true -or $reply.status -in @('refused', 'error', 'failed') -or $reply.refusal -or $reply.error) { return $true }",
    "  if ($reply.effect -eq 'refused') { return $true }",
    "  if ($reply.code -is [string] -and $reply.code -cmatch '^[a-z]+(_[a-z]+)+$' -and ($reply.PSObject.Properties.Name -contains 'suggestion' -or $reply.code -cmatch '_(not_found|required|invalid|denied|failed|unavailable)$')) { return $true }",
    "  if ($reply.escalation.reason -in @('delivery_failed', 'background_unavailable', 'foreground_unavailable', 'foreground_blocked') -or $reply.code -eq 'foreground_blocked') { return $true }",
    "  if ($reply.structuredContent -and (Test-FleetInputRefusal ($reply.structuredContent | ConvertTo-Json -Depth 100 -Compress))) { return $true }",
    "  foreach ($part in $reply.content) { if ($part.type -eq 'text' -and (Test-FleetInputRefusal $part.text)) { return $true } }",
    "  return $false",
    "}",
    "function Test-FleetExecutionUnknown($body) {",
    "  try { $reply = $body | ConvertFrom-Json -ErrorAction Stop } catch { return $false }",
    "  if ($reply.execution_state -ceq 'unknown') { return $true }",
    `  foreach ($part in @(${CU_REPLY_BRANCHES.map((field) => `$reply.${field}`).join(",")})) {`,
    "    if ($part -is [pscustomobject] -and (Test-FleetExecutionUnknown ($part | ConvertTo-Json -Depth 100 -Compress))) { return $true }",
    "  }",
    "  foreach ($part in $reply.content) { if ($part.type -eq 'text' -and (Test-FleetExecutionUnknown $part.text)) { return $true } }",
    "  return $false",
    "}",
    "function Test-FleetInputAcknowledged($body,$tool) {",
    `  try { $reply = $body | ConvertFrom-Json -ErrorAction Stop } catch { return $body.Trim() -match '${CU_LEGACY_INPUT_ACK}' }`,
    "  if ($reply.jsonrpc -eq '2.0') { if (-not $reply.result -or $reply.error) { return $false }; $reply = $reply.result }",
    "  if ($null -ne $reply.structuredContent) { return Test-FleetInputAcknowledged ($reply.structuredContent | ConvertTo-Json -Depth 100 -Compress) $tool }",
    "  if ($reply.status -in @('unknown','unconfirmed') -or $reply.effect -in @('unknown','unconfirmed')) { return $false }",
    "  if ($reply.status -in @('ok','success','completed','succeeded','delivered') -or $reply.effect -in @('confirmed','unverifiable') -or ($reply.ok -is [bool] -and $reply.ok)) { return $true }",
    "  if ($reply.verified -is [bool] -and -not $reply.verified) {",
    "    if ($tool -in @('press_key','hotkey') -and $reply.delivery_mode -cin @('background','foreground')) { return $true }",
    "    if ($tool -ceq 'scroll' -and $reply.path -ceq 'key_events') { return $true }",
    "  }",
    "  foreach ($part in $reply.content) { if ($part.type -eq 'text' -and (Test-FleetInputAcknowledged $part.text $tool)) { return $true } }",
    "  return $false",
    "}",
  ].join("\n");
  const parser = [
    "import json, re, subprocess, sys, time",
    "def text_parts(value):",
    "    parts = value.get('content')",
    "    return parts if isinstance(parts, list) else ()",
    "def execution_unknown(body):",
    "    try: value = json.loads(body)",
    "    except (ValueError, TypeError): return False",
    "    if not isinstance(value, dict): return False",
    "    if value.get('execution_state') == 'unknown': return True",
    `    if any(execution_unknown(json.dumps(value[key])) for key in ${JSON.stringify(CU_REPLY_BRANCHES)} if isinstance(value.get(key), dict)): return True`,
    "    return any(isinstance(part, dict) and part.get('type') == 'text' and execution_unknown(part.get('text')) for part in text_parts(value))",
    "def refused(body):",
    "    try: value = json.loads(body)",
    `    except (ValueError, TypeError): return bool(isinstance(body, str) and re.match(r'${CU_FOREGROUND_REFUSAL}', body.lstrip(), re.I))`,
    "    if not isinstance(value, dict): return False",
    "    if value.get('isError') is True or value.get('status') in ('refused', 'error', 'failed') or value.get('refusal') or value.get('error'): return True",
    "    if value.get('effect') == 'refused': return True",
    "    code = value.get('code')",
    "    if isinstance(code, str) and re.fullmatch('[a-z]+(_[a-z]+)+', code) and ('suggestion' in value or re.search('_(not_found|required|invalid|denied|failed|unavailable)$', code)): return True",
    "    escalation = value.get('escalation')",
    "    if code == 'foreground_blocked' or (isinstance(escalation, dict) and escalation.get('reason') in ('delivery_failed', 'background_unavailable', 'foreground_unavailable', 'foreground_blocked')): return True",
    "    if refused(json.dumps(value.get('structuredContent'))): return True",
    "    return any(isinstance(part, dict) and part.get('type') == 'text' and refused(part.get('text')) for part in text_parts(value))",
    "def acknowledged(body):",
    "    try: value = json.loads(body)",
    `    except (ValueError, TypeError): return isinstance(body, str) and bool(re.match(r'${CU_LEGACY_INPUT_ACK}', body.strip()))`,
    "    if not isinstance(value, dict): return False",
    "    if value.get('jsonrpc') == '2.0':",
    "        if 'error' in value or not isinstance(value.get('result'), dict): return False",
    "        value = value['result']",
    "    if value.get('structuredContent') is not None: return acknowledged(json.dumps(value['structuredContent']))",
    "    if value.get('status') in ('unknown', 'unconfirmed') or value.get('effect') in ('unknown', 'unconfirmed'): return False",
    "    if value.get('status') in ('ok', 'success', 'completed', 'succeeded', 'delivered') or value.get('effect') in ('confirmed', 'unverifiable') or value.get('ok') is True: return True",
    "    if value.get('verified') is False:",
    "        if tool in ('press_key','hotkey') and value.get('delivery_mode') in ('background','foreground'): return True",
    "        if tool == 'scroll' and value.get('path') == 'key_events': return True",
    "    return any(isinstance(part, dict) and part.get('type') == 'text' and acknowledged(part.get('text')) for part in text_parts(value))",
    "deadline, driver, tool = sys.argv[1:]",
    "payload = sys.stdin.buffer.read()",
    "left = float(deadline) - time.monotonic()",
    "if left <= 0: print('desktop request deadline elapsed before this call; it was not sent'); sys.exit(123)",
    "try:",
    "    call = subprocess.run([driver, tool], input=payload, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=left)",
    "except subprocess.TimeoutExpired as error:",
    "    sys.stdout.buffer.write(error.output or b''); sys.exit(124)",
    "sys.stdout.buffer.write(call.stdout)",
    "if time.monotonic() >= float(deadline): sys.exit(124)",
    "body = call.stdout.decode('utf-8', errors='replace')",
    "if tool != 'verify_state' and execution_unknown(body): sys.exit(125)",
    "if call.returncode: sys.exit(call.returncode if call.returncode > 0 else 124)",
    "if refused(body): sys.exit(1)",
    "if tool == 'verify_state':",
    "    try: value = json.loads(body)",
    "    except (ValueError, TypeError): sys.exit(1)",
    "    sys.exit(0 if isinstance(value, dict) and value.get('status') == 'satisfied' else 1)",
    "sys.exit(0 if acknowledged(body) else 125)",
  ].join("\n");
  return [
    "command -v python3 >/dev/null 2>&1 || { echo 'batch input not started: python3 is required to inspect driver refusals' >&2; exit 1; }",
    `_fleet_batch_call() { python3 -c ${shellQuote(parser, os)} "$_fleet_dispatch_until" "$fcd" "$1"; }`,
    `_fleet_batch_pause() { python3 -c 'import sys,time; time.sleep(min(float(sys.argv[2]), max(0, float(sys.argv[1])-time.monotonic())))' "$_fleet_dispatch_until" "$1"; }`,
  ].join("\n");
}

/** Execute a sequence against one exact window and stop on a refusal or on
 *  the first postcondition the driver cannot prove. A lost receipt is not a
 *  reason to replay potentially delivered input. */
export async function cuBatch(
  cfg: FleetConfig, sel: string, query: string, actions: CuBatchAction[],
  opts: Omit<CuInputOptions, "point"> = {},
  deps: { exec?: typeof exec; deliver?: typeof deliverImage; snapshot?: typeof cuSnapshot } = {},
): Promise<CuBatchResult> {
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > 100)
    throw new Error("batch requires 1 to 100 actions");
  cuSettleMs(opts);
  const deadline = cuRequestDeadline(100_000);
  const bounded = { ...deps, deadline, exec: cuExecWithin(deadline, deps.exec) };
  const host = resolveHosts(cfg, sel)[0]!;
  assertFeature([host], "cu", cfg);
  const win = host.os === "windows";
  let observes = false;
  let totalDelay = 0;
  for (const [index, step] of actions.entries()) {
    if (!step || typeof step !== "object" || Array.isArray(step)) throw new Error(`action ${index}: expected an object`);
    if (step.tool === "verify_state") {
      if (Object.keys(step).some((key) => key !== "tool" && key !== "args") || !step.args
        || Object.keys(step.args).some((key) => !["expect", "timeout_ms", "stable_samples"].includes(key)))
        throw new Error(`action ${index}: verify_state takes only expect, timeout_ms, and stable_samples`);
      const timeout = step.args.timeout_ms === undefined ? 0 : step.args.timeout_ms;
      validateCuVerify(step.args.expect, timeout, step.args.stable_samples);
      totalDelay += timeout;
      observes = true;
      continue;
    }
    for (const key of Object.keys(step))
      if (!["tool", "args", "space", "delayMs", "element"].includes(key)) throw new Error(`action ${index}: unknown field ${key}`);
    if (!(CU_BATCH_TOOLS as readonly string[]).includes(step.tool))
      throw new Error(`action ${index}: batch supports ${CU_BATCH_TOOLS.join(", ")} and verify_state; use raw cu for other tools`);
    if (step.element !== undefined) {
      if (!win) throw new Error(`action ${index}: named batch input currently requires Windows`);
      const loc = step.element;
      if (!loc || typeof loc !== "object" || Object.keys(loc).some((key) => !["label", "role", "nth"].includes(key))
        || (loc.label !== undefined && typeof loc.label !== "string") || (loc.role !== undefined && typeof loc.role !== "string"))
        throw new Error(`action ${index}: element takes only label, role, and nth`);
      validateNamedElement(loc);
      observes = true;
    }
    if (step.space !== undefined && step.space !== "window" && step.space !== "screen")
      throw new Error(`action ${index}: space must be window or screen`);
    const delay = step.delayMs === undefined ? 0 : step.delayMs;
    if (!Number.isInteger(delay) || delay < 0 || delay > 10000) throw new Error(`action ${index}: delayMs must be an integer from 0 to 10000`);
    totalDelay += delay;
  }
  if (totalDelay > 60000) throw new Error("batch delays and verify_state timeouts must total at most 60000 ms");
  if (new TextEncoder().encode(JSON.stringify(actions)).length > 256 * 1024)
    throw new Error("batch input exceeds 256 KiB");
  const { target, snapshot } = await cuResolveTarget(cfg, sel, query, bounded);
  cuSetHostCutoff(deadline, snapshot.clock);
  const prepared = actions.map((step, index) => {
    if (step.tool === "verify_state") return { ...step.args, include_screenshot: false,
      timeout_ms: step.args.timeout_ms ?? 0, stable_samples: step.args.stable_samples ?? 1,
      pid: target.pid, window_id: target.window.window_id };
    try {
      const args = cuInputPayload(target, step.args === undefined ? {} : step.args, { ...opts, space: step.space ?? opts.space });
      if (win && ["element_index", "element_token", "snapshot_id"].some((key) => Object.hasOwn(args, key)))
        throw new Error("Windows batches cannot use saved element handles; pass an element with label or role");
      if (observes && ["x", "y", "from_x", "from_y", "to_x", "to_y", "capture_id"].some((key) => Object.hasOwn(args, key)))
        throw new Error("batch observations can invalidate pixel coordinates; use named or keyboard input, or split the batch");
      if (step.tool === "drag" && ["from_x", "from_y", "to_x", "to_y"].some((key) => typeof args[key] !== "number"))
        throw new Error("drag requires from_x, from_y, to_x, and to_y");
      if (["click", "right_click", "double_click"].includes(step.tool)
        && !step.element && args.element_index === undefined && args.element_token === undefined && args.x === undefined)
        throw new Error("click requires x/y or an accessibility element handle");
      if (step.tool === "type_text" && typeof args.text !== "string") throw new Error("type_text requires text");
      if (step.tool === "press_key" && (typeof args.key !== "string" || !args.key)) throw new Error("press_key requires key");
      if (step.tool === "hotkey" && (!Array.isArray(args.keys) || args.keys.length < 2 || args.keys.some((key) => typeof key !== "string" || !key)))
        throw new Error("hotkey requires at least two key names");
      if (step.tool === "scroll" && !["up", "down", "left", "right"].includes(String(args.direction)))
        throw new Error("scroll requires direction up, down, left, or right");
      return args;
    } catch (error) { throw new Error(`action ${index}: ${error instanceof Error ? error.message : String(error)}`); }
  });
  const marker = `__FLEET_STEP_${crypto.randomUUID().replaceAll("-", "")}__`;
  const statements = actions.flatMap((step, index) => {
    const json = JSON.stringify(prepared[index]);
    const invocation = win
      ? (step.element ? cuWinNamedCall(step.tool, prepared[index]!, step.element, false) : cuWinCall(step.tool, json))
      : `printf '%s' ${shellQuote(json, host.os)} | _fleet_batch_call '${step.tool}'`;
    const delay = step.delayMs ?? 0;
    return win ? [
      `Write-Output '${marker}${index}|start'`,
      `$global:LASTEXITCODE = 0`,
      `$batchOutput = $null`,
      `${invocation} 2>&1 | Tee-Object -Variable batchOutput`,
      `$batchSucceeded = $?; $batchCode = $LASTEXITCODE`,
      `if ($null -eq $batchCode) { $batchCode = 0 }; if (-not $batchSucceeded -and $batchCode -eq 0) { $batchCode = 1 }`,
      ...(step.tool !== "verify_state" ? [`if (Test-FleetExecutionUnknown ($batchOutput -join "\n")) { $batchCode = 125 }`] : []),
      `if ($batchCode -eq 0 -and (Test-FleetInputRefusal ($batchOutput -join "\n"))) { $batchCode = 1 }`,
      ...(step.tool === "verify_state" ? [`if ($batchCode -eq 0 -and -not (Test-FleetSatisfied ($batchOutput -join "\n"))) { $batchCode = 1 }`] : []),
      ...(step.tool !== "verify_state" ? [`if ($batchCode -eq 0 -and -not (Test-FleetInputAcknowledged ($batchOutput -join "\n") '${step.tool}')) { $batchCode = 125 }`] : []),
      `Write-Output ("\n${marker}${index}|exit|" + $batchCode)`,
      `if ($batchCode -ne 0) { $global:LASTEXITCODE = $batchCode; return }`,
      ...(delay ? [`Start-Sleep -Milliseconds ([Math]::Min(${delay}, [Math]::Max(0, $script:fcuDeadline - $script:fcuReserve - $script:fcuClock.ElapsedMilliseconds)))`] : []),
    ] : [
      `printf '%s\\n' '${marker}${index}|start'`,
      invocation,
      'batch_code=$?',
      `printf '\\n%s%s\\n' '${marker}${index}|exit|' "$batch_code"`,
      `[ "$batch_code" -eq 0 ] || return "$batch_code"`,
      ...(delay ? [`_fleet_batch_pause ${(delay / 1000).toFixed(3)}`] : []),
    ];
  });
  const input = win
    ? { prelude: [cuBatchReplyCheck(host.os), ...(actions.some((step) => step.element) ? [CU_WIN_ELEMENT] : []),
      "function Invoke-FleetInputBatch {", ...statements, "$global:LASTEXITCODE = 0", "}"].join("\n"), invoke: "Invoke-FleetInputBatch" }
    : { prelude: [cuBatchReplyCheck(host.os), "_fleet_input_batch() {", ...statements, "return 0", "}"].join("\n"), invoke: "_fleet_input_batch" };
  let observed: CuActResult;
  try { observed = await cuActOnTarget(host, target, "batch", {}, opts, bounded, input); }
  catch (error) {
    observed = { host: host.name, target, effect: "indeterminate", hashes: [], payload: {}, driverOutput: "",
      result: { host: host.name, ok: false, code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) } };
  }
  const steps: CuBatchStep[] = actions.map((step, index) => ({
    index, tool: step.tool, payload: prepared[index]!, status: "unconfirmed", code: null, driverOutput: "",
  }));
  let current: CuBatchStep | undefined;
  let stoppedAt = /could not capture target before input|batch input not started:|deadline .*no input sent/.test(observed.result.stderr) ? -1 : undefined;
  for (const line of observed.driverOutput.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith(marker)) {
      const [index, event, code] = trimmed.slice(marker.length).split("|");
      const step = steps[Number(index)];
      if (!step) continue;
      if (event === "start") current = step;
      if (event === "exit" && /^-?\d+$/.test(code ?? "")) {
        step.code = Number(code);
        const receipt = step.tool === "verify_state" ? undefined : cuInputReceipt(step.driverOutput);
        if (step.code === 123) step.status = "not_run";
        else if (step.code === 124 || step.code === 125 || receipt?.kind === "unconfirmed") step.status = "unconfirmed";
        else if (step.code !== 0 || receipt?.kind === "refused") step.status = "failed";
        else step.status = step.tool === "verify_state" ? "verified" : "completed";
        if (step.status === "failed" && receipt?.kind === "refused") step.refusal = receipt.reason;
        if (step.status !== "verified" && step.status !== "completed") stoppedAt = step.index;
        current = undefined;
      }
    } else if (current) current.driverOutput += line + "\n";
  }
  for (const step of steps) {
    step.driverOutput = cuReplyText(step.driverOutput.trim()).trim();
    if (stoppedAt !== undefined && step.index > stoppedAt && step.status === "unconfirmed") step.status = "not_run";
  }
  const confirmed = steps.every((step) => step.status === "completed" || step.status === "verified");
  const result = { ...observed.result, stdout: steps.map((step) => `${step.index}: ${step.tool} ${step.status}`).join("\n"), ok: observed.result.ok && confirmed,
    code: observed.result.code || (confirmed ? 0 : 1) };
  if (steps.some((step) => step.status === "unconfirmed"))
    result.stderr = [result.stderr, "batch outcome is unconfirmed; inspect the window before issuing more input"].filter(Boolean).join("\n");
  return { host: host.name, target, effect: observed.effect, reason: observed.reason,
    hashes: observed.hashes, actions: steps, result, ...(observed.localImage ? { localImage: observed.localImage } : {}) };
}

async function cuActOnTarget(
  host: Host, target: CuTarget, tool: string, full: Record<string, unknown>,
  opts: CuInputOptions,
  deps: { exec?: typeof exec; deliver?: typeof deliverImage; deadline: CuRequestDeadline },
  input?: { prelude: string; invoke: string; single?: boolean },
): Promise<CuActResult> {
  const run = deps.exec ?? exec;
  const { prelude, invoke } = cuaBin(host.os);
  const win = host.os === "windows";
  const settle = cuSettleMs(opts);
  const actJson = JSON.stringify(full);
  const action = input?.invoke ?? (win ? cuWinCall(tool, actJson) : cuInvocation([tool, actJson], host.os, invoke));
  const sleep = win ? `Start-Sleep -Milliseconds ${settle}` : `sleep ${(settle / 1000).toFixed(3)}`;
  const hashOf = (tag: string) => cuHashBlock(host.os, invoke, target.pid, target.window.window_id, tag);
  const requestBudget = Math.floor(deps.deadline.end - performance.now()) - 1000;
  if (requestBudget <= settle * 2) throw new Error("desktop deadline cannot fit both settle delays; no input sent");
  const wantImage = Boolean(opts.imageOut);

  const script = win ? [
    `$ErrorActionPreference='Continue'`,
    prelude,
    cuWinSession(requestBudget, deps.deadline.hostExpiresAt),
    ...(input ? [input.prelude] : []),
    hashOf("A"),
    `if (-not $hA) { Stop-FleetCua; Remove-Item -LiteralPath $outA -Force -EA SilentlyContinue; Write-Error 'could not capture target before input; no input sent'; exit 1 }`,
    `Write-Output '${CAP_SENTINEL}act|'`,
    `$global:LASTEXITCODE = 0`,
    `$script:fcuReserve = ${settle * 2}`,
    `${action} 2>&1`,
    `$actSucceeded = $?; $actCode = $LASTEXITCODE`,
    `$script:fcuReserve = 0`,
    `if ($null -eq $actCode) { $actCode = 0 }; if (-not $actSucceeded -and $actCode -eq 0) { $actCode = 1 }`,
    `Write-Output '${END_SENTINEL}'`,
    sleep,
    hashOf("B"),
    `if ($hA -ne $hB) { ${sleep}`,
    hashOf("C"),
    `}`,
    `Stop-FleetCua`,
    `$keep = if ($outC) { $outC } else { $outB }`,
    // Hand the after-image back inline only when it was asked for; either way
    // the file is deleted here, so no call pays a round trip to clean up.
    wantImage
      ? emitImage(host.os, "keep", "after")
      : `Remove-Item -LiteralPath $keep -Force -EA SilentlyContinue`,
    `Remove-Item -LiteralPath $outA -Force -EA SilentlyContinue`,
    `if ($outC) { Remove-Item -LiteralPath $outB -Force -EA SilentlyContinue }`,
    `exit $actCode`,
  ].join("\n") : [
    `_fleet_hash() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" 2>/dev/null | cut -d' ' -f1; else shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1; fi; }`,
    prelude,
    ...(input ? [input.prelude] : []),
    ...(tool === "batch" || input ? [
      `_fleet_dispatch_until=$(python3 -c 'import sys,time; budget=int(sys.argv[1]); cutoff=int(sys.argv[2]); print(time.monotonic()+min(budget, cutoff-time.time_ns()//1000000)/1000 if cutoff else time.monotonic()+budget/1000)' ${requestBudget - settle * 2} ${deps.deadline.hostExpiresAt === undefined ? 0 : deps.deadline.hostExpiresAt - settle * 2}) || exit 1`,
    ] : []),
    ...(tool !== "batch" && !input ? [`SECONDS=0`] : []),
    hashOf("A"),
    `[ -n "$hA" ] || { echo 'could not capture target before input' >&2; exit 1; }`,
    ...(tool !== "batch" && !input ? [
      `[ "$SECONDS" -lt ${Math.floor((requestBudget - settle * 2) / 1000)} ]${deps.deadline.hostExpiresAt === undefined ? "" : ` && [ "$(date +%s)" -lt ${Math.floor((deps.deadline.hostExpiresAt - settle * 2) / 1000)} ]`} || { rm -f "$outA"; echo 'desktop deadline cannot fit both settle delays; no input sent' >&2; exit 123; }`,
    ] : []),
    `echo '${CAP_SENTINEL}act|'`,
    `${action} 2>&1`,
    `act_code=$?`,
    `echo '${END_SENTINEL}'`,
    sleep,
    hashOf("B"),
    `keep="$outB"`,
    `if [ "$hA" != "$hB" ]; then ${sleep}`,
    hashOf("C"),
    `keep="$outC"; rm -f "$outB"`,
    `fi`,
    `rm -f "$outA"`,
    wantImage
      ? emitImage(host.os, "keep", "after")
      : `rm -f "$keep"`,
    `exit "$act_code"`,
  ].join("\n");

  const executed = await run(host, script, win ? "powershell" : "bash");
  const { images, rest } = takeInlineImages(executed.stdout);
  const raw = { ...executed, stdout: rest };
  const hash = (tag: string) => {
    const line = raw.stdout.split("\n").find((l) => l.trim().startsWith(`${HASH_SENTINEL}${tag}|`));
    return line ? line.trim().slice(HASH_SENTINEL.length + tag.length + 1) : "";
  };
  const [hA, hB, hC] = [hash("A"), hash("B"), hash("C")];
  // The action's own reply is framed by the same sentinels as a capture block,
  // with an empty path where a capture would name its PNG.
  const blocks = parseCaptureBlocks(raw.stdout);
  let body = (blocks.find((b) => !b.remotePath) ?? blocks[0])?.body.trim() ?? "";
  let element: CuElement | undefined;
  if (input?.single && body.startsWith(CU_ELEMENT_MARKER)) {
    const newline = body.indexOf("\n");
    const selected = body.slice(CU_ELEMENT_MARKER.length, newline < 0 ? body.length : newline);
    element = parseCuElements(`{"elements":[${selected}]}`, target).elements[0];
    body = newline < 0 ? "" : body.slice(newline + 1).trim();
  }
  // A batch frames each step's reply itself and unwraps them per step.
  const driverOutput = input && !input.single ? body : cuReplyText(body).trim();

  let effect: CuEffect = "indeterminate";
  let reason: string | undefined;
  if (!hA || !hB) {
    reason = "a window capture failed, so the before/after comparison could not run";
  } else if (hA === hB) {
    effect = "no_change";
  } else if (!hC) {
    reason = "the settling capture failed, so the pixel change could not be verified";
  } else if (hB !== hC) {
    reason = "the window is still repainting on its own (animation, video, a live clock)"
      + " — the pixels moved, but not provably because of this action";
  } else {
    effect = "changed";
  }

  // An exit code of 0 is not delivery: the driver reports a background input
  // the app dropped as `escalation: delivery_failed` in an otherwise normal
  // reply. Batch already stops on that; a single action fails on it too.
  const single = !input || input.single;
  const lostTransport = !raw.ok && (raw.timedOut || raw.code === 255) && blocks.some((block) => !block.remotePath);
  const receipt = lostTransport || (single && raw.code === 125)
    ? { kind: "unconfirmed" as const, reason: CU_INSPECT_BEFORE_INPUT }
    : single ? cuInputReceipt(body) : undefined;
  const base = cuApplyInputReceipt({
    host: host.name, target, effect, reason, driverOutput,
    ...(element ? { element } : {}),
    hashes: [hA, hB, hC].filter(Boolean),
    payload: element ? { ...full, element_token: element.token } : full,
    result: { ...raw, stdout: driverOutput },
  }, receipt);

  if (!opts.imageOut) return base;
  const bytes = images.get("after");
  if (!bytes) return { ...base, result: { ...base.result, ok: false, code: base.result.code || 1,
    stderr: [base.result.stderr, "cua-driver produced no requested after-image"].filter(Boolean).join("\n") } };
  try {
    const { result: pull, path } = await (deps.deliver ?? deliverImage)(host, "inline", opts.imageOut,
      { pull: inlinePull(host, bytes) });
    if (!pull.ok) return { ...base, result: { ...base.result, ok: false, code: base.result.code || pull.code || 1, stderr:
      [base.result.stderr, `image pull failed: ${pull.stderr}`].filter(Boolean).join("\n") } };
    await validateImageArtifact(path);
    return { ...base, localImage: path };
  } catch (error) {
    return { ...base, result: { ...base.result, ok: false, code: base.result.code || 1,
      stderr: [base.result.stderr, `image delivery failed: ${error instanceof Error ? error.message : String(error)}`].filter(Boolean).join("\n") } };
  }
}

// ── output shaping: don't ship kilobytes that say nothing ───────────────────

/** `get_window_state` returns its full envelope even when the UIA walk found
 *  nothing — 391 KB of empty tree with `degraded: true`, `element_count: 0`. The
 *  diagnostic is the only part that carries information, and the one thing the
 *  caller most needs to know (element addressing is unavailable here, use
 *  pixels) was never stated at all. Collapse it and say so. */
export function compactCuOutput(
  args: string[], result: ExecResult,
): { result: ExecResult; suppressedBytes: number } {
  if (!result.ok || args[0] !== "get_window_state") return { result, suppressedBytes: 0 };
  let json: any;
  try { json = extractJson(result.stdout); } catch { return { result, suppressedBytes: 0 }; }
  if (!json || typeof json !== "object") return { result, suppressedBytes: 0 };

  const count = Number(json.element_count ?? json.total_element_count ?? json.returned_element_count ?? NaN);
  const degraded = json.degraded === true;
  if (!degraded && !(Number.isFinite(count) && count === 0)) return { result, suppressedBytes: 0 };

  const b = json.window_bounds ?? {};
  const lines = [
    `get_window_state: degraded — ${Number.isFinite(count) ? count : 0} accessibility elements`
    + (json.degraded_reason ? ` (${json.degraded_reason})` : ""),
    `  window: ${json.app_name ?? "?"} · pid ${json.pid ?? "?"} · window_id ${json.window_id ?? "?"}`
    + (json.window_title ? ` · ${json.window_title}` : ""),
    `  bounds: ${b.width ?? "?"}x${b.height ?? "?"} at (${b.x ?? "?"},${b.y ?? "?"})`
    + (json.screenshot_width ? ` · screenshot ${json.screenshot_width}x${json.screenshot_height}` : ""),
    json.screenshot_file_path ? `  screenshot: ${json.screenshot_file_path}` : "",
    `  element_index / element_token are UNAVAILABLE for this window. Address it with`,
    `  pixel x,y read off the screenshot (fleet cu <host> shot-window <app> --grid).`,
  ].filter(Boolean);
  const suppressedBytes = Math.max(0, result.stdout.length - lines.join("\n").length);
  return {
    result: { ...result, stdout: `${lines.join("\n")}\n  (${suppressedBytes} bytes of empty tree suppressed; --full to see it)` },
    suppressedBytes,
  };
}

/** `describe <tool>` output trimmed to what a caller needs to build one call:
 *  the name, the first sentences of the description, and the schema's field
 *  names with one-line summaries. The full text is ~2 KB of prose per tool and
 *  its advice is written for the general case, not the window in front of you. */
export function briefDescribe(
  stdout: string, opts: { elementsAvailable?: boolean } = {},
): string {
  const nameLine = stdout.split("\n").find((l) => l.trim().startsWith("name:"))?.trim() ?? "";
  const descStart = stdout.indexOf("description:");
  const schemaStart = stdout.indexOf("input_schema:");
  const prose = descStart >= 0
    ? stdout.slice(descStart + "description:".length, schemaStart < 0 ? undefined : schemaStart).trim()
    : "";
  let sentences = prose.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/);
  // The stock prose pushes element_index hard. On a window whose UIA tree is
  // empty that advice cannot be followed at all, so when the caller has told us
  // which window they mean (and it has no tree), drop it rather than print it
  // directly under a line saying the opposite.
  const dropped = opts.elementsAvailable === false;
  if (dropped) sentences = sentences.filter((line) => !/element_index|element_token/i.test(line));
  const summary = sentences.slice(0, 3).join(" ");

  const out = [nameLine, "", summary,
    ...(dropped ? ["", "(element-addressing guidance removed: the probed window exposes no UIA tree;"
      + " use pixel x,y)"] : [])];
  if (schemaStart >= 0) {
    try {
      const schema = extractJson(stdout.slice(schemaStart));
      const required: string[] = Array.isArray(schema?.required) ? schema.required : [];
      const props = schema?.properties ?? {};
      out.push("", `fields${required.length ? ` (required: ${required.join(", ")})` : ""}:`);
      for (const [key, value] of Object.entries<any>(props)) {
        if (dropped && /^(element_index|element_token|snapshot_id)$/.test(key)) continue;
        const type = Array.isArray(value?.enum) ? value.enum.join("|") : value?.type ?? "?";
        const one = String(value?.description ?? "").replace(/\s+/g, " ").split(/(?<=[.!?])\s/)[0] ?? "";
        out.push(`  ${key} <${type}>${one ? ` — ${one.slice(0, 110)}` : ""}`);
      }
    } catch { out.push("", stdout.slice(schemaStart).trim()); }
  }
  return out.join("\n").trim();
}

/** Whether element addressing is actually available on one window, so the
 *  advice a caller reads matches the target in front of them instead of the
 *  general case. Costs one cheap tree-only call (no screenshot). */
export async function cuElementSupport(
  cfg: FleetConfig, sel: string, query: string,
  deps: { run?: typeof cuRun; snapshot?: typeof cuSnapshot } = {},
): Promise<{ target: CuTarget; elements: number; available: boolean; note: string }> {
  const { target } = await cuResolveTarget(cfg, sel, query, { snapshot: deps.snapshot });
  const probe = async (cap?: number) => {
    const { result } = await (deps.run ?? cuRun)(cfg, sel, ["get_window_state", JSON.stringify({
      pid: target.pid, window_id: target.window.window_id, include_screenshot: false,
      ...(cap ? { max_elements: cap } : {}),
    })]);
    try {
      const json = extractJson(result.stdout);
      const count = Number(json?.total_element_count ?? json?.element_count
        ?? (Array.isArray(json?.elements) ? json.elements.length : 0)) || 0;
      return { elements: count, degraded: json?.degraded === true };
    } catch { return { elements: 0, degraded: false }; }   // treated as unavailable below
  };
  // The cap counts every node walked, containers included, so a deep window can
  // exhaust 40 before its first control. Only an uncapped walk proves "none".
  let { elements, degraded } = await probe(40);
  if (!elements || degraded) ({ elements, degraded } = await probe());
  const available = elements > 0 && !degraded;
  const where = `${target.name} w${target.window.window_id}`;
  return {
    target, elements, available,
    note: available
      ? `element_index: available for ${where} (${elements}+ elements) — prefer it over pixels.`
      : `element_index: UNAVAILABLE for ${where} (UIA tree empty). Use pixel x,y; `
        + `element_index and element_token cannot resolve on this window.`,
  };
}

// ── element-first control: address controls by name, verify by state ───────
// Pixels are the fallback, not the interface. `get_window_state` without a
// screenshot returns the window's accessibility tree with one opaque
// `element_token` per actionable control, and every input tool accepts that
// token in place of x,y. The daemon keeps its element cache across separate
// CLI processes, so a token read in one Fleet call still resolves in the next
// (and survives the screenshot-only captures a verified action takes).

export interface CuElement {
  index: number;
  /** Opaque per-snapshot handle; pass it back as `element_token`. */
  token?: string;
  role: string;
  label: string;
  value?: string | null;
  enabled?: boolean;
  selected?: boolean;
  /** Accessibility patterns the control exposes: invoke, set_value, expand, … */
  actions: string[];
  /** Desktop-space bounds, as the driver reports them. */
  frame?: { x: number; y: number; w: number; h: number };
  /** Frame center in window-local screenshot pixels: the pixel fallback for a
   *  control whose accessibility action the app ignores. */
  center?: { x: number; y: number };
  depth?: number;
}

export interface CuElements extends CuResult {
  target: CuTarget;
  snapshotId?: string;
  /** Elements in the whole snapshot, before any filter projection. */
  total: number;
  elements: CuElement[];
  /** False when the accessibility walk found nothing to address. */
  available: boolean;
  /** Set when `maxElements` stopped the walk before it reached any control.
   *  cua-driver counts every node it walks, containers included, so a small
   *  cap returns nothing from a window whose controls are all addressable. */
  bounded?: boolean;
}

/** `get_window_state` structured output → typed elements. Pure. */
export function parseCuElements(stdout: string, target: CuTarget): Omit<CuElements, "host" | "result"> {
  let json: any;
  try { json = extractJson(stdout); } catch { return { target, total: 0, elements: [], available: false }; }
  const rows: any[] = Array.isArray(json?.elements) ? json.elements : [];
  const win = target.window;
  const elements = rows.flatMap((row): CuElement[] => {
    const index = Number(row?.element_index);
    if (!Number.isInteger(index)) return [];
    const f = row.frame && typeof row.frame === "object" ? row.frame : undefined;
    const frame = f && [f.x, f.y, f.w, f.h].every((v) => Number.isFinite(Number(v)))
      ? { x: Number(f.x), y: Number(f.y), w: Number(f.w), h: Number(f.h) } : undefined;
    let center: CuElement["center"];
    if (frame && frame.w > 0 && frame.h > 0) {
      const cx = frame.x + frame.w / 2, cy = frame.y + frame.h / 2;
      // Only a frame that sits inside the window is trusted as desktop space.
      if (cx >= win.x && cy >= win.y && cx < win.x + win.width && cy < win.y + win.height) {
        try { center = cuResolvePoint(target, cx, cy, "screen"); } catch { center = undefined; }
      }
    }
    return [{
      index,
      token: typeof row.element_token === "string" ? row.element_token : undefined,
      role: String(row.role ?? ""),
      label: String(row.label ?? ""),
      value: row.value === undefined ? undefined : row.value === null ? null : String(row.value),
      enabled: typeof row.enabled === "boolean" ? row.enabled : undefined,
      selected: typeof row.selected === "boolean" ? row.selected : undefined,
      actions: Array.isArray(row.actions) ? row.actions.map(String) : [],
      frame, center,
      depth: Number.isFinite(Number(row.depth)) ? Number(row.depth) : undefined,
    }];
  });
  const total = Number(json?.total_element_count ?? json?.element_count ?? elements.length) || 0;
  return {
    target, elements, total,
    snapshotId: typeof json?.snapshot_id === "string" ? json.snapshot_id : undefined,
    available: total > 0 && json?.degraded !== true,
  };
}

/** Read a window's addressable controls without taking a screenshot.
 *  `filter` is the driver's own case-insensitive projection, so a large tree
 *  is narrowed host-side instead of shipped whole. */
export async function cuElements(
  cfg: FleetConfig, sel: string, query: string,
  opts: { filter?: string; maxElements?: number; maxDepth?: number } = {},
  deps: { run?: typeof cuRun; snapshot?: typeof cuSnapshot; target?: CuTarget } = {},
): Promise<CuElements> {
  const target = deps.target ?? (await cuResolveTarget(cfg, sel, query, { snapshot: deps.snapshot })).target;
  const args: Record<string, unknown> = {
    pid: target.pid, window_id: target.window.window_id, include_screenshot: false,
  };
  if (opts.filter) args.query = opts.filter;
  if (opts.maxElements !== undefined) args.max_elements = opts.maxElements;
  if (opts.maxDepth !== undefined) args.max_depth = opts.maxDepth;
  const response = await (deps.run ?? cuRun)(cfg, sel, ["get_window_state", JSON.stringify(args)]);
  if (!response.result.ok) return { ...response, target, total: 0, elements: [], available: false };
  const parsed = parseCuElements(response.result.stdout, target);
  return { ...response, ...parsed, ...(!parsed.available && opts.maxElements !== undefined ? { bounded: true } : {}) };
}

// ── Cua Perception: regions read from pixels ────────────────────────────────
// For windows whose accessibility walk finds nothing (canvases, games, remote
// desktops), the optional cua-perception extension parses one capture into
// text and icon regions. See src/perception.ts for the session rule.

export interface CuRegions extends CuResult {
  target: CuTarget;
  captureId?: string;
  /** The capture's pixel size; region bounds are in these pixels. */
  width: number;
  height: number;
  regions: CuRegion[];
  /** Regions before the text filter. */
  total: number;
  parser?: string;
  durationMs?: number;
  warnings: string[];
  error?: CuRegionError;
  hint?: string;
}

/** Capture one window and parse it into regions, in one driver session. The
 *  filter keeps regions whose OCR text contains it. With `imageOut`, the parsed
 *  capture itself comes back, so its pixels are the ones the bounds index. */
export async function cuRegions(
  cfg: FleetConfig, sel: string, query: string,
  opts: CuRegionParseOptions & { filter?: string; imageOut?: string } = {},
  deps: { exec?: typeof exec; deliver?: typeof deliverImage; snapshot?: typeof cuSnapshot } = {},
): Promise<CuRegions> {
  const options = validateRegionOptions(opts);
  const host = resolveHosts(cfg, sel)[0]!;
  assertFeature([host], "cu", cfg);
  const run = deps.exec ?? exec;
  const { target } = await cuResolveTarget(cfg, sel, query, { snapshot: deps.snapshot, exec: deps.exec });
  const { prelude } = cuaBin(host.os);
  const config = encodeRegionConfig({ pid: target.pid, window_id: target.window.window_id, options });
  const win = host.os === "windows";
  const script = win ? [
    `$ErrorActionPreference='Continue'`,
    prelude,
    cuWinSession(),
    regionPs(),
    opts.imageOut ? `$fleetRegionShot = Join-Path $env:TEMP ('fleet_pv_' + [guid]::NewGuid().ToString('N') + '.png')` : `$fleetRegionShot = $null`,
    `Invoke-FleetRegions '${config}'`,
    `$rc = $LASTEXITCODE`,
    `Stop-FleetCua`,
    emitImage(host.os, "fleetRegionShot", "regions"),
    `exit $rc`,
  ].join("\n") : [
    prelude,
    `command -v python3 >/dev/null 2>&1 || { echo '${PV_SENTINEL}error|{"code":"session_unavailable","message":"python3 is required for perception"}'; exit 3; }`,
    // A private mktemp directory, not a guessable name in a shared /tmp.
    opts.imageOut ? `fleet_pv_dir="$(mktemp -d "\${TMPDIR:-/tmp}/fleet_pv.XXXXXX")" || exit 1; shot="$fleet_pv_dir/shot.png"` : `shot=""`,
    `python3 -c ${shellQuote(REGION_PY, host.os)} "$fcd" '${config}' \${shot:+"$shot"}`,
    `rc=$?`,
    emitImage(host.os, "shot", "regions"),
    `[ -z "\${fleet_pv_dir:-}" ] || rm -rf -- "$fleet_pv_dir"`,
    `exit $rc`,
  ].join("\n");
  const executed = await run(host, script, win ? "powershell" : "bash");
  const { images, rest } = takeInlineImages(executed.stdout);
  const events = parseRegionEvents(rest);
  const base = { host: host.name, target, width: 0, height: 0, regions: [] as CuRegion[], total: 0, warnings: [] as string[] };
  const failed = (error: CuRegionError): CuRegions => {
    const hint = regionErrorHint(error.code, host.name);
    return { ...base, error, ...(hint ? { hint } : {}), captureId: events.capture?.capture_id,
      result: { ...executed, stdout: "", ok: false, code: executed.code || 1,
        stderr: [executed.stderr, `perception ${error.code}: ${error.message}`, hint].filter(Boolean).join("\n") } };
  };
  if (events.error) return failed(events.error);
  if (!events.regions) return failed({ code: "no_reply", message: rest.trim() || executed.stderr.trim() || "the parse did not report" });
  if (!("regions" in events.regions)) return failed(events.regions);
  const parsed = events.regions;
  const q = opts.filter?.toLowerCase().split(/\s+/).filter(Boolean).join(" ");
  const regions = q ? parsed.regions.filter((r) => r.text?.toLowerCase().split(/\s+/).filter(Boolean).join(" ").includes(q)) : parsed.regions;
  const out: CuRegions = { ...base, captureId: parsed.captureId, width: parsed.width, height: parsed.height,
    regions, total: parsed.regions.length, warnings: parsed.warnings,
    ...(parsed.parser ? { parser: parsed.parser } : {}), ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
    result: { ...executed, stdout: "" } };
  if (!opts.imageOut) return out;
  const bytes = images.get("regions");
  if (!bytes) return { ...out, result: { ...out.result, ok: false, code: 1,
    stderr: [out.result.stderr, "cua-driver produced no capture image"].filter(Boolean).join("\n") } };
  const { result: pull, path } = await (deps.deliver ?? deliverImage)(host, "inline", opts.imageOut, { pull: inlinePull(host, bytes) });
  if (!pull.ok) return { ...out, result: { ...out.result, ok: false, code: pull.code || 1, stderr: `image pull failed: ${pull.stderr}` } };
  await validateImageArtifact(path);
  return { ...out, localImage: path };
}

export interface CuPerceptionAction { host: string; os: Host["os"]; action: "install" | "status" | "remove"; result: ExecResult; }

/** Check, install, or remove the cua-perception extension on every host a
 *  selector resolves to. Install downloads the signed release on the host
 *  itself (~420 MB), checks SHA256SUMS, and refuses a catalog the driver does
 *  not report as publisher-verified. The extension includes an AGPL-3.0
 *  component; nothing installs it implicitly. */
export async function cuPerception(
  cfg: FleetConfig, sel: string, action: "install" | "status" | "remove", opts: { version?: string } = {},
  deps: { exec?: typeof exec } = {},
): Promise<CuPerceptionAction[]> {
  const run = deps.exec ?? exec;
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "cu", cfg);
  for (const h of hosts) if (h.android) throw new Error(`${h.name} is an Android host; cua-perception runs on desktops`);
  const scripts = hosts.map((h) => perceptionScript(h.os, action, opts.version));
  return Promise.all(hosts.map(async (h, i) => ({
    host: h.name, os: h.os, action, result: await run(h, scripts[i]!, h.os === "windows" ? "powershell" : "bash"),
  })));
}

/** Roles match without case or macOS's `AX` prefix, so `--role Button` finds
 *  Windows' `Button` and macOS's `AXButton` alike. */
export function sameRole(a: string, b: string): boolean {
  const norm = (r: string) => r.trim().replace(/^AX(?=[A-Z])/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** How a caller names one control: its token, or its label (plus role / nth
 *  to break a tie). */
export interface CuElementLocator { token?: string; label?: string; role?: string; nth?: number }

/** Pick exactly one element, or explain why not. Exact label beats substring;
 *  an ambiguous match lists the candidates with their tokens instead of
 *  guessing, because the wrong "OK" button is worse than none. Pure. */
export function cuPickElement(elements: CuElement[], loc: CuElementLocator): CuElement {
  if (loc.token) {
    const hit = elements.find((e) => e.token === loc.token);
    if (hit) return hit;
    throw new Error(`no element with token ${loc.token} in this snapshot; list them with: fleet cu <host> elements <target>`);
  }
  const label = loc.label?.trim().toLowerCase();
  const role = loc.role?.trim().toLowerCase();
  if (!label && !role) throw new Error("an element needs a token, a label, or a role");
  const byRole = role ? elements.filter((e) => sameRole(e.role, role)) : elements;
  const exact = label === undefined ? byRole : byRole.filter((e) => e.label.trim().toLowerCase() === label);
  const pool = exact.length ? exact
    : label === undefined ? [] : byRole.filter((e) => e.label.toLowerCase().includes(label));
  const describe = (e: CuElement) => `${e.token ?? `#${e.index}`} ${e.role} "${e.label}"`
    + (e.enabled === false ? " (disabled)" : "");
  const what = [role && `role ${loc.role}`, label !== undefined && `label "${loc.label}"`].filter(Boolean).join(" and ");
  if (!pool.length) {
    const near = elements.slice(0, 12).map(describe).join("\n  ");
    throw new Error(`no element with ${what}` + (near ? `; some that exist:\n  ${near}` : ""));
  }
  if (loc.nth !== undefined) {
    if (!Number.isInteger(loc.nth) || loc.nth < 1 || loc.nth > pool.length)
      throw new Error(`--nth must be from 1 to ${pool.length} for ${what}`);
    return pool[loc.nth - 1]!;
  }
  if (pool.length === 1) return pool[0]!;
  throw new Error(`${pool.length} elements match ${what}; pass --role, --nth N, or --element TOKEN:\n  `
    + pool.slice(0, 12).map(describe).join("\n  "));
}

const CU_INSPECT_BEFORE_INPUT = "input outcome unconfirmed; inspect the window before issuing more input";
type CuInputReceipt = { kind: "unconfirmed" | "refused"; reason: string };

/** Classify the wire receipt before unwrapping it for display. The batch
 *  runners enforce the same structured branches before sending a later step. */
function cuInputReceipt(wire: string): CuInputReceipt | undefined {
  let parsed: unknown;
  try { parsed = extractJson(wire); } catch { /* legacy plaintext */ }
  if (cuExecutionUnknown(parsed) || (parsed === undefined && wire.includes("its outcome is unknown")))
    return { kind: "unconfirmed", reason: CU_INSPECT_BEFORE_INPUT };
  const refusal = cuReplyRefusal(wire);
  return refusal ? { kind: "refused", reason: refusal } : undefined;
}

function cuApplyInputReceipt(action: CuActResult, receipt?: CuInputReceipt): CuActResult {
  if (!receipt) return action;
  const { result } = action;
  if (receipt.kind === "unconfirmed") return { ...action, effect: "indeterminate", unconfirmed: true, reason: receipt.reason,
    result: { ...result, ok: false, code: result.code || 125, stderr: [result.stderr, receipt.reason].filter(Boolean).join("\n") } };
  return { ...action, refusal: receipt.reason,
    result: result.ok ? { ...result, ok: false, code: 1, stderr: [result.stderr, receipt.reason].filter(Boolean).join("\n") } : result };
}

const CU_FOREGROUND_REFUSAL = String.raw`^(?:error:\s*)?foreground_(?:unavailable|blocked)\b`;
const CU_FOREGROUND_REFUSAL_RE = new RegExp(CU_FOREGROUND_REFUSAL, "i");
const FOREGROUND_NEXT = "bring the exact target HWND to the foreground and inspect it before reissuing input";

/** A driver reply that says the input was refused or never delivered, even
 *  though the process exited 0 — `escalation.reason: delivery_failed` is how a
 *  background key press that the app ignored reports itself. */
export function cuReplyRefusal(text: string): string | undefined {
  let reply;
  try { reply = extractJson(text); } catch {
    return CU_FOREGROUND_REFUSAL_RE.test(text.trimStart()) ? `foreground_blocked: ${text.trim()} — ${FOREGROUND_NEXT}` : undefined;
  }
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return undefined;
  if (reply.jsonrpc === "2.0") {
    const output = cuReplyText(JSON.stringify(reply));
    const details = cuReplyRefusal(output);
    if (details) return details;
    if (reply.error || reply.result?.isError === true) return `the driver returned an error${output ? `: ${output}` : ""}`;
    return undefined;
  }
  const reason = reply.escalation?.reason;
  const code = reply.refusal?.code ?? reply.code ?? reason;
  if (code === "foreground_unavailable" || code === "foreground_blocked") {
    const context = typeof reply.refusal?.message === "string" ? reply.refusal.message
      : typeof reply.message === "string" ? reply.message : code;
    return `foreground_blocked: ${context} — ${FOREGROUND_NEXT}`;
  }
  if (reply.isError === true) return "the driver returned an error";
  if (reply.refusal) {
    const r = reply.refusal;
    if (typeof r === "string") return `the driver refused the input: ${r}`;
    if (typeof r?.code === "string") return `the driver refused the input (${r.code})${typeof r.message === "string" ? `: ${r.message}` : ""}`;
    return `the driver refused the input: ${JSON.stringify(r)}`;
  }
  if (["refused", "error", "failed"].includes(reply.status)) return `the driver reported status ${reply.status}`;
  // A capture-bound click the driver would not admit: stale, reused, moved.
  if (reply.effect === "refused") return `the driver refused the input${typeof reply.code === "string" ? ` (${reply.code})` : ""}`;
  if (reason === "delivery_failed" || reason === "background_unavailable")
    return `the driver could not confirm background delivery (${reason}); inspect the target before sending more input, and use --foreground only if authorized`;
  // Lookup failures come back as a bare `{code, suggestion, …}` object.
  if (typeof reply.code === "string" && /^[a-z]+(_[a-z]+)+$/.test(reply.code)
      && (reply.suggestion !== undefined || /_(not_found|required|invalid|denied|failed|unavailable)$/.test(reply.code)))
    return `the driver reported ${reply.code}`;
  return undefined;
}

export type CuVerifyStatus = "satisfied" | "unsatisfied" | "unknown";
export interface CuVerifyResult extends CuResult {
  target: CuTarget;
  status: CuVerifyStatus;
  predicates: { index: number; status: CuVerifyStatus; reason?: string; observed?: unknown }[];
  elapsedMs?: number;
}

function validateCuVerify(expect: unknown[], timeoutMs?: number, stableSamples?: number): void {
  if (!Array.isArray(expect) || expect.length < 1 || expect.length > 8)
    throw new Error("verify takes 1 to 8 predicates");
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 10000))
    throw new Error("timeout must be an integer from 0 to 10000 ms");
  if (stableSamples !== undefined && (!Number.isInteger(stableSamples) || stableSamples < 1 || stableSamples > 5))
    throw new Error("stable samples must be an integer from 1 to 5");
}

/** Check a window's state with `verify_state` — deterministic predicates over
 *  its accessibility tree and bounds, with no screenshot to interpret. Only
 *  `satisfied` is success; `unknown` never implies it. */
export async function cuVerify(
  cfg: FleetConfig, sel: string, query: string, expect: unknown[],
  opts: { timeoutMs?: number; stableSamples?: number } = {},
  deps: { run?: typeof cuRun; snapshot?: typeof cuSnapshot } = {},
): Promise<CuVerifyResult> {
  validateCuVerify(expect, opts.timeoutMs, opts.stableSamples);
  const { target } = await cuResolveTarget(cfg, sel, query, { snapshot: deps.snapshot });
  const args: Record<string, unknown> = { pid: target.pid, window_id: target.window.window_id, expect };
  if (opts.timeoutMs !== undefined) args.timeout_ms = opts.timeoutMs;
  if (opts.stableSamples !== undefined) args.stable_samples = opts.stableSamples;
  const response = await (deps.run ?? cuRun)(cfg, sel, ["verify_state", JSON.stringify(args)]);
  const fail = (why: string): CuVerifyResult => ({ ...response, target, status: "unknown", predicates: [],
    result: { ...response.result, ok: false, code: response.result.code || 1,
      stderr: [response.result.stderr, why].filter(Boolean).join("\n") } });
  if (!response.result.ok) return fail("verify_state failed");
  let json: any;
  try { json = extractJson(response.result.stdout); } catch { return fail(response.result.stdout.trim() || "verify_state returned no JSON"); }
  const known = (s: unknown): CuVerifyStatus => s === "satisfied" || s === "unsatisfied" ? s : "unknown";
  if (json?.status === undefined) return fail(response.result.stdout.trim());
  let status = known(json.status);
  const predicates = (Array.isArray(json.predicates) ? json.predicates : []).map((p: any, i: number) => {
    let observed: any = p?.observed_json;
    if (typeof observed === "string") { try { observed = JSON.parse(observed); } catch { /* keep the raw text */ } }
    const index = Number.isInteger(p?.index) ? p.index : i;
    let pStatus = known(p?.status);
    let reason = p?.unknown_reason ? String(p.unknown_reason) : undefined;
    // UIA pads values ("69104 " in Calculator, "Ω\r" in Character Map) and the
    // driver compares value_equals exactly. Padding is never what a caller means.
    const want = (expect[index] as any)?.element?.value_equals;
    if (pStatus === "unsatisfied" && typeof want === "string" && typeof observed?.value === "string"
      && observed.value !== want && observed.value.trim() === want.trim()) {
      pStatus = "satisfied";
      reason = "value matched after trimming whitespace";
    }
    return {
      index, status: pStatus,
      ...(reason ? { reason } : {}),
      ...(observed !== undefined && observed !== null ? { observed } : {}),
    };
  });
  if (status === "unsatisfied" && predicates.length === expect.length && predicates.every((p: { status: CuVerifyStatus }) => p.status === "satisfied"))
    status = "satisfied";
  return {
    ...response, target, status, predicates,
    elapsedMs: Number.isFinite(Number(json.elapsed_ms)) ? Number(json.elapsed_ms) : undefined,
    result: { ...response.result, ok: status === "satisfied", code: status === "satisfied" ? 0 : 1 },
  };
}

// ── restart / logs ───────────────────────────────────────────────────────────
export interface ServiceAction {
  host: string; service: string; type: string; cmd: string; result: ExecResult;
}
/** Configured aliases map per host; explicit units report every selected host. */
export type ServiceTarget = string | { unit: string; type: ServiceType };

/** Validate addressing before frontends route a selector or contact a host. */
export function serviceTarget(alias?: string, unit?: string, type?: string): ServiceTarget {
  if (unit === undefined && type === undefined) {
    if (!alias) throw new Error("supply a service alias or --unit NAME --type TYPE");
    return alias;
  }
  if (alias !== undefined) throw new Error("choose either a service alias or an explicit unit");
  if (!unit || !unit.trim() || /^-/.test(unit) || /[\x00-\x1f\x7f*?\[\]]/.test(unit))
    throw new Error("unit must be a literal nonempty name without wildcards, controls, or a leading dash");
  if (!["systemd", "systemd-user", "winservice", "nssm", "schtask"].includes(type ?? ""))
    throw new Error("--type requires systemd, systemd-user, winservice, nssm, or schtask");
  return { unit, type: type as ServiceType };
}
const serviceName = (target: ServiceTarget) => typeof target === "string" ? target : target.unit;
function serviceHosts(cfg: FleetConfig, sel: string, target: ServiceTarget): { host: Host; svc: Service; error?: string }[] {
  if (typeof target !== "string") serviceTarget(undefined, target.unit, target.type);
  const hosts = resolveHosts(cfg, sel);
  if (typeof target !== "string") return hosts.map((host) => {
    const compatible = target.type.startsWith("systemd") ? host.os === "linux" : host.os === "windows";
    return { host, svc: { name: target.unit, type: target.type },
      ...(!compatible ? { error: `${target.type} is incompatible with ${host.os}` } : {}) };
  });
  const matched = hosts.flatMap((host) => {
    const svc = host.services?.[target];
    return svc ? [{ host, svc }] : [];
  });
  if (!matched.length) {
    const opts = [...new Set(hosts.flatMap((h) => Object.keys(h.services ?? {})))];
    throw new Error(`no host in '${sel}' has service '${target}' (available: ${opts.join(", ") || "none"})${didYouMean(target, opts)}`);
  }
  return matched;
}
async function serviceAction(
  cfg: FleetConfig, sel: string, target: ServiceTarget, command: (svc: Service) => { cmd: string; shell: Shell },
  feature?: "restart",
): Promise<ServiceAction[]> {
  const matched = serviceHosts(cfg, sel, target);
  if (feature) assertFeature(matched.map((m) => m.host), feature, cfg);
  return Promise.all(matched.map(async ({ host, svc, error }) => {
    const { cmd, shell } = error ? { cmd: "", shell: "auto" as Shell } : command(svc);
    const result = error ? { host: host.name, ok: false, code: 1, stdout: "", stderr: error } : await exec(host, cmd, shell);
    return { host: host.name, service: serviceName(target), type: svc.type, cmd, result };
  }));
}
export async function restartService(cfg: FleetConfig, sel: string, target: ServiceTarget): Promise<ServiceAction[]> {
  return serviceAction(cfg, sel, target, restartCmd, "restart");
}
export async function serviceLogs(cfg: FleetConfig, sel: string, target: ServiceTarget, n: number): Promise<ServiceAction[]> {
  return serviceAction(cfg, sel, target, (svc) => logsCmd(svc, n));
}
/** Resolve `fleet logs -f` to one host and its streaming command. Following
 *  holds a live connection, so a selector must match exactly one host. */
export function serviceLogsFollow(cfg: FleetConfig, sel: string, target: ServiceTarget, n: number):
  { host: Host; service: string; type: ServiceType; cmd: string } {
  const matched = serviceHosts(cfg, sel, target);
  if (matched.length !== 1)
    throw new Error(`logs -f follows one host; '${sel}' matches ${matched.length}: ${matched.map((m) => m.host.name).join(", ")}`);
  const { host, svc, error } = matched[0]!;
  if (error) throw new Error(error);
  return { host, service: serviceName(target), type: svc.type, cmd: logsFollowCmd(svc, n) };
}

// ── reboot the whole machine ──────────────────────────────────────────────────
/** Per-OS reboot. Scheduled with a small delay / detached so the ssh call
 *  returns cleanly *before* the box drops — otherwise the severed connection
 *  reads as a spurious failure. Assumes passwordless sudo on linux/mac (same
 *  assumption `sudo systemctl restart` already relies on). */
export function rebootCmd(host: Host): { cmd: string; shell: Shell } {
  if (host.os === "windows")
    return { cmd: `shutdown /r /t 3 /c "fleet reboot"`, shell: "powershell" };
  return {
    cmd: `nohup bash -c 'sleep 2; sudo shutdown -r now' >/dev/null 2>&1 & echo reboot-scheduled`,
    shell: "bash",
  };
}

/** Reboot into the machine's UEFI/BIOS setup on the next boot. */
export function firmwareRebootCmd(host: Host): { cmd: string; shell: Shell } {
  if (host.os === "windows")
    return { cmd: `shutdown /r /fw /t 3 /c "fleet bios"`, shell: "powershell" };
  if (host.os === "linux")
    return {
      cmd: `nohup bash -c 'sleep 2; sudo systemctl reboot --firmware-setup' >/dev/null 2>&1 & echo firmware-reboot-scheduled`,
      shell: "bash",
    };
  throw new Error("fleet bios: macOS has no firmware setup to reboot into");
}

export interface RebootLifecycle {
  phase: "waiting-down" | "waiting-up" | "ready";
  wentDown: boolean; ready: boolean; elapsedMs: number;
}
interface LifecycleDeps {
  probe?: (host: Host, capMs?: number) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}
/** Observe one transition under a single deadline. A late probe cannot succeed. */
async function waitHostState(host: Host, up: boolean, deadline: number, intervalMs: number, deps: LifecycleDeps = {}): Promise<boolean> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? Bun.sleep;
  const probeHost = deps.probe ?? probe;
  while (now() < deadline) {
    const reached = await probeHost(host, Math.min(4000, deadline - now())) === up;
    if (reached && now() <= deadline) return true;
    if (now() < deadline) await sleep(Math.min(intervalMs, deadline - now()));
  }
  return false;
}
export interface RebootAction {
  host: string; os: string; cmd: string; result: ExecResult;
  triggered?: ExecResult; lifecycle?: RebootLifecycle;
}
/** Send once, then optionally observe the original host go down and return. */
export async function rebootHosts(cfg: FleetConfig, sel: string, opts: {
  wait?: boolean; timeoutMs?: number; intervalMs?: number;
  deps?: LifecycleDeps & { exec?: typeof exec };
} = {}): Promise<RebootAction[]> {
  const timeout = opts.timeoutMs ?? 300_000, interval = opts.intervalMs ?? 3000;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || !Number.isSafeInteger(interval) || interval <= 0)
    throw new Error("reboot timeout and interval must be positive integer milliseconds");
  if (opts.timeoutMs !== undefined && !opts.wait) throw new Error("reboot timeout requires wait");
  const now = opts.deps?.now ?? Date.now;
  const run = opts.deps?.exec ?? exec;
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "power", cfg);
  return Promise.all(hosts.map(async (h) => {
    const { cmd, shell } = rebootCmd(h);
    const start = now(), deadline = start + timeout;
    const triggered = await run(h, cmd, shell, opts.wait ? { timeoutMs: Math.min(timeout, SWITCH_TRIGGER_MS) } : {});
    const base = { host: h.name, os: h.os, cmd, result: triggered };
    // SSH failure or timeout may follow delivery. Observe; never resend.
    if (!opts.wait || (!triggered.ok && triggered.code !== 255 && triggered.code !== 124)) return base;
    const wentDown = await waitHostState(h, false, deadline, interval, opts.deps);
    const ready = wentDown && await waitHostState(h, true, deadline, interval, opts.deps);
    const lifecycle: RebootLifecycle = {
      phase: ready ? "ready" : wentDown ? "waiting-up" : "waiting-down", wentDown, ready, elapsedMs: now() - start,
    };
    const result = { ...triggered, ok: ready, code: ready ? 0 : 124,
      stderr: ready ? "" : `${h.name}: reboot observation timed out in ${lifecycle.phase}; ${wentDown ? "host did not return" : "host never stopped answering"}` };
    return { ...base, triggered, lifecycle, result };
  }));
}

/** Reboot every selected UEFI host into firmware setup. Unsupported macOS
 *  entries become per-host failures so they do not block a mixed fan-out. */
export async function firmwareRebootHosts(
  cfg: FleetConfig,
  sel: string,
  deps: { exec?: typeof exec } = {},
): Promise<RebootAction[]> {
  const run = deps.exec ?? exec;
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "power", cfg);
  return Promise.all(hosts.map(async (h) => {
    if (h.os === "mac") {
      return {
        host: h.name,
        os: h.os,
        cmd: "",
        result: {
          host: h.name,
          ok: false,
          code: 1,
          stdout: "",
          stderr: "fleet bios: macOS has no firmware setup to reboot into",
        },
      };
    }
    const { cmd, shell } = firmwareRebootCmd(h);
    return { host: h.name, os: h.os, cmd, result: await run(h, cmd, shell) };
  }));
}

// ── disk (live, every volume) ─────────────────────────────────────────────────
/** Free space per volume, queried live over ssh.
 *
 *  The dashboard collector only ever reports the *boot* volume (`C:\` / `/`), so
 *  `status` is blind to extra drives (D:, E:, spinning rust, external NVMe).
 *  This asks the host itself and returns every real, fixed volume.
 *
 *  Windows: `Get-Volume` — note `wmic` is REMOVED on current Windows, don't use it.
 *  Unix: `df -kP`, POSIX mode so the columns never wrap. */
export function diskCmd(host: Host): { cmd: string; shell: Shell } {
  if (host.os === "windows")
    return {
      shell: "powershell",
      // -Compress keeps it on one line; @(…) forces an array even for a single volume.
      cmd: `@(Get-Volume | Where-Object { $_.DriveLetter -and $_.Size -gt 0 -and $_.DriveType -eq 'Fixed' } | ForEach-Object { [pscustomobject]@{ mount = "$($_.DriveLetter):"; label = [string]$_.FileSystemLabel; total = [double]$_.Size; free = [double]$_.SizeRemaining } }) | ConvertTo-Json -Compress`,
    };
  // Only real block devices — skips tmpfs/devfs/overlay noise without an OS-specific -x list.
  return { cmd: `df -kP | awk 'NR>1 && $1 ~ /^\\/dev\\//'`, shell: "bash" };
}

export interface DiskRow {
  host: string; os: string; mount: string; label: string;
  total_gb: number; free_gb: number; pct: number;   // pct = percent USED
}

const GB = 1024 ** 3;
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Parse a diskCmd's stdout. Shape differs per-OS, so the parser pairs with the command. */
export function parseDisk(host: Host, out: string): DiskRow[] {
  const base = { host: host.name, os: host.os };
  const rows: DiskRow[] = [];
  if (host.os === "windows") {
    const text = out.trim();
    if (!text) return rows;
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { return rows; }
    for (const v of [parsed].flat()) {
      const total = Number(v?.total), free = Number(v?.free);
      if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0) continue;
      rows.push({ ...base, mount: String(v.mount ?? ""), label: String(v.label ?? "").trim(),
        total_gb: round1(total / GB), free_gb: round1(free / GB),
        pct: round1((total - free) / total * 100) });
    }
    return rows;
  }
  // One row per pool of shared free space, not per mountpoint — otherwise a single
  // filesystem is listed N times with N identical numbers:
  //   btrfs  — /, /home, /var/log … are all the same device (/dev/sda5)
  //   APFS   — volumes in one container get distinct devices (/dev/disk3s1, s5, s6 …)
  //            but share the container's capacity, so key on the container (/dev/disk3).
  // Linux partitions (sda5 vs sda6) are genuinely independent, so only APFS folds
  // the partition suffix away. Shortest mountpoint represents the group.
  const key = (dev: string) =>
    host.os === "mac" ? dev.replace(/^(\/dev\/disk\d+).*$/, "$1") : dev;
  const groups = new Map<string, DiskRow>();
  for (const line of out.trim().split("\n")) {
    // Filesystem 1024-blocks Used Available Capacity Mounted-on
    const f = line.trim().split(/\s+/);
    if (f.length < 6) continue;
    const totalK = Number(f[1]), freeK = Number(f[3]);
    if (!Number.isFinite(totalK) || !Number.isFinite(freeK) || totalK <= 0) continue;
    const dev = f[0]!, mount = f.slice(5).join(" ");
    const k = key(dev);
    const prev = groups.get(k);
    if (prev && prev.mount.length <= mount.length) continue;
    groups.set(k, { ...base, mount, label: dev,
      total_gb: round1(totalK / 1024 / 1024), free_gb: round1(freeK / 1024 / 1024),
      pct: round1((totalK - freeK) / totalK * 100) });
  }
  return [...groups.values()];
}

const DISK_TIMEOUT_MS = 30_000;

/** Every volume on every host the selector resolves to. A host that cannot be
 *  reached, or that lists nothing, lands in `failed` with the reason rather than
 *  failing the batch — one dead box shouldn't hide the other seven, and it
 *  shouldn't vanish without a word either. */
export async function diskRows(
  cfg: FleetConfig, sel: string, deps: { exec?: typeof exec } = {},
): Promise<{ rows: DiskRow[]; failed: { host: string; reason: string }[] }> {
  const run = deps.exec ?? exec;
  const per = await Promise.all(resolveHosts(cfg, sel).map(async (h) => {
    const { cmd, shell } = diskCmd(h);
    // A disk read is seconds; cap it so one wedged host cannot hold `fleet disk all`.
    // Any configured execTimeoutS (0 = no deadline included) still wins.
    const opts = knob(h, "execTimeoutS").source === "built-in" ? { timeoutMs: DISK_TIMEOUT_MS } : {};
    const r = await run(h, cmd, shell, opts);
    if (!r.ok) {
      const last = r.stderr.trim().split("\n").at(-1)?.trim();
      const ssh = r.code === 255 ? classifySsh(r.stderr) : undefined;
      const reason = ssh && !ssh.reason.includes("unrecognised") ? ssh.reason : last || `exit ${r.code}`;
      return { rows: [], failed: { host: h.name, reason } };
    }
    const rows = parseDisk(h, r.stdout);
    if (rows.length) return { rows };
    return { rows, failed: { host: h.name,
      reason: h.os === "windows" ? "Get-Volume listed no fixed lettered volumes" : "df listed no /dev/* filesystems" } };
  }));
  return { rows: per.flatMap((p) => p.rows), failed: per.flatMap((p) => p.failed ?? []) };
}

// ── du (largest children of one remote directory) ────────────────────────────
/** The largest immediate children of a remote directory, measured live.
 *
 *  Both scripts print one line per measured child as soon as it is measured, so
 *  a timeout still leaves every finished child in stdout:
 *    D<TAB>absolute path   N<TAB>child count   E<TAB>bytes<TAB>partial 0|1<TAB>type d|f|l<TAB>name
 *  Unix: `du -skx` per child (stays on the child's filesystem, never follows a
 *  symlink). du exits nonzero when part of a tree is unreadable but still prints
 *  the size it could read, so that child is marked partial instead of failing.
 *  Windows: file lengths summed per child with -Force -ErrorAction
 *  SilentlyContinue; any collected error marks the child partial. */
export function duCmd(host: Host, path: string): { cmd: string; shell: Shell } {
  if (host.os === "windows") {
    const dir = "'" + (path || ".").replace(/'/g, "''") + "'";
    return { shell: "powershell", cmd: [
      `$item = Get-Item -LiteralPath ${dir} -Force -ErrorAction SilentlyContinue`,
      `if (-not $item -or -not $item.PSIsContainer) { [Console]::Error.WriteLine("fleet du: not a readable directory: " + ${dir}); exit 2 }`,
      `"D\`t" + $item.FullName`,
      `$kids = @(Get-ChildItem -LiteralPath $item.FullName -Force -ErrorAction SilentlyContinue)`,
      `"N\`t" + $kids.Count`,
      `foreach ($k in $kids) {`,
      `  $err = @(); $type = 'f'`,
      `  if ($k.Attributes -band [IO.FileAttributes]::ReparsePoint) { $type = 'l'; $sum = 0 }`,
      `  elseif ($k.PSIsContainer) {`,
      `    $type = 'd'`,
      `    $sum = (Get-ChildItem -LiteralPath $k.FullName -Recurse -Force -File -ErrorAction SilentlyContinue -ErrorVariable err | Measure-Object -Property Length -Sum).Sum`,
      `  } else { $sum = $k.Length }`,
      `  if ($null -eq $sum) { $sum = 0 }`,
      `  "E\`t{0}\`t{1}\`t{2}\`t{3}" -f [int64]$sum, [int]($err.Count -gt 0), $type, $k.Name`,
      `}`,
    ].join("\n") };
  }
  // A leading ~ must expand, so it becomes "$HOME"; the rest stays single-quoted.
  const q = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
  const dir = path === "" || path === "~" ? `"$HOME"`
    : path.startsWith("~/") ? `"$HOME"/${q(path.slice(2))}` : q(path);
  return { shell: "bash", cmd: [
    `cd -- ${dir} 2>/dev/null || { echo "fleet du: not a readable directory: "${q(path)} >&2; exit 2; }`,
    `shopt -s nullglob dotglob`,
    `kids=(*)`,
    `printf 'D\\t%s\\n' "$(pwd -P)"`,
    `printf 'N\\t%s\\n' "\${#kids[@]}"`,
    `for f in "\${kids[@]}"; do`,
    // $? after `o=$(du …)` is du's own status; PIPESTATUS after a command
    // substitution only holds the substitution's status, so it hid du's errors.
    `  o=$(du -skx -- "$f" 2>/dev/null); rc=$?; kb=\${o%%[[:space:]]*}`,
    `  [ -L "$f" ] && t=l || { [ -d "$f" ] && t=d || t=f; }`,
    `  p=0; { [ "$rc" != 0 ] || [ -z "$kb" ]; } && p=1`,
    `  printf 'E\\t%s\\t%s\\t%s\\t%s\\n' "$(( \${kb:-0} * 1024 ))" "$p" "$t" "\${f//$'\\n'/?}"`,
    `done`,
  ].join("\n") };
}

export interface DuEntry { name: string; type: "d" | "f" | "l"; bytes: number; partial: boolean }
export interface DuResult {
  host: string; os: string; ok: boolean;
  /** The directory as given, and as the host resolved it (absent when it could not be opened). */
  path: string; resolved?: string;
  /** Sum of every measured child: a lower bound when `complete` is false or any entry is partial. */
  total_bytes: number;
  /** Children in the directory, and how many of them were measured before any timeout. */
  count: number; measured: number;
  /** The largest measured children, largest first, at most `limit`. */
  entries: DuEntry[];
  /** Measured children beyond the limit, folded together. */
  rest: { count: number; bytes: number };
  /** False when the host stopped before measuring every child (timeout). */
  complete: boolean;
  /** Some child had contents the host could not read; its size is what was readable. */
  partial: boolean;
  error?: string;
}

/** Parse a duCmd's stdout. Both OSes print the same line format. */
export function parseDu(out: string): { resolved?: string; count?: number; entries: DuEntry[] } {
  let resolved: string | undefined, count: number | undefined;
  const entries: DuEntry[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const f = line.split("\t");
    if (f[0] === "D" && f.length >= 2) resolved = f.slice(1).join("\t");
    else if (f[0] === "N" && /^\d+$/.test(f[1] ?? "")) count = Number(f[1]);
    else if (f[0] === "E" && f.length >= 5 && /^\d+$/.test(f[1]!) && (f[2] === "0" || f[2] === "1")
      && (f[3] === "d" || f[3] === "f" || f[3] === "l"))
      entries.push({ name: f.slice(4).join("\t"), type: f[3], bytes: Number(f[1]), partial: f[2] === "1" });
  }
  return { resolved, count, entries };
}

/** Validate a du limit before any target is resolved. */
export function duLimit(n: unknown): number {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw new Error(`-n needs an integer ≥ 1 (got '${String(n)}')`);
  return n;
}

export function summarizeDu(host: Host, path: string, r: ExecResult, limit: number): DuResult {
  const p = parseDu(r.stdout);
  const sorted = p.entries.toSorted((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  const shown = sorted.slice(0, limit), hidden = sorted.slice(limit);
  const timedOut = r.code === 124;
  const count = p.count ?? p.entries.length;
  const complete = !timedOut && p.count !== undefined && p.entries.length >= count;
  const error = r.ok ? (complete ? undefined : "the host stopped before every child was measured")
    : timedOut ? `timed out after measuring ${p.entries.length} of ${p.count ?? "?"} children`
    : r.stderr.replace(/\nfleet: command timed out.*$/s, "").trim() || `exit ${r.code}`;
  return {
    host: host.name, os: host.os, ok: r.ok && complete, path, ...(p.resolved !== undefined ? { resolved: p.resolved } : {}),
    total_bytes: sorted.reduce((s, e) => s + e.bytes, 0), count, measured: p.entries.length,
    entries: shown, rest: { count: hidden.length, bytes: hidden.reduce((s, e) => s + e.bytes, 0) },
    complete, partial: p.entries.some((e) => e.partial), ...(error ? { error } : {}),
  };
}

/** `fleet du`: the `limit` largest children of `path` on every selected host. */
export async function duRows(
  cfg: FleetConfig, sel: string, path: string, opts: { limit?: number; timeoutMs?: number } = {},
): Promise<DuResult[]> {
  const limit = duLimit(opts.limit ?? 15);
  return Promise.all(resolveHosts(cfg, sel).map(async (h) => {
    const { cmd, shell } = duCmd(h, path);
    return summarizeDu(h, path, await exec(h, cmd, shell, { timeoutMs: opts.timeoutMs }), limit);
  }));
}

// ── which (where a program resolves, per host) ────────────────────────────────
/** A plain program name: letters, digits, `.`, `_`, `+`, `-`, not starting with `-`.
 *  Checked before any remote program is built, so the name can sit in the
 *  (stdin-delivered) program as a single-quoted literal on every shell. */
export function assertProgramName(name: string): void {
  if (!/^[A-Za-z0-9._+][A-Za-z0-9._+-]*$/.test(name) || name.length > 128)
    throw new Error("command must be a plain program name ([A-Za-z0-9._+-], not starting with -)");
}

const WHICH = "__FLEET_WHICH__";
/** Seconds a `--version` probe may run before it is killed. */
export const WHICH_VERSION_TIMEOUT_S = 5;

/** The lookup program for one host. Output: one sentinel line per fact, tab-separated:
 *  `found <kind> <path>` or `missing`, then (with version) `version <line>` or `version-timeout`. */
export function whichCmd(host: Host, name: string, version: boolean): { cmd: string; shell: Shell } {
  assertProgramName(name);
  const t = WHICH_VERSION_TIMEOUT_S;
  if (host.os === "windows")
    return {
      shell: "powershell",
      // Get-Command follows PATHEXT (.exe/.cmd/.bat), finds .ps1 scripts, and aliases resolve
      // to their target. The probe runs through Process with both pipes read asynchronously
      // and stdin closed, so WaitForExit bounds it on 5.1 and 7 alike.
      cmd: [
        `$c = '${name}'; $t = "\`t"`,
        `$m = @(Get-Command -Name $c -ErrorAction SilentlyContinue) | Select-Object -First 1`,
        `if ($m -and $m.CommandType -eq 'Alias' -and $m.ResolvedCommand) { $m = $m.ResolvedCommand }`,
        `if (-not $m) { [Console]::Out.WriteLine('${WHICH}' + $t + 'missing'); return }`,
        `$kind = switch ([string]$m.CommandType) { 'Application' { 'file' } 'ExternalScript' { 'file' } 'Cmdlet' { 'cmdlet' } 'Function' { 'function' } 'Filter' { 'function' } default { ([string]$m.CommandType).ToLower() } }`,
        `$p = if ($kind -eq 'file') { [string]$m.Path } else { [string]$m.Name }`,
        `[Console]::Out.WriteLine('${WHICH}' + $t + 'found' + $t + $kind + $t + $p)`,
        ...(version ? [
          `if ($kind -ne 'file') { return }`,
          `$si = New-Object System.Diagnostics.ProcessStartInfo`,
          `$ext = [IO.Path]::GetExtension($p).ToLower()`,
          `if ($ext -eq '.cmd' -or $ext -eq '.bat') { $si.FileName = $env:ComSpec; $si.Arguments = '/d /c ""' + $p + '" --version"' }`,
          `elseif ($ext -eq '.ps1') { $si.FileName = (Get-Process -Id $PID).Path; $si.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $p + '" --version' }`,
          `else { $si.FileName = $p; $si.Arguments = '--version' }`,
          `$si.UseShellExecute = $false; $si.CreateNoWindow = $true`,
          `$si.RedirectStandardOutput = $true; $si.RedirectStandardError = $true; $si.RedirectStandardInput = $true`,
          `try { $pr = [System.Diagnostics.Process]::Start($si) } catch { return }`,
          `$pr.StandardInput.Close()`,
          `$o = $pr.StandardOutput.ReadToEndAsync(); $e = $pr.StandardError.ReadToEndAsync()`,
          // Kill($true) takes the tree (a .cmd's child) on pwsh 7; 5.1 only has Kill().
          `if (-not $pr.WaitForExit(${t * 1000})) { try { $pr.Kill($true) } catch { try { $pr.Kill() } catch {} }; [Console]::Out.WriteLine('${WHICH}' + $t + 'version-timeout'); return }`,
          `[void]$o.Wait(1000); [void]$e.Wait(1000)`,
          `$text = ''; if ($o.IsCompleted) { $text = $o.Result }; if (-not $text.Trim() -and $e.IsCompleted) { $text = $e.Result }`,
          `$line = @($text -split "\`r?\`n" | Where-Object { $_.Trim() }) | Select-Object -First 1`,
          `if ($line) { [Console]::Out.WriteLine('${WHICH}' + $t + 'version' + $t + $line.Trim()) }`,
        ] : []),
      ].join("\n"),
    };
  return {
    shell: "bash",
    // command -v prints a path for programs and the bare name for builtins/functions.
    // Only a file gets probed. The watchdog's output goes to /dev/null so it never
    // holds the pipe open after the probe exits (macOS has no timeout(1)).
    cmd: [
      `c='${name}'`,
      `p=$(command -v -- "$c" 2>/dev/null) || p=`,
      `if [ -z "$p" ]; then printf '${WHICH}\\tmissing\\n'; exit 0; fi`,
      `case "$p" in /*) k=file ;; *) k=$(type -t -- "$c" 2>/dev/null || echo builtin) ;; esac`,
      `printf '${WHICH}\\tfound\\t%s\\t%s\\n' "$k" "$p"`,
      ...(version ? [
        `[ "$k" = file ] || exit 0`,
        `f=$(mktemp "\${TMPDIR:-/tmp}/fleet-which.XXXXXX") || exit 0`,
        `"$p" --version </dev/null >"$f" 2>&1 & pid=$!`,
        `( sleep ${t}; kill -9 "$pid" 2>/dev/null && : >"$f.t" ) >/dev/null 2>&1 & w=$!`,
        `wait "$pid" 2>/dev/null`,
        `kill "$w" 2>/dev/null; wait "$w" 2>/dev/null`,
        `l=$(grep -m1 '[^[:space:]]' "$f" | tr -d '\\r')`,
        `if [ -n "$l" ]; then printf '${WHICH}\\tversion\\t%s\\n' "$l"; elif [ -e "$f.t" ]; then printf '${WHICH}\\tversion-timeout\\n'; fi`,
        `rm -f "$f" "$f.t"`,
      ] : []),
    ].join("\n"),
  };
}

export interface WhichRow {
  host: string; os: string; ok: boolean; cmd: string;
  /** Absolute path for a file; the name itself for a builtin, function or cmdlet; null when missing. */
  path: string | null;
  kind?: string;
  /** Present only when a version was asked for: the first output line, or null. */
  version?: string | null;
  version_timeout?: true;
  error?: string;
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** Parse a whichCmd's stdout. Same sentinel protocol on every OS. */
export function parseWhich(host: Host, name: string, out: string, version: boolean): WhichRow {
  const row: WhichRow = { host: host.name, os: host.os, ok: true, cmd: name, path: null };
  if (version) row.version = null;
  let seen = false;
  for (const raw of out.split(/\r?\n/)) {
    if (!raw.startsWith(WHICH + "\t")) continue;
    const [tag, ...f] = raw.slice(WHICH.length + 1).split("\t");
    if (tag === "missing") seen = true;
    else if (tag === "found" && f.length >= 2) { seen = true; row.kind = f[0]!; row.path = f.slice(1).join("\t"); }
    else if (tag === "version" && version) row.version = f.join("\t").replace(ANSI, "").trim().slice(0, 200) || null;
    else if (tag === "version-timeout" && version) row.version_timeout = true;
  }
  if (!seen) return { ...row, ok: false, error: "no lookup result" };
  return row;
}

/** Where `name` resolves on every host the selector names. A failed host keeps its row
 *  with ok:false and the error. With `reachableOnly` (the default `all` of `fleet which`)
 *  hosts that fail a reachability probe are left out and named in `skipped`. */
export async function whichRows(
  cfg: FleetConfig, sel: string, name: string, opts: { version?: boolean; reachableOnly?: boolean } = {},
  deps: { exec?: typeof exec; probe?: (host: Host) => Promise<boolean> } = {},
): Promise<{ rows: WhichRow[]; skipped: string[] }> {
  assertProgramName(name);
  const version = opts.version === true;
  const run = deps.exec ?? exec;
  const isUp = deps.probe ?? ((h: Host) => probe(h));
  const hosts = resolveHosts(cfg, sel);
  const per = await Promise.all(hosts.map(async (h): Promise<WhichRow | string> => {
    if (opts.reachableOnly && !(await isUp(h))) return h.name;
    const { cmd, shell } = whichCmd(h, name, version);
    const r = await run(h, cmd, shell, { timeoutMs: (WHICH_VERSION_TIMEOUT_S + 25) * 1000 });
    if (!r.ok && !r.stdout.includes(WHICH + "\t"))
      return { host: h.name, os: h.os, ok: false, cmd: name, path: null,
        error: (r.stderr.trim().split("\n").pop() || `exit ${r.code}`).slice(0, 300) };
    return parseWhich(h, name, r.stdout, version);
  }));
  return {
    rows: per.filter((r): r is WhichRow => typeof r !== "string"),
    skipped: per.filter((r): r is string => typeof r === "string"),
  };
}

// ── dashboard (gpu / status) ──────────────────────────────────────────────────
export async function fetchDashboard(cfg: FleetConfig): Promise<any> {
  const base = cfg.dashboard;
  if (!base) throw new Error("no dashboard configured in fleet.config.json");
  const url = base.replace(/\/$/, "") + "/api/state";
  try { return await (await fetch(url, { signal: AbortSignal.timeout(10000) })).json(); }
  catch (e) { throw new Error("could not reach dashboard: " + (e as Error).message); }
}
function modelOf(node: any): string {
  for (const s of node.services ?? []) if (s.detail && s.up) return s.detail;
  return "";
}
export interface GpuRow {
  host: string; gpu: string; util: number | null; free_gb: number | null;
  temp: number | null; power: number | null; model: string;
}
export async function gpuRows(cfg: FleetConfig): Promise<GpuRow[]> {
  const data = await fetchDashboard(cfg);
  const rows: GpuRow[] = [];
  for (const [name, n] of Object.entries<any>(data.nodes ?? {})) {
    for (const g of n.gpu ?? []) {
      const freeG = g.mem_total_mb ? (g.mem_total_mb - g.mem_used_mb) / 1024 : null;
      rows.push({ host: name, gpu: g.name, util: g.util, free_gb: freeG,
        temp: g.temp, power: g.power, model: modelOf(n) });
    }
  }
  return rows;
}
export interface FleetStatus { nodes: Record<string, any>; uptime: any[]; }
/** Live host stats; `filter` restricts to a single host name. */
export async function hostStatus(cfg: FleetConfig, filter?: string): Promise<FleetStatus> {
  const data = await fetchDashboard(cfg);
  const nodes: Record<string, any> = {};
  for (const [k, n] of Object.entries<any>(data.nodes ?? {})) {
    if (filter && k !== filter) continue;
    nodes[k] = n;
  }
  return { nodes, uptime: data.uptime ?? [] };
}

// ── recipes (saved playbooks of fleet subcommand strings) ─────────────────────
export interface StepResult { step: string; results: ExecResult[]; ok: boolean; }
export interface RecipeRun { name: string; steps: StepResult[]; ok: boolean; }
export interface RecipeHooks {
  onStepStart?: (i: number, total: number, step: string) => void;
  onStepDone?: (sr: StepResult) => void;
}

export type ParsedRecipeStep =
  | { kind: "exec"; selector: string; command: string; wsl: boolean; cwd?: string; timeoutMs?: number }
  | { kind: "restart"; selector: string; service: string }
  | { kind: "cp"; local: string; selector: string; remote: string; recursive: boolean }
  | { kind: "logs"; selector: string; service: string; lines: number };

function recipeNumber(value: string | true | undefined, flag: string, fallback: number, min: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (value === true || !Number.isSafeInteger(parsed) || parsed < min)
    throw new Error(`${flag} needs an integer ≥ ${min} (got '${value}')`);
  return parsed;
}

/** Parse Fleet-owned flags only before the selector. The rest of an exec step is
 *  command payload and flag-looking tokens remain payload, including
 *  --wsl/--json/--raw/--cwd. */
export function parseRecipeStep(cfg: FleetConfig, step: string): ParsedRecipeStep {
  const toks = splitArgs(step);
  const sub = toks[0];
  const args = toks.slice(1);
  switch (sub) {
    case "exec": {
      const { flags, rest } = parseLeadingFlags(
        args, ["--wsl", "--json", "--raw"], ["--cwd", "--timeout"],
      );
      const [selector, ...commandTokens] = rest;
      const command = commandTokens.join(" ");
      if (!selector || !command) throw new Error(`recipe step needs 'exec [flags] <sel> <cmd>': ${step}`);
      const cwdValue = flags["--cwd"];
      if (cwdValue === true || cwdValue === "")
        throw new Error(`recipe exec --cwd needs a directory: ${step}`);
      const timeoutS = recipeNumber(flags["--timeout"], "--timeout", 0, 0);
      return {
        kind: "exec",
        selector,
        command,
        wsl: flags["--wsl"] === true,
        ...(typeof cwdValue === "string" ? { cwd: cwdValue } : {}),
        ...(flags["--timeout"] !== undefined ? { timeoutMs: timeoutS * 1000 } : {}),
      };
    }
    case "restart": {
      const [selector, service, ...extra] = args;
      if (!selector || !service || extra.length)
        throw new Error(`recipe step needs 'restart <host> <svc>': ${step}`);
      return { kind: "restart", selector, service };
    }
    case "cp": {
      const { flags, rest } = parseLeadingFlags(args, ["-r", "--recursive"], []);
      const [local, target, ...extra] = rest;
      const remote = target ? parseRemoteSpec(cfg, target) : null;
      if (!local || !remote || extra.length)
        throw new Error(`recipe step needs 'cp [-r] <local> <sel>:<remote>': ${step}`);
      return {
        kind: "cp",
        local,
        selector: remote.sel,
        remote: remote.path,
        recursive: flags["-r"] === true || flags["--recursive"] === true,
      };
    }
    case "logs": {
      const { flags, rest } = parseLeadingFlags(args, [], ["-n"]);
      const [selector, service, ...extra] = rest;
      if (!selector || !service || extra.length)
        throw new Error(`recipe step needs 'logs [-n N] <host> <svc>': ${step}`);
      return { kind: "logs", selector, service, lines: recipeNumber(flags["-n"], "-n", 30, 1) };
    }
    default:
      throw new Error(`recipe step uses unsupported subcommand '${sub ?? ""}': ${step} (recipes support exec/restart/cp/logs)`);
  }
}

/** Execute one recipe step. Recipes support the mutating subcommands only. */
async function runStep(cfg: FleetConfig, step: string): Promise<StepResult> {
  const parsed = parseRecipeStep(cfg, step);
  let results: ExecResult[];
  switch (parsed.kind) {
    case "exec": {
      const selector = await routeSelector(cfg, parsed.selector);
      results = await runExec(cfg, selector, parsed.command, {
        wsl: parsed.wsl,
        cwd: parsed.cwd,
        timeoutMs: parsed.timeoutMs,
      });
      break;
    }
    case "restart": {
      const selector = await routeSelector(cfg, parsed.selector);
      results = (await restartService(cfg, selector, parsed.service)).map((a) => a.result);
      break;
    }
    case "cp": {
      const selector = await routeSelector(cfg, parsed.selector);
      results = await pushFile(cfg, parsed.local, selector, parsed.remote, parsed.recursive);
      break;
    }
    case "logs": {
      const selector = await routeSelector(cfg, parsed.selector);
      results = (await serviceLogs(cfg, selector, parsed.service, parsed.lines)).map((a) => a.result);
      break;
    }
  }
  return { step, results, ok: results.every((r) => r.ok) };
}

/** Run a saved recipe, stopping on the first failing step (like the CLI). */
export async function runRecipe(
  cfg: FleetConfig, name: string, hooks: RecipeHooks = {},
): Promise<RecipeRun> {
  const steps = cfg.recipes?.[name];
  if (!steps) throw new Error(
    `unknown recipe '${name}' (have: ${Object.keys(cfg.recipes ?? {}).join(", ") || "none"})${didYouMean(name, Object.keys(cfg.recipes ?? {}))}`);
  const out: StepResult[] = [];
  let ok = true;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    hooks.onStepStart?.(i, steps.length, step);
    const sr = await runStep(cfg, step);
    out.push(sr);
    hooks.onStepDone?.(sr);
    if (!sr.ok) { ok = false; break; }
  }
  return { name, steps: out, ok };
}
