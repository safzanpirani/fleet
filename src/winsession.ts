/**
 * A kept-open PowerShell session per Windows host.
 *
 * Every one-shot Windows exec pays for ssh session setup plus a fresh pwsh,
 * about 0.6 s on a LAN host. A pwsh that stays open answers a PowerShell call
 * in tens of milliseconds. A local broker process (`fleet __win-session <host>`)
 * holds that pwsh over its own ssh connection and serves requests on a unix
 * socket. `exec` asks the broker first and falls back to the one-shot path when
 * the broker is missing, starting, or busy, so no call ever waits on it.
 *
 * Isolation between calls: each program runs in a child scope, from the
 * session's starting directory, with environment variables restored afterwards.
 * `$global:` state and imported modules persist. Each program runs as a script
 * file, so `exit N` ends only the program and reports N exactly. A timeout
 * ends the session; the next call starts a new one.
 *
 * Children get NUL as stdin. The session reads requests from its own stdin
 * handle, so a native program that reads stdin (findstr, cua-driver) would
 * otherwise swallow the requests that follow.
 */
import { createHash } from "node:crypto";
import { closeSync, openSync, rmSync } from "node:fs";
import { dlopen, FFIType } from "bun:ffi";
import type { FileSink, Socket } from "bun";
import { homedir } from "node:os";
import { join } from "node:path";
import { activeConfig, activePolicy, assertFeature, featureRefusal, hostKeyOpts, loadPolicy, POLICY_PATH, type FleetConfig, type FleetPolicy, type Host } from "./config.ts";
import { sshEnv } from "./ssh.ts";
import { fleetReinvocation, proxyControlKey, proxyOpts } from "./proxy.ts";
import { winSessionIdleMs } from "./settings.ts";
import { fleetStateDir } from "./perms.ts";

const READY = "__FLEET_SESSION_READY__";
const PIPE_PROBE = "__FLEET_PIPE__";

/** Remove the pipeline probe the session prints before its end marker. Its
 *  absence means the program's pipeline output never reached stdout. The probe
 *  starts a line; when the program's output did not end in a newline, the
 *  session wrote one before a `PIPE_PROBE + "N"` probe, and that newline is
 *  removed again so stdout keeps the program's exact bytes. */
export function takePipeProbe(stdout: string, end: string): { stdout: string; probed: boolean } {
  const added = stdout.lastIndexOf(`\n${PIPE_PROBE}N${end}`);
  if (added >= 0) return { stdout: stdout.slice(0, added), probed: true };
  const at = stdout.lastIndexOf(PIPE_PROBE + end);
  if (at < 0 || (at > 0 && stdout[at - 1] !== "\n")) return { stdout, probed: false };
  return { stdout: stdout.slice(0, at), probed: true };
}

/** The pwsh program the session runs. Each request is the end marker on its
 *  own line, the base64 program in lines of at most 2000 characters, and a
 *  blank line. After the program, the session writes the
 *  end marker plus the exit status to stdout AND stderr, so the broker knows
 *  both streams are complete. */
