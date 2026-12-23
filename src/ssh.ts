/**
 * The robust exec primitive. Every path is quoting-proof:
 *  - linux/mac : the command is piped to `bash -ls` over stdin — nothing is
 *                interpolated into the remote command line at all.
 *  - windows   : the PowerShell program is piped over stdin to `-Command -`.
 *  - wsl       : the bash program is piped over stdin through a fixed, encoded
 *                PowerShell wrapper that launches `wsl ... bash -s`.
 *
 * No matter what characters the command contains, the SSH command line never
 * carries user command text. It carries only fixed wrappers. This is the whole
 * point of `fleet`: you never think about quoting again.
 */
import type { Host } from "./config.ts";
import { proxyControlKey, proxyOpts, proxyReachableCached } from "./proxy.ts";
import { activeConfig, hostKeyOpts, resolveProxy } from "./config.ts";
import { doneGraceMs, execTimeoutMs, probeTimeout, sshMux, sshPersist } from "./settings.ts";
import { dtExec, dtProbe, dtPush, dtPull } from "./daytona.ts";
import { trySessionExec, winSessionEnabled } from "./winsession.ts";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fleetStateDir } from "./perms.ts";

// ── SSH connection multiplexing + proxying ───────────────────────────────────
// Reuse one master connection per host instead of re-handshaking on every exec/
// probe/scp/poll. The control socket lives under ~/.fleet/ssh/ (created once);
// `%C` is a short fixed-length hash of (localhost, remotehost, port, user) — note
// that it does NOT cover the ProxyCommand, so we append our own route key. Without
// it a direct master and a proxied master to the same HostName collide and the
// second connection silently rides the first one's route. FLEET_NO_SSH_MUX=1
// (or settings.sshMux "off") disables multiplexing, useful when debugging a
// wedged socket.
//
// FLEET_SSH_MUX=config (or settings.sshMux "config") defers entirely to
// ~/.ssh/config instead: we pass no
// Control* options at all, so a long-lived master defined there is reused. This
// matters when a host's direct network path is down but a config master (e.g.
// ControlPersist 30m) is still alive — our own short-lived socket would force a
// fresh connection and fail with "No route to host" where raw ssh succeeds.
// Proxy options are still emitted in that mode: deferring the CONTROL socket is
// not the same as deferring the ROUTE.
// FLEET_SSH_PERSIST (or settings.sshPersist) sets the persist duration (e.g. "30m").
let _muxDir: string | null = null;
const NO_MUX_OPTS = ["-o", "ControlMaster=no", "-o", "ControlPath=none"] as const;

/** Off overrides ~/.ssh/config. Config mode defers to it; Win32 OpenSSH has
 *  no Unix-socket multiplexing, so fleet doesn't set up its own there. */
export function muxOpts(host: Host): string[] {
  const mode = sshMux(host).value;
  if (mode === "off") return [...NO_MUX_OPTS];
  if (process.platform === "win32") return [];
  if (mode === "config") return [];   // honour ControlMaster/ControlPath from ~/.ssh/config
  // Private (0700), tightened once if wider; never fatal: ssh falls back to
  // no-mux when it cannot make the socket.
  if (_muxDir === null) _muxDir = fleetStateDir("ssh");
  // `%C` covers the address, not the host key alias. Two boots of one machine
  // answer on the same address, so the alias keeps their masters apart.
  const alias = host.hostKeyAlias ? `-${host.hostKeyAlias}` : "";
  // A master whose route died (the Mac slept or changed address) would hold every
  // client that attaches to it until TCP gives up; keepalives end it in ~10 s.
  return ["-o", "ControlMaster=auto", "-o", `ControlPath=${join(_muxDir, `cm-%C-${proxyControlKey(host)}${alias}`)}`,
    "-o", `ControlPersist=${sshPersist(host)}`, "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2"];
}

/** Win32-OpenSSH's sshd hands its session a table of POSIX fd types in a
 *  `<guid>_POSIX_FD_STATE` environment variable. An ssh.exe started anywhere
 *  below that session applies the inherited table to its own stdio, which are
 *  different handles: with a pipe on stdin it never sends its input, and with
 *  a pipe on stdout it never exits. Fleet run inside an ssh login to Windows
 *  hung on every connection until this variable was dropped. */
const INHERITED_FD_STATE = /_POSIX_FD_STATE$/;

/** The environment for every ssh-family child (ssh, scp, rsync, ssh-keygen,
 *  ssh-keyscan). Bun.spawn hands a child the environment fleet started with
 *  and ignores later process.env changes, and argvRef publishes an inline
 *  proxy URL's password in process.env for fleet's ProxyCommand. Pass it. */
export function sshEnv(): Record<string, string | undefined> {
  if (!Object.keys(process.env).some((k) => INHERITED_FD_STATE.test(k))) return process.env;
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !INHERITED_FD_STATE.test(k)));
}

/** Every connection option fleet adds to an ssh/scp argv, in one place: the
 *  route first, then the host key identity, then the control socket that
 *  belongs to that route. */
export function connOpts(host: Host): string[] {
  const mux = muxOpts(host);
  return [...proxyOpts(host), ...hostKeyOpts(host), ...mux, ...(mux.includes("ServerAliveInterval=5") ? [] : lanKeepalive(host))];
}

/** A one-shot connection that reuses no master and creates none. */
export function freshConnOpts(host: Host): string[] {
  return [...proxyOpts(host), ...hostKeyOpts(host), ...NO_MUX_OPTS, ...lanKeepalive(host)];
}

/** ConnectTimeout ends at the ssh banner. A LAN route that dies during the key
 *  exchange only fails when keepalives are on, and only a failure moves the
 *  call to the Tailscale twin. */
function lanKeepalive(host: Host): string[] {
  return tailscaleTwin(host) ? ["-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2"] : [];
}