export function sessionLoopScript(): string {
  // TODO(review): global functions and imported modules persist; decide whether full runspace isolation is required.
  return `$ErrorActionPreference = 'Continue'
try { $PSStyle.OutputRendering = 'PlainText' } catch {}
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -Namespace FleetSession -Name Std -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern bool SetStdHandle(int n, System.IntPtr h);
[DllImport("kernel32.dll")] public static extern System.IntPtr GetStdHandle(int n);
[DllImport("kernel32.dll")] public static extern bool SetHandleInformation(System.IntPtr h, int mask, int flags);
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string name, uint access, uint share, System.IntPtr sa, uint disposition, uint flags, System.IntPtr template);
// A per-call output file is written through two routes: native children write
// through the inherited handle, and [Console]::Out writes through a FileStream
// that remembers its own offset. With write access each route overwrote the
// other's bytes, and Windows PowerShell 5.1 threw instead. Append-only access
// (FILE_APPEND_DATA without FILE_WRITE_DATA) makes the kernel put every write
// at the end of the file, in the order the writes happen.
public static System.IO.FileStream AppendOnly(string path) {
  // FILE_APPEND_DATA | FILE_READ_ATTRIBUTES | DELETE | SYNCHRONIZE; share read, write, delete;
  // CREATE_NEW; FILE_ATTRIBUTE_NORMAL | FILE_FLAG_DELETE_ON_CLOSE.
  var handle = CreateFileW(path, 0x4 | 0x80 | 0x10000 | 0x100000, 7, System.IntPtr.Zero, 1, 0x80 | 0x04000000, System.IntPtr.Zero);
  if (handle.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
  return new System.IO.FileStream(handle, System.IO.FileAccess.Write, 1);
}
public static string Snapshot(string path) {
  using (var stream = new System.IO.FileStream(path, System.IO.FileMode.Open, System.IO.FileAccess.Read, System.IO.FileShare.ReadWrite | System.IO.FileShare.Delete)) {
    // Read a fixed boundary, not ReadToEnd: descendants may still append.
    var bytes = new byte[checked((int)stream.Length)];
    int read = 0, n;
    while (read < bytes.Length && (n = stream.Read(bytes, read, bytes.Length - read)) > 0) read += n;
    return System.Text.Encoding.UTF8.GetString(bytes, 0, read);
  }
}
// The writer pwsh's console host keeps for good. Each call points it at that
// call's file, so formatted output, Write-Host and [Console]::Out land in the
// same file as native output, in order, and the host never holds a disposed one.
public sealed class Switch : System.IO.TextWriter {
  public System.IO.TextWriter Inner;
  public Switch(System.IO.TextWriter inner) { Inner = inner; }
  public override System.Text.Encoding Encoding { get { return Inner.Encoding; } }
  public override void Write(char value) { Inner.Write(value); }
  public override void Write(string value) { Inner.Write(value); }
  public override void Write(char[] buffer, int index, int count) { Inner.Write(buffer, index, count); }
  public override void WriteLine(string value) { Inner.WriteLine(value); }
  public override void Flush() { Inner.Flush(); }
}
'@
$__fsReader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), (New-Object System.Text.UTF8Encoding($false)))
$__fsNul = [System.IO.File]::Open('NUL', 'Open', 'Read')
# Children inherit stdin by handle value, so NUL must be inheritable, or a
# child that duplicates its stdin (Python's subprocess) gets "handle is invalid".
[void][FleetSession.Std]::SetHandleInformation($__fsNul.SafeFileHandle.DangerousGetHandle(), 1, 1)
[void][FleetSession.Std]::SetStdHandle(-10, $__fsNul.SafeFileHandle.DangerousGetHandle())
$__fsHome = (Get-Location).Path
$__fsFile = Join-Path ([IO.Path]::GetTempPath()) ('fleet-session-' + $PID + '.ps1')
$__fsEnv = @{}; Get-ChildItem env: | ForEach-Object { $__fsEnv[$_.Name] = $_.Value }
$__fsStdOut = [FleetSession.Std]::GetStdHandle(-11); $__fsStdErr = [FleetSession.Std]::GetStdHandle(-12)
$__fsConsoleOut = [Console]::Out; $__fsConsoleErr = [Console]::Error
$__fsOut = [FleetSession.Std+Switch]::new($__fsConsoleOut); $__fsErr = [FleetSession.Std+Switch]::new($__fsConsoleErr)
[Console]::SetOut($__fsOut); [Console]::SetError($__fsErr)
# pwsh's console host caches [Console]::Out in its output serializer on its
# first formatted write and never looks again. Make that first write here,
# while [Console]::Out is the switch: a first write during a call would bind
# every later formatted write to that call's disposed file ("Cannot access a
# closed Stream"), and each call after it would lose its output.
'${READY}' | Out-Default
while ($null -ne ($__fsLine = $__fsReader.ReadLine())) {
  if (-not $__fsLine) { continue }
  # A request is its end marker on one line, then the base64 program in short
  # lines, then a blank line: a single line near 8 KB never arrived whole.
  $__fsEnd = $__fsLine.Trim()
  $__fsB64 = New-Object System.Text.StringBuilder
  while ($null -ne ($__fsChunk = $__fsReader.ReadLine()) -and $__fsChunk) { [void]$__fsB64.Append($__fsChunk) }
  $__fsSrc = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__fsB64.ToString())) + "\`n" + '$global:__fleetOk = $?; $global:__fleetLast = $global:LASTEXITCODE; $global:__fleetFell = $true'
  # A script file, not a scriptblock: \`exit N\` in a script file ends only that
  # script and sets $LASTEXITCODE, so the program cannot end the session.
  [System.IO.File]::WriteAllText($__fsFile, $__fsSrc)
  Set-Location -LiteralPath $__fsHome
  $global:LASTEXITCODE = 0
  $global:__fleetFell = $false
  $script:__fsCode = 1
  $__fsGlobals = @{}; Get-Variable -Scope Global | Where-Object Name -NotLike '__fs*' | ForEach-Object { $__fsGlobals[$_.Name] = $_.Value }
  # Each call gets new kernel file handles. A detached child inherits only these
  # handles; its late output cannot reach the protocol or any later call.
  $__fsOutPath = Join-Path ([IO.Path]::GetTempPath()) ('fleet-session-' + [Guid]::NewGuid() + '.out')
  $__fsErrPath = Join-Path ([IO.Path]::GetTempPath()) ('fleet-session-' + [Guid]::NewGuid() + '.err')
  $__fsOutFile = [FleetSession.Std]::AppendOnly($__fsOutPath)
  $__fsErrFile = [FleetSession.Std]::AppendOnly($__fsErrPath)
  $__fsOutWriter = [IO.StreamWriter]::new($__fsOutFile, [Text.UTF8Encoding]::new($false), 4096, $true)
  $__fsErrWriter = [IO.StreamWriter]::new($__fsErrFile, [Text.UTF8Encoding]::new($false), 4096, $true)
  $__fsOutWriter.AutoFlush = $true; $__fsErrWriter.AutoFlush = $true
  [void][FleetSession.Std]::SetHandleInformation($__fsOutFile.SafeFileHandle.DangerousGetHandle(), 1, 1)
  [void][FleetSession.Std]::SetHandleInformation($__fsErrFile.SafeFileHandle.DangerousGetHandle(), 1, 1)
  [void][FleetSession.Std]::SetStdHandle(-11, $__fsOutFile.SafeFileHandle.DangerousGetHandle())
  [void][FleetSession.Std]::SetStdHandle(-12, $__fsErrFile.SafeFileHandle.DangerousGetHandle())
  $__fsOut.Inner = $__fsOutWriter; $__fsErr.Inner = $__fsErrWriter
  try {
    # Its own Out-Default, not the loop's: the whole while statement is one
    # pipeline, so a table formatter started by this program's objects would
    # hold them until a later call, after this call's end marker.
    & $__fsFile | Out-Default
    $script:__fsCode = if (-not $global:__fleetFell) { if ($null -ne $global:LASTEXITCODE) { $global:LASTEXITCODE } else { 0 } }
      elseif ($global:__fleetOk) { 0 } elseif ($global:__fleetLast) { $global:__fleetLast } else { 1 }
  } catch {
    [Console]::Error.WriteLine(($_ | Out-String).TrimEnd())
    $script:__fsCode = 1
  } finally {
    $__fsOutWriter.Flush(); $__fsErrWriter.Flush()
    [void][FleetSession.Std]::SetStdHandle(-11, $__fsStdOut)
    [void][FleetSession.Std]::SetStdHandle(-12, $__fsStdErr)
    $__fsOut.Inner = $__fsConsoleOut; $__fsErr.Inner = $__fsConsoleErr
    [Console]::SetOut($__fsOut); [Console]::SetError($__fsErr)
  }
  $__fsNl = ''
  try {
    $__fsSnap = [FleetSession.Std]::Snapshot($__fsOutPath)
    [Console]::Out.Write($__fsSnap)
    # Output without a final newline (curl.exe's body) would glue the probe to
    # its last line. Start the probe's line here and flag it with N, so the
    # broker finds the probe and drops this newline again.
    $__fsNl = if ($__fsSnap.Length -gt 0 -and -not $__fsSnap.EndsWith("\`n")) { [Console]::Out.Write("\`n"); 'N' } else { '' }
    [Console]::Error.Write([FleetSession.Std]::Snapshot($__fsErrPath))
  } finally {
    $__fsOutWriter.Dispose(); $__fsErrWriter.Dispose()
    $__fsOutFile.Dispose(); $__fsErrFile.Dispose()
  }
  # The pipeline probe goes through the same formatter as the program.
  '${PIPE_PROBE}' + $__fsNl + $__fsEnd | Out-Default
  foreach ($__fsVar in @(Get-Variable -Scope Global)) {
    if ($__fsVar.Name -notlike '__fs*' -and -not $__fsGlobals.ContainsKey($__fsVar.Name)) { Remove-Variable -Name $__fsVar.Name -Scope Global -EA SilentlyContinue }
  }
  foreach ($__fsName in $__fsGlobals.Keys) {
    Set-Variable -Name $__fsName -Value $__fsGlobals[$__fsName] -Scope Global -EA SilentlyContinue
  }
  Remove-Item -LiteralPath $__fsFile -Force -EA SilentlyContinue
  foreach ($__fsVar in @(Get-ChildItem env:)) {
    if (-not $__fsEnv.ContainsKey($__fsVar.Name)) { Remove-Item -LiteralPath ('env:' + $__fsVar.Name) -EA SilentlyContinue }
  }
  foreach ($__fsName in $__fsEnv.Keys) {
    if ([Environment]::GetEnvironmentVariable($__fsName) -ne $__fsEnv[$__fsName]) { [Environment]::SetEnvironmentVariable($__fsName, $__fsEnv[$__fsName]) }
  }
  [Console]::Out.WriteLine($__fsEnd + $script:__fsCode); [Console]::Out.Flush()
  [Console]::Error.WriteLine($__fsEnd + $script:__fsCode); [Console]::Error.Flush()
}`;
}