/** Seconds ssh may spend connecting: at most 5 on a LAN host that has a
 *  Tailscale twin to fall back to, else `seconds`. */
export function connectTimeoutS(host: Host, seconds: number): number {
  return tailscaleTwin(host) ? Math.min(5, seconds) : seconds;
}

export interface ExecResult {
  host: string;
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  /** Set when fleet stopped waiting at the deadline; stdout/stderr hold what
   *  arrived before it. */
  timedOut?: true;
  /** The command never started: ssh found no route, or Windows startup timed out
   *  before the start marker. Running it on another route cannot run it twice. */
  notStarted?: true;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  /** A new connection that neither reuses nor leaves a shared master, and no
   *  kept-open Windows session: a login that picks up fresh group membership. */
  fresh?: boolean;
  /** With shell "wsl": run the script as root via `wsl -u root`, which needs no password. */
  wslRoot?: boolean;
}

// ── completion marker ────────────────────────────────────────────────────────
// Two failures share one fix. A remote command that itself runs ssh or scp can
// leave a background process (a ControlPersist master, a detached child)
// holding the session's stdout, so the local ssh never sees end-of-output and
// `exec` hangs although the command finished. And Windows PowerShell reading a
// program from stdin keeps going after a terminating error and exits 0.
//
// Every script now reports its own completion: one line on stderr carrying a
// per-call nonce and the exit status. Seeing it, exec waits a short grace for
// output to drain, then stops waiting. The line is removed from stderr.

/** After fleet stops a call, how long to let already-sent output drain. */
const STOP_DRAIN_MS = 500;

// ConnectTimeout does not cover DNS, an existing mux session, or remote
// shell startup. Bound those stages separately from the program's runtime.
const WIN_SSH_STARTUP_MS = 20_000;

/** Read a stream to a string incrementally; `cancel` abandons it early. */
function drain(stream: ReadableStream<Uint8Array>, onText?: (text: string) => void) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        onText?.(text);
      }
      text += decoder.decode();
    } catch { /* cancelled */ }
  })();
  return { done, text: () => text, cancel: () => { reader.cancel().catch(() => {}); } };
}

export function doneMarker(): string {
  return `__FLEET_DONE_${crypto.randomUUID().replaceAll("-", "")}__`;
}

/** Wrap a script so it reports completion on stderr.
 *
 *  bash: an EXIT trap, which also covers `exit N` and `set -e`. A script that
 *  installs its own EXIT trap or `exec`s away simply never reports, and exec
 *  falls back to waiting for end-of-output as before.
 *
 *  PowerShell: output is UTF-8 and uncoloured. The program runs dot-sourced
 *  from a private temp .ps1 inside try/catch, so a terminating error stops it
 *  and exits 1 instead of letting later statements run. `-Command -` collapses
 *  its own exit code to 0/1, so the marker carries the real one: the last
 *  native exit code when the last statement failed, or N for `exit N`. In a
 *  script file `exit N` ends only that script and sets $LASTEXITCODE; in a
 *  scriptblock it ended pwsh, and the code collapsed to 1. */
export function withDoneMarker(script: string, shell: Shell, marker: string, startMarker?: string): string {
  // bash -s reads the program from stdin, so a command in it that reads stdin
  // (cua-driver, ssh, ffmpeg) swallowed every line after itself. bash parses
  // the subshell whole before running it, so the body gets an empty stdin and
  // the program stays intact. The subshell also keeps the body's `set -e` out
  // of the login shell: with errexit still on, Ubuntu's ~/.bash_logout fails at
  // `clear_console` and replaced the script's exit code with 1.
  if (shell !== "powershell")
    return `${startMarker ? `printf '\\n%s\\n' '${startMarker}' >&2\n` : ""}trap 'fleet_rc=$?; printf "\n%s%s\n" "${marker}" "$fleet_rc" 1>&2' EXIT\n(\n${script}\n) </dev/null`;
  // The program travels base64-encoded: pwsh decodes a stdin program in the
  // console's legacy codepage, so any non-ASCII character in it arrived
  // garbled. The temp file keeps the program's own line numbers and carries a
  // BOM, which Windows PowerShell 5.1 needs to read it as UTF-8.
  const source = `${script}\n$__fleetOk = $?; $__fleetLast = $global:LASTEXITCODE; $__fleetFell = $true`;
  const b64 = Buffer.from(source, "utf8").toString("base64");
  // Windows PowerShell 5.1 has no $PSStyle, so its line must not share a try
  // with the encoding, or 5.1 output stays in the legacy codepage.
  return `try { $PSStyle.OutputRendering = 'PlainText' } catch {}
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
$global:LASTEXITCODE = 0
$__fleetCode = $null
$__fleetFell = $false
$__fleetFile = Join-Path ([IO.Path]::GetTempPath()) ('fleet_' + [guid]::NewGuid().ToString('N') + '.ps1')
try {
  [IO.File]::WriteAllText($__fleetFile, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')), (New-Object Text.UTF8Encoding $true))
  ${startMarker ? `[Console]::Error.WriteLine([Environment]::NewLine + '${startMarker}')` : ""}
  # Out-Default here ends with the program, so a table formatter holding the
  # program's objects flushes before the completion marker, not after it.
  . $__fleetFile | Out-Default
  $__fleetCode = if (-not $__fleetFell) { if ($null -ne $global:LASTEXITCODE) { $global:LASTEXITCODE } else { 0 } }
    elseif ($__fleetOk) { 0 } elseif ($__fleetLast) { $__fleetLast } else { 1 }
} catch {
  $__fleetCode = 1
  [Console]::Error.WriteLine(($_ | Out-String).TrimEnd())
} finally {
  Remove-Item -LiteralPath $__fleetFile -Force -EA SilentlyContinue
  $__fleetReport = if ($null -eq $__fleetCode) { '?' } else { [string]$__fleetCode }
  [Console]::Error.WriteLine([Environment]::NewLine + '${marker}' + $__fleetReport)
}
exit $__fleetCode`;
}