/** The session is on unless turned off, and never inside tests or on a
 *  Windows controller (no unix sockets there). The broker runs whatever
 *  program reaches its socket, so a host that refuses `exec` gets no session:
 *  fleet's own reads there (status, ps, disk, …) take the one-shot path. */
export function winSessionEnabled(
  host: Host, env: NodeJS.ProcessEnv = process.env,
  cfg: FleetConfig | null = activeConfig(), policy: FleetPolicy | null = activePolicy(),
): boolean {
  if (env.FLEET_WIN_SESSION === "0" || env.NODE_ENV === "test") return false;
  if (process.platform === "win32") return false;
  if (host.os !== "windows" || host.transport === "daytona") return false;
  return featureRefusal(host, "exec", cfg, policy) === null;
}

/** Why the session must not run programs on `host`, or undefined when it may:
 *  the config's `exec` gate, and the policy file as it reads now, since root
 *  can refuse exec after a broker started. `policyFile` is a test seam only. */
export async function sessionRefusal(
  host: Host, cfg: FleetConfig | null = activeConfig(), policyFile: string = POLICY_PATH,
): Promise<string | undefined> {
  try { assertFeature([host], "exec", cfg, await loadPolicy(policyFile)); return undefined; }
  catch (error) { return error instanceof Error ? error.message : String(error); }
}

/** One socket per host identity, resolved route and session program, so a fleet
 *  upgrade or connection change never talks to an incompatible broker. */
export function winSessionSocket(host: Host): string {
  const key = createHash("sha256")
    .update(JSON.stringify([host.ssh, proxyControlKey(host), host.hostKeyAlias ?? null, sessionLoopScript()]))
    .digest("hex").slice(0, 16);
  return join(homedir(), ".fleet", `ws-${key}.sock`);
}

export interface SessionReply {
  busy?: boolean;
  stdout: string;
  stderr: string;
  code: number;
  timedOut?: boolean;
  /** The program ended the session (`exit`), so its status is pwsh's. */
  ended?: boolean;
}

const lostReply = (): SessionReply => ({ stdout: "", stderr: "fleet: Windows session connection lost after request; execution status is unknown", code: 1 });

/** How long a broker gets to accept the connection. Nothing has been sent
 *  before it does, so falling back after this is always safe. */
const OPEN_TIMEOUT_MS = 1500;

/** Ask the host's broker to run a PowerShell program. Returns undefined when
 *  there is no broker (and starts one for later calls), it is busy, or it does
 *  not accept in time; the caller then runs the program the one-shot way. */
export async function trySessionExec(
  host: Host, program: string, timeoutMs: number,
): Promise<SessionReply | undefined> {
  const path = winSessionSocket(host);
  const chunks: Buffer[] = [];
  let pending: Uint8Array | undefined;
  let abandoned = false;
  let socket: import("bun").Socket<undefined> | undefined;
  const send = (sock: import("bun").Socket<undefined>) => {
    if (!pending) return;
    const n = sock.write(pending);
    pending = n < pending.length ? pending.subarray(Math.max(0, n)) : undefined;
  };
  let settle: (v: SessionReply | undefined) => void = () => {};
  const result = new Promise<SessionReply | undefined>((resolve) => { settle = resolve; });
  let opened: (v: "open" | "absent") => void = () => {};
  const openState = new Promise<"open" | "absent">((resolve) => { opened = resolve; });
  Bun.connect({
    unix: path,
    socket: {
      open(sock) {
        // A connection that opens after the caller gave up must not run anything.
        if (abandoned) { sock.end(); return; }
        socket = sock;
        opened("open");
        // A socket write can take only part of a large request; the rest goes
        // out as the socket drains.
        pending = new TextEncoder().encode(JSON.stringify({ program, timeoutMs }) + "\n");
        send(sock);
      },
      drain(sock) { send(sock); },
      data(_sock, chunk) { chunks.push(Buffer.from(chunk)); },
      close() {
        // Decode once at the end: a character split across chunks survives.
        try { settle(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { settle(lostReply()); }
      },
      error() { settle(lostReply()); },
      connectError() { opened("absent"); settle(undefined); },
    },
  }).catch(() => { opened("absent"); settle(lostReply()); });

  let openTimer: ReturnType<typeof setTimeout> | undefined;
  const state = await Promise.race([openState,
    new Promise<"slow">((resolve) => { openTimer = setTimeout(() => resolve("slow"), OPEN_TIMEOUT_MS); })]);
  clearTimeout(openTimer);
  if (state !== "open") {
    abandoned = true;
    socket?.terminate();
    if (state === "absent") startBroker(host);
    return undefined;
  }
  // The broker enforces the program's timeout; this bounds a broker that
  // stopped answering. The program may have run, so this is an error, not a
  // silent fallback that could run it twice.
  // TODO(review): define heartbeat policy for a frozen broker when timeoutMs is zero.
  const deadline = timeoutMs > 0 ? timeoutMs + 5_000 : 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<SessionReply>((resolve) => {
    if (deadline > 0) timer = setTimeout(() => resolve({
      stdout: "", stderr: "fleet: the Windows session stopped answering", code: 124, timedOut: true }), deadline);
  });
  const r = await Promise.race([result, stalled]);
  if (timer) clearTimeout(timer);
  // A stalled broker's socket would otherwise keep this process alive.
  if (r?.timedOut) socket?.terminate();
  // Only an explicit busy reply proves the broker did not run the program.
  // A truncated or lost reply after open must never trigger a second run.
  return r?.busy ? undefined : (r ?? lostReply());
}

/** Stop the kept-open session broker for `host`, if one runs. Its pwsh holds
 *  a login made before any later group or policy change. Returns how many
 *  broker processes were signalled. */
export function stopBroker(host: Host): number {
  if (process.platform === "win32") return 0;
  const ps = Bun.spawnSync(["ps", "-axo", "pid=,command="], { stdout: "pipe", stderr: "ignore" });
  let n = 0;
  for (const line of ps.stdout.toString().split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[1]) === process.pid) continue;
    const argv = m[2]!.trim().split(/\s+/);
    const at = argv.indexOf("__win-session");
    if (at >= 0 && argv[at + 1] === host.name && argv.length === at + 2) {
      try { process.kill(Number(m[1]), "SIGTERM"); n++; } catch { /* already gone */ }
    }
  }
  return n;
}