/** Find and remove the completion marker from stderr. `code` is undefined when
 *  no marker arrived, null when it arrived without an observable status. */
export function takeDoneMarker(stderr: string, marker: string): { stderr: string; code?: number | null } {
  const at = stderr.lastIndexOf(marker);
  if (at < 0) return { stderr };
  const end = stderr.indexOf("\n", at);
  const raw = stderr.slice(at + marker.length, end < 0 ? undefined : end).trim();
  const before = stderr.slice(0, at).replace(/\r?\n$/, "");
  const after = end < 0 ? "" : stderr.slice(end + 1);
  return { stderr: before + after, code: /^-?\d+$/.test(raw) ? Number(raw) : null };
}

export type Shell = "auto" | "powershell" | "wsl" | "bash";

function b64utf16le(s: string): string {
  return Buffer.from(s, "utf16le").toString("base64");
}

/** PowerShell expressions for the program and arguments that run `exe` with
 *  `args` (both PowerShell string expressions) without a window. Windows 11
 *  hands a new console to Windows Terminal, which ignores -WindowStyle Hidden
 *  and opens a window on the user's desktop. A headless conhost hosts the
 *  console itself and never creates one. */
export function psHiddenLaunch(exe: string, args: string): { exe: string; args: string } {
  const conhost = `"$env:SystemRoot\\System32\\conhost.exe"`;
  const has = `(Test-Path -LiteralPath ${conhost})`;
  return {
    exe: `$(if ${has} { ${conhost} } else { ${exe} })`,
    args: `$(if ${has} { '--headless "' + ${exe} + '" ' + ${args} } else { ${args} })`,
  };
}

/** PowerShell expression for a scheduled-task action of `psHiddenLaunch`. */
export function psHiddenTaskAction(exe: string, args: string): string {
  const launch = psHiddenLaunch(exe, args);
  return `(New-ScheduledTaskAction -Execute ${launch.exe} -Argument ${launch.args})`;
}

// ── --cwd support ────────────────────────────────────────────────────────────
// Prepend a directory change to the command, shell-appropriately. We never lose
// the quoting-proof guarantee: the cwd is embedded into the SAME base64/stdin
// blob as the rest of the command, so the SSH command line is unchanged. A
// missing dir fails fast (exit 127 / terminating error) instead of silently
// running in the wrong place — the footgun this exists to kill.
export const bashEsc = (s: string) => s.replace(/'/g, `'\\''`);     // close-quote, escaped-quote, reopen
export const psEsc = (s: string) => s.replace(/'/g, "''");          // doubled single-quote
/** Quote an explicit argument vector for the target shell. PowerShell binds a
 *  quoted '-Recurse' as a positional string, so a word that is only a parameter
 *  name stays bare: a cmdlet binds it, and a native program receives the same
 *  text either way. */
export function buildArgvCommand(argv: string[], powershell: boolean): string {
  if (!argv.length || !argv[0] || argv.some((arg) => arg.includes("\0")))
    throw new Error("argv requires a nonempty program and arguments without NUL bytes");
  return (powershell ? "& " : "") + argv.map((arg, i) =>
    powershell && i > 0 && /^-[A-Za-z][A-Za-z0-9_]*$/.test(arg) ? arg : `'${powershell ? psEsc(arg) : bashEsc(arg)}'`).join(" ");
}
export function bashPathAssignment(variable: string, value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(variable)) throw new Error(`invalid shell variable: ${variable}`);
  const q = bashEsc(value);
  return [
    `${variable}='${q}'`,
    `case "$${variable}" in`,
    `  '~') ${variable}="$HOME" ;;`,
    "  '~/'*) " + variable + '="$HOME/${' + variable + '#\\~/}" ;;',
    `esac`,
  ].join("\n");
}
function withCwdBash(cmd: string, cwd: string): string {
  return `${bashPathAssignment("fleet_cwd", cwd)}
cd -- "$fleet_cwd" || { echo "fleet: cwd not found: $fleet_cwd" 1>&2; exit 127; }
unset fleet_cwd
${cmd}`;
}
function withCwdPwsh(cmd: string, cwd: string): string {
  return `Set-Location -LiteralPath '${psEsc(cwd)}' -ErrorAction Stop\n${cmd}`;
}

// Prefer PowerShell 7 (`pwsh`) on Windows hosts: much faster startup than the
// built-in Windows PowerShell 5.1, no "Preparing modules" CLIXML noise, and it
// doesn't strip quotes around JSON on native-command args. Detected once per
// host and cached. Force with FLEET_WIN_SHELL=powershell|pwsh.
type WinBin = "pwsh" | "powershell";
const winBinCache = new Map<string, WinBin>();

export async function resolveWinBin(host: Host, timeoutMs = WIN_SSH_STARTUP_MS, fresh = false, signal?: AbortSignal): Promise<WinBin> {
  if (signal?.aborted) return "powershell";
  const forced = process.env.FLEET_WIN_SHELL as WinBin | undefined;
  if (forced === "pwsh" || forced === "powershell") return forced;
  if (host.winShell) return host.winShell;
  const cached = winBinCache.get(host.ssh);
  if (cached) return cached;
  const detected = await (async (): Promise<WinBin | undefined> => {
    // probe via the always-present Windows PowerShell
    const inner = `if (Get-Command pwsh -EA SilentlyContinue) { 'pwsh' } else { 'powershell' }`;
    const deadline = performance.now() + timeoutMs;
    const connection = fresh ? [...freshConnOpts(host), "-o", "ClearAllForwardings=yes"] : connOpts(host);
    const proc = Bun.spawn(["ssh", ...connection, "-o", "BatchMode=yes",
      "-o", `ConnectTimeout=${connectTimeoutS(host, Math.max(1, Math.ceil(timeoutMs / 1000)))}`, host.ssh,
      "powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", b64utf16le(inner)],
      { stdout: "pipe", stderr: "ignore", env: sshEnv() });
    const out = drain(proc.stdout);
    const expired = Promise.withResolvers<undefined>();
    const cancel = () => {
      try { proc.kill("SIGKILL"); } catch { /* already exited */ }
      // A shared master can retain stdout after this SSH process exits.
      out.cancel();
      expired.resolve(undefined);
    };
    const timer = setTimeout(cancel, Math.max(0, deadline - performance.now()));
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const code = await Promise.race([
        Promise.all([out.done, proc.exited]).then(([, code]) => code),
        expired.promise,
      ]);
      if (code !== 0 || signal?.aborted || performance.now() >= deadline) return undefined;
      return out.text().includes("pwsh") ? "pwsh" : "powershell";
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  })().catch(() => undefined);
  // A timeout, cancellation, or failed connection cannot identify the shell.
  if (detected) winBinCache.set(host.ssh, detected);
  return detected ?? "powershell";
}

export function buildArgs(host: Host, command: string, shell: Shell, winBin: WinBin = "powershell", cwd?: string, fresh = false, wslRoot = false, connectTimeout = 15): {
  args: string[];
  stdin?: Uint8Array;
} {
  const connection = fresh ? freshConnOpts(host) : connOpts(host);
  const ssh = ["ssh", ...connection, "-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectTimeout}`, host.ssh];

  if (host.os === "windows") {
    if (shell === "bash")
      throw new Error(`${host.name} is a Windows host — use shell "wsl" for bash (or "powershell")`);
    if (shell === "wsl") {
      const distro = host.wsl ?? "Ubuntu";
      const script = cwd ? withCwdBash(command, cwd) : command;
      // distro is quoted for PowerShell so a name with spaces/quotes can't
      // break out of the (otherwise fixed) wrapper line
      const inner = `& wsl -d '${psEsc(distro)}'${wslRoot ? " -u root" : ""} -- bash -s`;
      return { args: [...ssh, winBin, "-NoProfile", "-NonInteractive",
        "-EncodedCommand", b64utf16le(inner)],
        stdin: new TextEncoder().encode(script + "\n") };
    }
    // Native PowerShell reads the entire program from stdin. This keeps command
    // text and secrets out of both the local ssh argv and the remote process argv,
    // and removes Windows' EncodedCommand length ceiling. The done-marker wrapper
    // runs the program from a temp .ps1, which a Restricted policy would refuse.
    const script = cwd ? withCwdPwsh(command, cwd) : command;
    return { args: [...ssh, winBin, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"],
      // -Command - needs an empty line to submit a final multiline statement.
      stdin: new TextEncoder().encode(script + "\n\n") };
  }

  // linux / mac: feed the script to `bash -ls` via stdin — zero interpolation
  const script = cwd ? withCwdBash(command, cwd) : command;
  return { args: [...ssh, "bash", "-ls"],
    stdin: new TextEncoder().encode(script + "\n") };
}

/** Windows PowerShell 5.1 mixes CLIXML records with plain stderr, even between
 *  the CLIXML header and its XML. Keep plain text and decoded error records. */
export function stripClixml(stderr: string): string {
  const header = stderr.indexOf("#< CLIXML");
  if (header < 0) return stderr;
  const decoded = stderr.slice(header).replace(/#< CLIXML(?:\r?\n|$)|<Objs\b[\s\S]*?(?:<\/Objs>|$)/g, (record) => {
    if (record.startsWith("#")) return "";
    const errors: string[] = [];
    for (const [, text] of record.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)) {
      errors.push(text!
        .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&"));
    }
    if (!record.endsWith("</Objs>")) {
      // A channel error can arrive after PowerShell's final XML is cut short.
      // Don't leak fragments of that XML; keep only recognizable SSH lines.
      const lastRecord = Math.max(record.lastIndexOf("</S>"), record.lastIndexOf("</Obj>"));
      const tail = lastRecord < 0 ? record : record.slice(record.indexOf(">", lastRecord) + 1);
      const diagnostics = tail.match(/^(?:ssh:|kex_exchange_identification:|banner exchange:|Connection (?:closed|reset) by\b)[^\r\n]*/gm);
      if (diagnostics) {
        const decoded = errors.join("").trimEnd();
        return decoded ? `${decoded}\n${diagnostics.join("\n")}` : diagnostics.join("\n");
      }
    }
    return errors.join("");
  });
  return (stderr.slice(0, header) + decoded).trimEnd();
}

/** Run one command on one host under a wall-clock cap. ssh's ConnectTimeout
 *  only bounds the CONNECTION — a remote command that hangs would otherwise
 *  block forever. The cap: per-call `opts.timeoutMs`, else FLEET_EXEC_TIMEOUT
 *  (seconds), else the host's execTimeoutS setting. With no runtime cap,
 *  Windows SSH startup has a single 20-second budget. On expiry: exit 124. */
export async function exec(
  host: Host,
  command: string,
  shell: Shell = "auto",
  opts: ExecOptions = {},
): Promise<ExecResult> {
  return overRoutes(host, (route) => execOnce(route, command, shell, opts));
}

/** Run `attempt` on `host`, and once more on its Tailscale twin when the first
 *  try never reached the machine (`notStarted`). A try that started is final. */
async function overRoutes(host: Host, attempt: (route: Host) => Promise<ExecResult>): Promise<ExecResult> {
  const first = await attempt(host);
  if (!first.notStarted) return first;
  const twin = tailscaleTwin(host);
  if (!twin) return first;
  const why = NO_ROUTE.exec(first.stderr)?.[0].trim()
    ?? first.stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? `exit ${first.code}`;
  const second = await attempt(twin);
  const note = `fleet: ${host.name}: LAN route failed (${why}); `
    + (second.notStarted ? `${twin.name} over Tailscale failed too` : `ran on ${twin.name} over Tailscale`);
  return { ...second, host: host.name, stderr: [note, second.stderr].filter(Boolean).join("\n") };
}