function startBroker(host: Host): void {
  try {
    const proc = Bun.spawn([...fleetReinvocation(), "__win-session", host.name], {
      stdin: "ignore", stdout: "ignore", stderr: "ignore",
      detached: true,
      env: { ...process.env, FLEET_WIN_SESSION: "0" },
    });
    proc.unref();
  } catch { /* the one-shot path still works */ }
}

// Keep the lock inode: unlinking it would let a later starter lock a different
// file while this owner still holds the old one. The kernel releases on death.
let lockLibrary: { symbols: { flock(fd: number, operation: number): number } } | undefined;
export function claimBroker(path: string): (() => void) | undefined {
  lockLibrary ??= dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  const fd = openSync(path + ".lock", "a", 0o600);
  if (lockLibrary.symbols.flock!(fd, 2 | 4) !== 0) { closeSync(fd); return undefined; }
  return () => closeSync(fd);
}

/** What the broker needs from a session. */
export interface BrokerSession {
  readonly dead: boolean;
  run(program: string, timeoutMs: number): Promise<SessionReply>;
  kill(): void;
}
/** Test seams only: the CLI passes none. */
export interface BrokerDeps {
  socket?: string;
  policyFile?: string;
  startSession?: (host: Host) => Promise<BrokerSession>;
}

/** The broker: owns one pwsh session for `host` and serves one request at a
 *  time. Exits after the host's idle timeout (FLEET_WIN_SESSION_IDLE_S, then
 *  settings.winSessionIdleS, default 600 s) without a request. The broker runs
 *  `fleet __win-session <host>`, which loads the same config and inherits the
 *  environment. Returns false when another broker already serves the host.
 *  Throws before claiming anything when the host refuses `exec`, and refuses
 *  each request while it does, since the socket accepts any program. */
export async function runWinSessionBroker(host: Host, deps: BrokerDeps = {}): Promise<boolean> {
  const refusedAtStart = await sessionRefusal(host, activeConfig(), deps.policyFile);
  if (refusedAtStart) throw new Error(refusedAtStart);
  const startSession = deps.startSession ?? Session.start;
  const path = deps.socket ?? winSessionSocket(host);
  fleetStateDir();
  const release = claimBroker(path);
  if (!release) return false;
  // Only the lock owner may remove a socket, including stale sockets.
  rmSync(path, { force: true });

  let session: BrokerSession | undefined;
  let starting: Promise<BrokerSession> | undefined;
  let busy = false;
  let activeReplies = 0;
  let idle: ReturnType<typeof setTimeout>;
  const idleMs = winSessionIdleMs(host);
  const armIdle = () => {
    clearTimeout(idle);
    if (!busy && activeReplies === 0) idle = setTimeout(shutdown, idleMs);
  };
  const shutdown = () => { session?.kill(); server.stop(true); rmSync(path, { force: true }); release(); process.exit(0); };
  const ensure = async () => {
    if (session && !session.dead) return session;
    if (!starting) starting = startSession(host);
    try { session = await starting; return session; }
    finally { starting = undefined; }
  };

  type Client = { buf: string; decoder: TextDecoder; handled: boolean; closed: boolean; replyPending?: boolean; out?: Uint8Array };
  // A socket write can take only part of a large reply; the rest goes out as
  // the socket drains, and only then does the socket close.
  const flush = (sock: Socket<Client>) => {
    const out = sock.data.out;
    if (!out) return;
    const n = sock.write(out);
    sock.data.out = n < out.length ? out.subarray(Math.max(0, n)) : undefined;
    if (!sock.data.out) sock.end();
  };
  const reply = (sock: Socket<Client>, body: object) => {
    if (sock.data.closed) return;
    if (!sock.data.replyPending) { sock.data.replyPending = true; activeReplies++; }
    clearTimeout(idle);
    sock.data.out = new TextEncoder().encode(JSON.stringify(body));
    flush(sock);
  };
  const BUSY = { busy: true, stdout: "", stderr: "", code: 0 };

  const server = (() => { try { return Bun.listen<Client>({
    unix: path,
    socket: {
      open(sock) { sock.data = { buf: "", decoder: new TextDecoder(), handled: false, closed: false }; },
      close(sock) {
        sock.data.closed = true;
        sock.data.out = undefined;
        if (sock.data.replyPending) { activeReplies--; armIdle(); }
      },
      drain(sock) { flush(sock); },
      async data(sock, chunk) {
        if (sock.data.handled) return;
        sock.data.buf += sock.data.decoder.decode(chunk, { stream: true });
        const nl = sock.data.buf.indexOf("\n");
        if (nl < 0) return;
        sock.data.handled = true;
        let req: { program: string; timeoutMs: number };
        try { req = JSON.parse(sock.data.buf.slice(0, nl)); } catch { sock.end(); return; }
        if (busy) { reply(sock, BUSY); return; }
        busy = true;
        clearTimeout(idle);
        const acceptedAt = performance.now();
        try {
          // Root may refuse exec after this broker started. Nothing has run,
          // so the busy reply is honest, and the session's login goes too.
          const refused = await sessionRefusal(host, activeConfig(), deps.policyFile);
          if (refused) { session?.kill(); reply(sock, { ...BUSY, stderr: `fleet: ${refused}`, code: 1 }); return; }
          if (sock.data.closed) return;
          // A session that cannot start has run nothing, so the caller may
          // safely fall back to the one-shot path.
          let s: BrokerSession;
          try { s = await ensure(); } catch { reply(sock, BUSY); return; }
          // A startup wait may outlive its caller. After dispatch, a lost
          // receipt is still unknown; never replay or pretend we canceled it.
          if (sock.data.closed) return;
          const left = req.timeoutMs > 0 ? req.timeoutMs - (performance.now() - acceptedAt) : 0;
          if (req.timeoutMs > 0 && left <= 0) {
            reply(sock, { stdout: "", stderr: "", code: 124, timedOut: true });
            return;
          }
          try { reply(sock, await s.run(req.program, left)); }
          catch { s.kill(); reply(sock, lostReply()); }
        } finally {
          busy = false;
          armIdle();
        }
      },
    },
  }); } catch (error) { release(); throw error; } })();
  armIdle();
  process.on("SIGTERM", shutdown);
  // Warm the session now, so the call after the one that started the broker is fast.
  ensure().catch(() => {});
  return true;
}