/** The Tailscale host of the dual-boot machine whose boot reaches `host` over the
 *  LAN (`machines.<m>.boots.<os>.lan`), or undefined. */
export function tailscaleTwin(host: Host): Host | undefined {
  const cfg = activeConfig();
  for (const machine of Object.values(cfg?.machines ?? {})) {
    for (const boot of Object.values(machine.boots)) {
      if (boot.lan === host.name && boot.host !== host.name) return cfg?.hosts[boot.host];
    }
  }
  return undefined;
}

/** ssh's own messages for a connection that never reached a shell. */
const NO_ROUTE = /^(?:ssh: connect to host .*|ssh: Could not resolve hostname .*|kex_exchange_identification: .*|Connection timed out during banner exchange|Connection closed by .* port \d+|Connection to .* port \d+ timed out|ssh_dispatch_run_fatal: Connection to .*: Operation timed out)\r?$/m;

/** Whether ssh's stderr says the connection never reached a shell. */
export const neverConnected = (stderr: string) => NO_ROUTE.test(stderr);

async function execOnce(
  host: Host,
  command: string,
  shell: Shell,
  opts: ExecOptions,
): Promise<ExecResult> {
  if (host.transport === "daytona") {
    if (shell !== "auto" && shell !== "bash")
      return { host: host.name, ok: false, code: 1, stdout: "",
        stderr: `${host.name} is a daytona sandbox — only bash is available` };
    return dtExec(host, command, { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? (execTimeoutMs(host) || undefined) });
  }
  const resolved: Shell = shell === "auto"
    ? (host.os === "windows" ? "powershell" : "bash")
    : shell;
  const timeoutMs = opts.timeoutMs ?? execTimeoutMs(host);
  const windows = host.os === "windows";
  const startupOnly = windows && timeoutMs === 0;
  const budgetMs = startupOnly ? WIN_SSH_STARTUP_MS : timeoutMs;
  const deadline = budgetMs > 0 ? performance.now() + budgetMs : Infinity;
  const timeoutReason = `fleet: ${startupOnly ? "Windows SSH command startup" : "command"} timed out after ${Math.round(budgetMs / 1000)}s`;
  const winBin = windows && resolved !== "bash"
    ? await resolveWinBin(host, deadline - performance.now(), opts.fresh) : "powershell";
  // A timer can fire a fraction of a millisecond early. Too little time to run anything is none.
  if (deadline - performance.now() < 1)
    return { host: host.name, ok: false, code: 124, stdout: "", timedOut: true, notStarted: true, stderr: timeoutReason };
  const marker = doneMarker();
  const reportShell: Shell = resolved === "powershell" ? "powershell" : "bash";
  // The cwd change goes INSIDE the wrapper, so a missing directory is a
  // reported failure rather than a statement PowerShell steps past.
  const located = opts.cwd ? (reportShell === "powershell" ? withCwdPwsh : withCwdBash)(command, opts.cwd) : command;
  if (resolved === "powershell" && winBin === "pwsh" && winSessionEnabled(host) && !opts.fresh) {
    const s = await trySessionExec(host, located, timeoutMs > 0 ? Math.max(1, deadline - performance.now()) : 0);
    if (s) {
      const err = stripClixml(s.stderr.trimEnd());
      if (s.timedOut) return { host: host.name, ok: false, code: 124, stdout: s.stdout, timedOut: true,
        stderr: (err + `\nfleet: command timed out after ${Math.round(timeoutMs / 1000)}s`).trim() };
      return { host: host.name, ok: s.code === 0, code: s.code, stdout: s.stdout, stderr: err.trim() };
    }
  }
  const startMarker = startupOnly ? marker.replace("_DONE_", "_START_") : undefined;
  const startLine = startMarker ? new RegExp(`(?:^|\\r?\\n)${startMarker}\\r?\\n`) : undefined;
  const script = withDoneMarker(located, reportShell, marker, startMarker);
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0)
    return { host: host.name, ok: false, code: 124, stdout: "", timedOut: true, notStarted: true, stderr: timeoutReason };
  const { args, stdin } = buildArgs(host, script, resolved, winBin, undefined, opts.fresh, opts.wslRoot,
    connectTimeoutS(host, windows ? Math.max(1, Math.ceil(remainingMs / 1000)) : 15));

  const proc = Bun.spawn(args, {
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: sshEnv(),
  });
  // Both streams are read incrementally. An ssh multiplexing client hands its
  // stdio to the control master, so killing the client does not close these
  // pipes: they stay open until the REMOTE command ends. Once fleet stops a
  // call (timeout, or the completion marker's grace), it returns what it has
  // after a short drain instead of waiting for that end-of-output.
  let stoppedBy: "timeout" | "released" | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onStop: () => void = () => {};
  const stopped = new Promise<void>((resolve) => { onStop = resolve; });
  function stop(why: NonNullable<typeof stoppedBy>) {
    if (stoppedBy) return;
    stoppedBy = why;
    proc.kill(why === "released" ? "SIGTERM" : "SIGKILL");
    setTimeout(onStop, STOP_DRAIN_MS);
  }
  const completed = new RegExp(`(?:^|\\n)${marker}(?:-?\\d+|\\?)\\r?\\n`);
  let started = false;
  const out = drain(proc.stdout);
  const errStream = drain(proc.stderr, (text) => {
    if (graceTimer || stoppedBy) return;
    const done = completed.test(text);
    if (done || startLine?.test(text)) started = true;
    if (timer && (done || startLine?.test(text))) {
      if (performance.now() >= deadline) {
        stop("timeout");
        return;
      }
      clearTimeout(timer);
      timer = undefined;
    }
    // The command finished on time; only its output-drain grace remains.
    if (done) graceTimer = setTimeout(() => stop("released"), doneGraceMs(host));
  });
  if (budgetMs > 0) timer = setTimeout(() => stop("timeout"), Math.max(0, deadline - performance.now()));
  const finished = await Promise.race([
    Promise.all([out.done, errStream.done, proc.exited]).then(() => true),
    stopped.then(() => false),
  ]);
  // A process and both pipes can finish before an overdue timer callback runs.
  if (finished && timer && !stoppedBy && performance.now() >= deadline) stoppedBy = "timeout";
  if (!finished) { out.cancel(); errStream.cancel(); }
  const exited = finished ? await proc.exited : (proc.exitCode ?? 1);
  const stdout = out.text();
  const rawErr = startLine ? errStream.text().replace(startLine, "") : errStream.text();
  clearTimeout(timer);
  clearTimeout(graceTimer);
  const done = takeDoneMarker(rawErr, marker);
  // Two concurrent calls can both try to become the master; the loser says so
  // and runs unmultiplexed. That is ssh's bookkeeping, not the command's stderr.
  const stderr = done.stderr.replace(/^ControlSocket .* already exists, disabling multiplexing\r?\n?/gm, "");
  const err = host.os === "windows" ? stripClixml(stderr.trimEnd()) : stderr.trimEnd();
  // No start marker, no marker status, no output: the shell never ran.
  const notStarted = !started && typeof done.code !== "number" && stdout === ""
    && (startLine !== undefined || (exited === 255 && neverConnected(err)))
    && (stoppedBy === "timeout" ? startupOnly : exited === 255)
    ? { notStarted: true as const } : {};
  if (stoppedBy === "timeout") {
    return { host: host.name, ok: false, code: 124, timedOut: true, stdout, ...notStarted,
      stderr: (err + `\n${timeoutReason}`).trim() };
  }
  // The marker's status wins when it has one: it survives a session fleet had
  // to stop waiting for, and it carries Windows exit codes above 1.
  const code = typeof done.code === "number" ? done.code
    : stoppedBy === "released" ? 1 : exited;
  const note = stoppedBy === "released" && done.code === null
    ? "\nfleet: stopped waiting after the command finished; its exit status was not observable" : "";
  return { host: host.name, ok: code === 0, code, stdout, ...notStarted,
    stderr: (err + note).trim() };
}