class Session {
  dead = false;
  private out = "";
  private err = "";
  private waiters: (() => void)[] = [];
  private constructor(private proc: ReturnType<typeof Bun.spawn>) {}

  static async start(host: Host): Promise<Session> {
    // The transport owns ssh and watches our stdin for EOF even while a remote
    // program is busy. Broker SIGKILL therefore cannot leave its ssh orphaned.
    const proc = Bun.spawn([...fleetReinvocation(), "__win-session-transport", host.name],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: sshEnv() });
    const s = new Session(proc);
    s.pump(proc.stdout as ReadableStream<Uint8Array>, "out");
    s.pump(proc.stderr as ReadableStream<Uint8Array>, "err");
    proc.exited.then(() => { s.kill(); });
    const ready = await s.until(() => s.out.includes(READY) || s.dead, 20_000);
    if (!ready || s.dead) { s.kill(); throw new Error("session did not start"); }
    s.out = s.out.slice(s.out.indexOf(READY) + READY.length).replace(/^\r?\n/, "");
    return s;
  }

  private async pump(stream: ReadableStream<Uint8Array>, which: "out" | "err") {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream) {
        this[which] += decoder.decode(chunk, { stream: true });
        this.wake();
      }
      this[which] += decoder.decode();
    } catch { /* process exit wakes the request below */ } finally {
      // The loop needs both streams; EOF on either means it cannot complete
      // another request even if a child keeps the ssh process alive.
      this.kill();
      this.wake();
    }
  }
  private wake() { for (const w of this.waiters.splice(0)) w(); }
  private until(done: () => boolean, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = ms > 0 ? setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== check);
        resolve(false);
      }, ms) : undefined;
      const check = () => {
        if (done()) { if (timer) clearTimeout(timer); resolve(true); }
        else this.waiters.push(check);
      };
      check();
    });
  }

  kill() {
    if (this.dead) return;
    this.dead = true;
    try { (this.proc.stdin as FileSink).end(); } catch {}
    this.wake();
  }

  async run(program: string, timeoutMs: number): Promise<SessionReply> {
    const end = `__FLEET_END_${crypto.randomUUID().replaceAll("-", "")}__`;
    // The remote loop snapshots private per-call output handles before markers;
    // detached children retain only their old files, never the next call's pipes.
    this.out = ""; this.err = "";
    const sink = this.proc.stdin as import("bun").FileSink;
    const b64 = Buffer.from(program, "utf8").toString("base64");
    sink.write(`${end}\n${(b64.match(/.{1,2000}/g) ?? []).join("\n")}\n\n`);
    sink.flush();
    const re = new RegExp(`${end}(-?\\d+)\\r?\\n`);
    const finished = await this.until(() => (re.test(this.out) && re.test(this.err)) || this.dead, timeoutMs);
    if (!finished) {
      const { out, err } = this;
      this.kill();
      return { stdout: out, stderr: err, code: 124, timedOut: true };
    }
    const mo = re.exec(this.out), me = re.exec(this.err);
    if (!mo || !me) {
      // The session died mid-program ([Environment]::Exit, a crash). A child it
      // started can hold the ssh channel open, so do not wait on it for long.
      const code = await Promise.race([this.proc.exited, Bun.sleep(2000).then(() => null)]);
      this.kill();
      return { stdout: this.out, stderr: this.err, code: typeof code === "number" ? code : 1, ended: true };
    }
    // Errors name the session's temp file; the caller only knows "its script".
    const stderr = this.err.slice(0, me.index).replace(/[A-Za-z]:\\[^\r\n:]*?fleet-session-\d+\.ps1/g, "script");
    const { stdout, probed } = takePipeProbe(this.out.slice(0, mo.index), end);
    if (!probed) {
      // Seen once on a long-lived session: every later call returned empty
      // stdout with exit 0. Fail this call and start a fresh session; the
      // program already ran, so it is never replayed.
      this.kill();
      return { stdout, code: Number(mo[1]) || 1,
        stderr: [stderr, "fleet: the Windows session lost this program's PowerShell output; "
          + "the session was restarted, so run the command again if you need its output"].filter(Boolean).join("\n") };
    }
    return { stdout, stderr, code: Number(mo[1]) };
  }
}