/** Two hops cost more than one: a proxied host gets extra headroom unless the
 *  caller, FLEET_PROBE_TIMEOUT_MS or a probeTimeoutMs setting pinned the cap. */
export const PROXY_PROBE_BONUS_MS = 2000;

/** Why a probe said "down". `proxy` means fleet never got as far as the host —
 *  reporting that as a dead box is the lie this exists to prevent. */
export interface ProbeResult { up: boolean; via?: string; down?: "proxy" | "host" }

/** Fast reachability probe — a single `ssh … echo ok` that works on every OS
 *  (bare `echo ok` runs in cmd/sh without any shell-detection round-trip, so a
 *  dead Windows host costs ONE timeout, not the two that the full exec path pays
 *  via resolveWinBin). Capped by a wall-clock kill so a hung `.local` mDNS
 *  lookup (which ssh's ConnectTimeout does NOT bound) can't dominate a fan-out.
 *  Override the cap with FLEET_PROBE_TIMEOUT_MS or the probeTimeoutMs setting. */
export async function probeDetail(host: Host, capMs?: number, { fresh = false } = {}): Promise<ProbeResult> {
  const configured = probeTimeout(host);
  if (host.transport === "daytona") return { up: await dtProbe(host, capMs ?? configured.ms) };
  const proxy = resolveProxy(host);
  let cap = capMs ?? configured.ms;
  if (proxy) {
    // Cheap pre-flight, memoized ~30s so a fan-out across a proxied group does
    // not stampede the endpoint with N TCP connects.
    if (!await proxyReachableCached(proxy.spec)) return { up: false, via: proxy.name, down: "proxy" };
    if (capMs === undefined && !configured.pinned) cap += PROXY_PROBE_BONUS_MS;
  }
  const connectTimeout = Math.max(1, Math.ceil(cap / 1000));
  const connection = fresh ? [...freshConnOpts(host), "-o", "ClearAllForwardings=yes"] : connOpts(host);
  const proc = Bun.spawn(["ssh", ...connection, "-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectTimeout}`,
    host.ssh, "echo ok"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: sshEnv() });
  // A killed mux client's stdout stays open in its ControlMaster until the
  // remote command ends, so the cap cancels the read too: an abandoned read
  // kept fleet alive for minutes behind a stalled master.
  const out = drain(proc.stdout);
  const ran = Promise.all([out.done, proc.exited]).then(([, code]) => code === 0 && out.text().trim() === "ok");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const capped = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => { proc.kill(); out.cancel(); resolve(false); }, Math.max(0, cap));
  });
  try {
    const up = await Promise.race([ran, capped]);
    return { up, via: proxy?.name, down: up ? undefined : "host" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function probe(host: Host, capMs?: number): Promise<boolean> {
  return (await probeDetail(host, capMs)).up;
}

/** Stream a remote program's output live to the local terminal (inherited
 *  stdout/stderr), for `fleet jobs tail -f`. The program is fleet's own fixed
 *  script: bash on POSIX, PowerShell on Windows. From a terminal it gets a pty,
 *  so Ctrl-C hangs up the remote side too. Without one (a pipe, a monitor, a
 *  closed stdin) it gets none: a pty whose stdin hits EOF ended the Windows
 *  console session before the first line. */
export function execStream(host: Host, command: string): Promise<number> {
  const tty = process.stdin.isTTY === true;
  const remote = host.os === "windows"
    ? ["powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", b64utf16le(command)]
    : ["bash", "-lc", `'${bashEsc(command)}'`];
  // A large encoded command is sent in the mux session request alongside
  // the stdio FDs; macOS can reject that sendmsg with "Message too long".
  const connection = host.os === "windows" ? freshConnOpts(host) : connOpts(host);
  const proc = Bun.spawn(["ssh", tty ? "-tt" : "-T", ...connection, "-o", "BatchMode=yes", "-o", "ConnectTimeout=15",
    host.ssh, ...remote],
    { stdin: tty ? "inherit" : "ignore", stdout: "inherit", stderr: "inherit", env: sshEnv() });
  return proc.exited;
}

/** Diagnostic ssh attempt: `ssh -vv … echo` capturing the verbose stderr, for
 *  `fleet doctor`. Returns whether it connected, the timing, and the raw verbose
 *  log to mine for the failure reason. */
export async function sshDiagnose(host: Host, timeoutS = 8): Promise<{ ok: boolean; stderr: string; ms: number }> {
  if (!Number.isFinite(timeoutS) || timeoutS <= 0) throw new Error("diagnostic timeout must be finite and positive");
  const start = Date.now();
  // Override config-defined masters too: doctor must test a fresh connection.
  const proc = Bun.spawn(["ssh", "-vv", ...freshConnOpts(host), "-o", "ClearAllForwardings=yes",
    "-o", "BatchMode=yes", "-o", `ConnectTimeout=${Math.max(1, Math.ceil(timeoutS))}`,
    host.ssh, "echo fleet-ok"], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: sshEnv() });
  const readers = [proc.stdout.getReader(), proc.stderr.getReader()];
  const read = async (reader: (typeof readers)[number]) => {
    const decoder = new TextDecoder();
    let output = "";
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return output + decoder.decode();
        output += decoder.decode(chunk.value, { stream: true });
      }
    } finally { reader.releaseLock(); }
  };
  let timedOut = false;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
    // Give buffered diagnostics one event-loop turn to drain after the kill,
    // then close pipes that another process may have inherited from SSH.
    cancelTimer = setTimeout(() => {
      for (const reader of readers) void reader.cancel().catch(() => {});
    }, 10);
  }, timeoutS * 1000);
  try {
    const [stdout, stderr, code] = await Promise.all([read(readers[0]!), read(readers[1]!), proc.exited]);
    return {
      ok: !timedOut && code === 0 && stdout.includes("fleet-ok"),
      stderr: timedOut ? `${stderr}\nfleet: SSH diagnosis timed out after ${timeoutS}s`.trim() : stderr,
      ms: Date.now() - start,
    };
  } finally {
    clearTimeout(timer);
    if (cancelTimer) clearTimeout(cancelTimer);
  }
}