/** Separate transport lifetime from the broker. EOF on the broker's pipe is
 *  observable after SIGKILL, unlike a signal handler in the broker itself.
 *  The remote loop runs every program its stdin carries, so a host that
 *  refuses `exec` gets an error before ssh starts. `policyFile` is a test seam. */
export async function runWinSessionTransport(host: Host, policyFile?: string): Promise<number> {
  const refused = await sessionRefusal(host, activeConfig(), policyFile);
  if (refused) throw new Error(refused);
  const encoded = Buffer.from(sessionLoopScript(), "utf16le").toString("base64");
  const proc = Bun.spawn(["ssh", ...proxyOpts(host), ...hostKeyOpts(host), "-o", "ControlMaster=no", "-o", "ControlPath=none",
    "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30", host.ssh,
    "pwsh", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded],
    { stdin: "pipe", stdout: "inherit", stderr: "inherit", env: sshEnv() });
  const stop = () => { try { proc.kill("SIGKILL"); } catch {} };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const input = (async () => {
    try {
      for await (const chunk of Bun.stdin.stream()) {
        proc.stdin.write(chunk);
        await proc.stdin.flush();
      }
    } finally { stop(); }
  })();
  try {
    await Promise.race([input, proc.exited]);
    stop();
    return await proc.exited;
  } finally {
    stop();
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}