/** Interactive ssh with inherited stdio (for `fleet ssh <host>`). */
export function sshInteractive(host: Host): Promise<number> {
  const proc = Bun.spawn(["ssh", ...connOpts(host), host.ssh], {
    stdin: "inherit", stdout: "inherit", stderr: "inherit", env: sshEnv(),
  });
  return proc.exited;
}

export interface TransferOptions {
  /** Copy with rsync --partial so a rerun continues an interrupted file and skips finished ones. */
  resume?: boolean;
  /** Let the copier draw its progress meter on this terminal. */
  progress?: boolean;
}

async function runCopier(host: Host, argv: string[], progress?: boolean): Promise<ExecResult> {
  // scp and rsync draw their meters on stdout, and only when it is a terminal.
  const proc = Bun.spawn(argv, { stdout: progress ? "inherit" : "pipe", stderr: "pipe", env: sshEnv() });
  const [stdout, stderr, code] = await Promise.all([
    proc.stdout ? new Response(proc.stdout).text() : "",
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  // ssh only prints these before the copy starts, so another route cannot copy twice.
  return { host: host.name, ok: code === 0, code, stdout: stdout.trimEnd(), stderr: stderr.trimEnd(),
    ...(code !== 0 && neverConnected(stderr) ? { notStarted: true as const } : {}) };
}

/** `operands` come after `--`, so a source named `-S./payload` is a file, never
 *  an scp or rsync option. */
function runScp(host: Host, flags: string[], operands: string[], progress?: boolean): Promise<ExecResult> {
  return runCopier(host,
    ["scp", ...connOpts(host), "-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectTimeoutS(host, 15)}`, ...flags, "--", ...operands], progress);
}

/** A local copier operand that cannot read as an option or a `host:path`.
 *  scp and rsync take a word with a colon before any slash as remote, so a
 *  relative local path that starts with `-` or holds a colon gets `./`.
 *  Absolute paths, and Windows drive paths on a Windows controller, stay as
 *  they are: the copiers already read those as local. */
export function localOperand(path: string, platform: NodeJS.Platform = process.platform): string {
  if (path.startsWith("/")) return path;
  if (platform === "win32" && (/^[A-Za-z]:/.test(path) || /^[\\/]/.test(path))) return path;
  return path.startsWith("-") || path.includes(":") ? `./${path}` : path;
}

let rsyncFlavor: "gnu" | "openrsync" | undefined;
/** GNU rsync takes `-s` and ships paths inside its protocol; macOS openrsync has
 *  no `-s`, so the remote login shell parses them and they need quoting. */
function localRsyncFlavor(): "gnu" | "openrsync" {
  if (!rsyncFlavor) {
    const r = Bun.spawnSync(["rsync", "--version"], { stdout: "pipe", stderr: "pipe" });
    rsyncFlavor = /openrsync/i.test(r.stdout.toString() + r.stderr.toString()) ? "openrsync" : "gnu";
  }
  return rsyncFlavor;
}

/** A remote rsync path. The server starts in the home directory, so a leading
 *  `~/` becomes a relative path instead of relying on tilde expansion. */
export function rsyncRemotePath(path: string, flavor: "gnu" | "openrsync"): string {
  const rel = path === "~" ? "." : path.startsWith("~/") ? path.slice(2) || "." : path;
  return flavor === "gnu" ? rel : `'${rel.replaceAll("'", `'\\''`)}'`;
}

/** rsync over fleet's ssh options. `--partial` keeps an interrupted file, and the
 *  next run uses it as the delta basis; `-t` lets a rerun skip finished files.
 *  The ssh options go through a throwaway wrapper script, because rsync's `-e`
 *  splitting cannot carry a quoted ProxyCommand. */
async function runRsync(host: Host, operands: string[], recursive: boolean, progress?: boolean): Promise<ExecResult> {
  if (host.transport === "daytona" || host.os === "windows")
    return { host: host.name, ok: false, code: 2, stdout: "",
      stderr: `--resume needs rsync on both ends; ${host.name} is ${host.transport === "daytona" ? "a sandbox" : "Windows"}. Copy without --resume.` };
  const dir = mkdtempSync(join(tmpdir(), "fleet-rsync-"));
  const wrapper = join(dir, "ssh");
  const quote = (a: string) => `'${a.replaceAll("'", `'\\''`)}'`;
  writeFileSync(wrapper, `#!/bin/sh\nexec ssh ${[...connOpts(host), "-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectTimeoutS(host, 15)}`].map(quote).join(" ")} "$@"\n`, { mode: 0o700 });
  try {
    return await runCopier(host, ["rsync", "-t", "--partial", ...(recursive ? ["-r"] : []),
      ...(localRsyncFlavor() === "gnu" ? ["-s"] : []),
      ...(progress ? ["--progress"] : []), "-e", wrapper, "--", ...operands], progress);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Win32 OpenSSH/SFTP accepts forward-slash remote paths. Native backslashes
 * are consumed or misinterpreted before the server opens the file. A drive path
 * gets the leading `/` of the SFTP form (`/C:/a/b`, what the server's realpath
 * reports): scp treats a path without one as relative and prefixes the remote
 * home directory. */
export function scpRemotePath(host: Host, remote: string): string {
  if (host.os !== "windows") return remote;
  const path = remote.replaceAll("\\", "/");
  return /^[A-Za-z]:(\/|$)/.test(path) ? `/${path}` : path;
}

/** Join N per-source results into one. Used for the daytona fallback, which has
 *  no multi-source primitive and so copies one file per API call. */
function mergeScpResults(host: Host, rs: ExecResult[]): ExecResult {
  const bad = rs.find((r) => !r.ok);
  return {
    host: host.name, ok: !bad, code: bad?.code ?? 0,
    stdout: rs.map((r) => r.stdout).filter(Boolean).join("\n"),
    stderr: rs.map((r) => r.stderr).filter(Boolean).join("\n"),
  };
}

/** scp local file(s)/dir(s) to host:remote. A Windows remote path goes through
 *  `scpRemotePath` (`C:\…` and `C:/…` both become `/C:/…`).
 *  `recursive` (scp -r) copies a directory tree. With more than one source,
 *  `remote` must be an existing directory — scp itself enforces that. */
export async function scp(
  host: Host, local: string | string[], remote: string, recursive = false, opts: TransferOptions = {},
): Promise<ExecResult> {
  const locals = Array.isArray(local) ? local : [local];
  if (!locals.length) throw new Error("scp needs at least one source path");
  if (host.transport === "daytona") {
    if (recursive) return { host: host.name, ok: false, code: 1, stdout: "",
      stderr: "cp -r to a dt: sandbox is not supported yet — tar locally and push the archive" };
    // No multi-source upload in the SDK: push each file into the destination dir.
    if (locals.length === 1) return dtPush(host, locals[0]!, remote);
    return mergeScpResults(host, await Promise.all(
      locals.map((l) => dtPush(host, l, joinRemote(remote, l)))));
  }
  const sources = locals.map((l) => localOperand(l));
  return overRoutes(host, (route) => opts.resume
    ? runRsync(route, [...sources, `${route.ssh}:${rsyncRemotePath(remote, localRsyncFlavor())}`], recursive, opts.progress)
    : runScp(route, recursive ? ["-r"] : [], [...sources, `${route.ssh}:${scpRemotePath(route, remote)}`], opts.progress));
}

/** scp host:remote → local (pull). Mirror of `scp`, for retrieving file(s)/dir(s)
 *  the remote produced (e.g. a screenshot). Remote paths as in `scp`.
 *  With more than one source, `local` must be an existing directory. */
export async function scpPull(
  host: Host, remote: string | string[], local: string, recursive = false, opts: TransferOptions = {},
): Promise<ExecResult> {
  const remotes = Array.isArray(remote) ? remote : [remote];
  if (!remotes.length) throw new Error("scp needs at least one source path");
  if (host.transport === "daytona") {
    if (recursive) return { host: host.name, ok: false, code: 1, stdout: "",
      stderr: "cp -r from a dt: sandbox is not supported yet — tar in the sandbox and pull the archive" };
    if (remotes.length === 1) return dtPull(host, remotes[0]!, local);
    return mergeScpResults(host, await Promise.all(
      remotes.map((r) => dtPull(host, r, joinRemote(local, r)))));
  }
  const dest = localOperand(local);
  return overRoutes(host, (route) => opts.resume
    ? runRsync(route, [...remotes.map((r) => `${route.ssh}:${rsyncRemotePath(r, localRsyncFlavor())}`), dest], recursive, opts.progress)
    : runScp(route, recursive ? ["-r"] : [], [...remotes.map((r) => `${route.ssh}:${scpRemotePath(route, r)}`), dest], opts.progress));
}

/** `dir` + the basename of `src` — how scp names each file when the destination
 *  is a directory. Handles both separators so Windows sources land correctly. */
function joinRemote(dir: string, src: string): string {
  const base = src.split(/[\\/]/).filter(Boolean).pop() ?? src;
  return dir.endsWith("/") || dir.endsWith("\\") ? dir + base : `${dir}/${base}`;
}
