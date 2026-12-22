// ── winhand daemon (Windows computer-use backend) ───────────────────────
// winhand (https://github.com/safzanpirani/winhand) is a Rust daemon that runs in the
// user's interactive session on a Windows host, started by a Scheduled Task.
// fleet never talks to it from the Mac: every call runs `winhand.exe call`
// on the host over the usual ssh channel, and `call` reaches the daemon on
// 127.0.0.1 with authenticated, sealed frames. The token never leaves the host.
//
// The task runs with highest privileges, so the exe it starts lives in an
// administrator-owned directory under ProgramData (Users may only read it), and
// an install verifies the bytes there, not in the user-writable upload spot.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { assertFeature, resolveHosts, type FleetConfig, type Host } from "./config.ts";
import { emitImage, takeInlineImages } from "./core.ts";
import { exec, psEsc, scp, type ExecResult } from "./ssh.ts";

/** Fixed locations on the host, so no command has to search for them. */
export const CU_DAEMON = {
  dir: "winhand",            // under %ProgramData%
  exe: "winhand.exe",
  token: "daemon.token",          // in the same directory
  port: 47936, // coexist with the old daemon during cutover
  task: "Winhand",
  protocol: 3,
} as const;

const STATUS_MARK = "__FLEET_CUD__";
const INSTALL_MARK = "__FLEET_CUD_INSTALL__";
/** How long a start waits for the first ping, measured on the host's clock. */
const START_BUDGET_MS = 10_000;

export type CuDaemonAction = "status" | "install" | "restart" | "remove";

/** A release exe on this machine and its expected SHA-256. */
export interface CuDaemonRelease { path: string; sha256: string; version: string }

/** What a host reports about its daemon, as the status script prints it.
 *  A part that is missing or unreadable is null, never an error. */
const CuDaemonStatusSchema = z.object({
  exe: z.boolean(),
  version: z.object({ version: z.string(), protocol_version: z.number() }).nullable().catch(null),
  task: z.string().nullable().catch(null),
  lastResult: z.number().nullable().catch(null),
  token: z.boolean(),
  ping: z.object({
    pid: z.number(), session_id: z.number(), worker_pid: z.number().nullable().catch(null),
    uptime_ms: z.number(), daemon_version: z.string().catch(""),
    integrity_level: z.string().nullable().catch(null).optional(),
  }).nullable().catch(null),
  pingError: z.string().nullable().catch(null),
  // Why the install directory or exe is not trusted (then nothing in it ran), or "".
  untrusted: z.string().catch(""),
});
export type CuDaemonStatus = z.infer<typeof CuDaemonStatusSchema>;

export interface CuDaemonResult { host: string; action: CuDaemonAction; result: ExecResult; status?: CuDaemonStatus }

/** Where release builds land: FLEET_WINHAND_DIST, else the repo's dist/. */
export function cuDaemonDistDir(): string {
  return process.env.FLEET_WINHAND_DIST || join(homedir(), "winhand", "dist");
}

function versionKey(v: string): number[] {
  return v.split(".").map((p) => Number.parseInt(p, 10) || 0);
}

/** The newest release exe's name and version in `dir`, unverified; undefined
 *  when there is none. */
function newestRelease(dir: string): { name: string; version: string } | undefined {
  if (!existsSync(dir)) return undefined;
  const pattern = /^winhand-(\d+(?:\.\d+)*)-x86_64-pc-windows-msvc\.exe$/;
  const found = readdirSync(dir)
    .map((name) => ({ name, m: pattern.exec(name) }))
    .filter((f): f is { name: string; m: RegExpExecArray } => !!f.m)
    .sort((a, b) => {
      const ka = versionKey(a.m[1]!), kb = versionKey(b.m[1]!);
      for (let i = 0; i < Math.max(ka.length, kb.length); i++) if ((ka[i] ?? 0) !== (kb[i] ?? 0)) return (kb[i] ?? 0) - (ka[i] ?? 0);
      return 0;
    });
  return found[0] && { name: found[0].name, version: found[0].m[1]! };
}

/** The newest `winhand-<version>-x86_64-pc-windows-msvc.exe` in `dir` whose
 *  bytes match its `.sha256` file. A mismatch is an error, never skipped. */
export function findCuDaemonRelease(dir = cuDaemonDistDir()): CuDaemonRelease {
  if (!existsSync(dir)) throw new Error(`no winhand release directory at ${dir}; build one with scripts/build-release.sh from https://github.com/safzanpirani/winhand and set FLEET_WINHAND_DIST, or pass --exe PATH`);
  const newest = newestRelease(dir);
  if (!newest) throw new Error(`no winhand release exe in ${dir}; build one with scripts/build-release.sh from https://github.com/safzanpirani/winhand and set FLEET_WINHAND_DIST`);
  const path = join(dir, newest.name);
  const sumFile = `${path}.sha256`;
  if (!existsSync(sumFile)) throw new Error(`${newest.name} has no .sha256 next to it; rebuild with scripts/build-release.sh`);
  const expected = readFileSync(sumFile, "utf8").trim().split(/\s+/)[0]!.toLowerCase();
  const sha256 = sha256File(path);
  if (sha256 !== expected) throw new Error(`${newest.name} does not match its .sha256 (file ${sha256.slice(0, 12)}, recorded ${expected.slice(0, 12)}); rebuild it`);
  return { path, sha256, version: newest.version };
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** A PowerShell expression for `text`: base64 of its UTF-8 bytes, decoded on
 *  the host. No quoting rule of PowerShell (smart quotes included) can reach it. */
function psText(text: string): string {
  return `(ConvertFrom-FleetB64 '${Buffer.from(text, "utf8").toString("base64")}')`;
}

/** PowerShell lines shared by every daemon script: paths, a ping helper, the
 *  status report printed as one marked JSON line, and stop/start. */
function prelude(): string {
  return [
    `$ErrorActionPreference = 'Continue'`,
    // Windows PowerShell 5.1 pipes strings to native programs as ASCII by default,
    // which turns non-ASCII text in a RequestOp into '?'. The client reads UTF-8.
    `$OutputEncoding = New-Object System.Text.UTF8Encoding($false)`,
    `try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}`,
    `$fcdDir = Join-Path $env:ProgramData '${psEsc(CU_DAEMON.dir)}'`,
    `$fcdExe = Join-Path $fcdDir '${psEsc(CU_DAEMON.exe)}'`,
    `$fcdTok = Join-Path $fcdDir '${psEsc(CU_DAEMON.token)}'`,
    `$fcdTask = '${psEsc(CU_DAEMON.task)}'`,
    `$fcdAdmins = 'S-1-5-32-544'`,
    `$fcdSystem = 'S-1-5-18'`,
    `$fcdWriteRights = [int][Security.AccessControl.FileSystemRights]'WriteData, AppendData, WriteExtendedAttributes, WriteAttributes, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'`,
    `function ConvertFrom-FleetB64([string]$s) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }`,
    `function Exit-FleetCu([string]$message, [int]$code = 1) { [Console]::Error.WriteLine('fleet: ' + $message); exit $code }`,
    `function Get-FleetCuTask {`,
    // An empty enumeration means absent. A failed query must stop maintenance.
    `  Get-ScheduledTask -TaskPath '\\' -ErrorAction Stop | Where-Object { $_.TaskPath -eq '\\' -and $_.TaskName -eq $fcdTask }`,
    `}`,
    // A path the elevated shell may execute from or write into: not a reparse
    // point, owned by Administrators or SYSTEM, writable by nobody else.
    // Returns why not, or ''. Read-only: it never changes the path.
    `function Get-FleetCuDistrust([string]$path) {`,
    `  try {`,
    `    $item = Get-Item -LiteralPath $path -Force -ErrorAction Stop`,
    `    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return "$path is a reparse point" }`,
    `    $acl = Get-Acl -LiteralPath $path -ErrorAction Stop`,
    `    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value`,
    `    if ($owner -ne $fcdAdmins -and $owner -ne $fcdSystem) { return "$path is owned by $owner, not Administrators or SYSTEM" }`,
    `    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {`,
    `      $sid = $rule.IdentityReference.Value`,
    `      if ($rule.AccessControlType -eq 'Allow' -and $sid -ne $fcdAdmins -and $sid -ne $fcdSystem -and ([int]$rule.FileSystemRights -band $fcdWriteRights)) { return "$path lets $sid change it" }`,
    `    }`,
    `    return ''`,
    `  } catch { return "cannot check $path ($($_.Exception.Message))" }`,
    `}`,
    `function Get-FleetCuInstallDistrust {`,
    `  if (-not (Test-Path -LiteralPath $fcdDir)) { return '' }`,
    `  $d = Get-FleetCuDistrust $fcdDir`,
    `  if (-not $d -and (Test-Path -LiteralPath $fcdExe)) { $d = Get-FleetCuDistrust $fcdExe }`,
    `  return $d`,
    `}`,
    `function Assert-FleetCuTrusted { $d = Get-FleetCuInstallDistrust; if ($d) { Exit-FleetCu "refusing the winhand install, nothing in it was run: $d; delete $fcdDir by hand and reinstall" } }`,
    // Only serve and worker processes: a concurrent `call` client runs the
    // same exe and must survive a restart.
    `function Get-FleetCuDaemonProcs {`,
    `  @(Get-CimInstance Win32_Process -Filter "Name='winhand.exe'" -ErrorAction Stop | Where-Object { $_.ExecutablePath -eq $fcdExe -and $_.CommandLine -match '\\s"?(serve|worker)"?(\\s|$)' })`,
    `}`,
    // JSON goes over stdin: Windows PowerShell 5.1 strips the quotes inside a
    // native-command argument, which would corrupt the RequestOp.
    `function Invoke-FleetCuDaemon([string]$op, [int]$deadlineMs, [string]$outBody, [string]$exe = $fcdExe) {`,
    `  $a = @('call', '--port', '${CU_DAEMON.port}', '--token-file', $fcdTok, '--deadline-ms', [string]$deadlineMs, '--op', '-')`,
    `  if ($outBody) { $a += @('--out-body', $outBody) }`,
    `  $lines = @($op | & $exe @a 2>&1)`,
    `  $out = @($lines | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }) -join [char]10`,
    `  $err = @($lines | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { $_.ToString() }) -join [char]10`,
    `  [pscustomobject]@{ code = $LASTEXITCODE; out = $out; err = $err }`,
    `}`,
    // An exe that answers `version --json` with protocol ${CU_DAEMON.protocol}, or why not.
    `function Get-FleetCuProtocolProblem([string]$exe) {`,
    `  $v = $null; try { $v = (& $exe version --json) | ConvertFrom-Json } catch {}`,
    `  if (-not $v) { return "$exe does not answer version --json" }`,
    `  if ([string]$v.protocol_version -ne '${CU_DAEMON.protocol}') { return "$exe speaks protocol $($v.protocol_version), fleet needs ${CU_DAEMON.protocol}" }`,
    `  return ''`,
    `}`,
    `function Get-FleetCuDaemonStatus {`,
    `  $s = [ordered]@{ exe = (Test-Path -LiteralPath $fcdExe); version = $null; task = $null; lastResult = $null; token = (Test-Path -LiteralPath $fcdTok); ping = $null; pingError = $null; untrusted = (Get-FleetCuInstallDistrust) }`,
    `  $t = Get-FleetCuTask`,
    `  if ($t) { $s.task = [string]$t.State; $i = $t | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue; if ($i) { $s.lastResult = [long]$i.LastTaskResult } }`,
    `  if ($s.untrusted) { return $s }`,
    `  if ($s.exe) { try { $s.version = (& $fcdExe version --json) | ConvertFrom-Json } catch { $s.version = $null } }`,
    `  if ($s.exe -and $s.token) {`,
    `    $r = Invoke-FleetCuDaemon '{"method":"ping"}' 3000 ''`,
    `    if ($r.code -eq 0) { try { $s.ping = ($r.out | ConvertFrom-Json).result } catch { $s.pingError = 'unreadable ping reply: ' + $r.out } }`,
    `    else { $s.pingError = ('exit ' + $r.code + ': ' + (($r.err, $r.out | Where-Object { $_ }) -join ' ')).Trim() }`,
    `  } elseif ($s.exe) { $s.pingError = 'no token file yet: the daemon has not started' }`,
    `  return $s`,
    `}`,
    `function Write-FleetCuDaemonStatus { Write-Output ('${STATUS_MARK}' + (Get-FleetCuDaemonStatus | ConvertTo-Json -Compress -Depth 6)) }`,
    // The daemon is asked to shut down over its authenticated channel, which
    // settles any owed clipboard restore first. The client must speak protocol
    // ${CU_DAEMON.protocol}, so an older daemon's ACK (no such guarantee) fails the
    // handshake instead of counting. Nothing is force-killed: a daemon that
    // refuses or outlives the drain fails the maintenance command.
    `function Stop-FleetCuDaemon([string]$client) {`,
    `  $null = Get-FleetCuVerifiedTask`,
    `  $procs = Get-FleetCuDaemonProcs`,
    `  if ($procs.Count -gt 0) {`,
    `    $pids = @($procs | ForEach-Object { $_.ProcessId }) -join ', '`,
    `    if (-not (Test-Path -LiteralPath $client)) { Exit-FleetCu "the daemon (pid $pids) is running but there is no client to drain it; nothing was stopped" }`,
    `    $problem = Get-FleetCuProtocolProblem $client`,
    `    if ($problem) { Exit-FleetCu "cannot drain the running daemon (pid $pids): $problem; nothing was stopped" }`,
    `    $r = Invoke-FleetCuDaemon '{"method":"shutdown"}' 15000 '' $client`,
    `    if ($r.code -ne 0) { Exit-FleetCu ("the running daemon (pid $pids) did not drain, so nothing was stopped: " + (($r.err, $r.out | Where-Object { $_ }) -join ' ')) }`,
    `  }`,
    // Only after the processes are gone does the task get stopped, so this never kills one.
    `  $sw = [Diagnostics.Stopwatch]::StartNew()`,
    `  while ($sw.ElapsedMilliseconds -lt 10000 -and (Get-FleetCuDaemonProcs).Count -gt 0) { Start-Sleep -Milliseconds 100 }`,
    `  $left = @(Get-FleetCuDaemonProcs | ForEach-Object { $_.ProcessId }) -join ', '`,
    `  if ($left) { Exit-FleetCu "the daemon's serve/worker process (pid $left) is still running 10 s after its shutdown" }`,
    `  $task = Get-FleetCuVerifiedTask`,
    `  if ($task) { Stop-ScheduledTask -InputObject $task -ErrorAction Stop }`,
    `}`,
    // The task runs elevated, so before it is started its definition must be
    // exactly what install-task registers: one exec action, the headless
    // console host running the ProgramData exe's serve, logged on as this
    // (interactive) user with highest privileges. Returns why not, or ''.
    `function Get-FleetCuTaskProblem($t) {`,
    `  if ($t.TaskPath -ne '\\' -or $t.TaskName -ne $fcdTask) { return 'unexpected task path or name' }`,
    `  $acts = @($t.Actions)`,
    `  if ($acts.Count -ne 1 -or $acts[0].CimClass.CimClassName -ne 'MSFT_TaskExecAction') { return "task $fcdTask does not have exactly one program action" }`,
    `  if ($acts[0].WorkingDirectory) { return "unexpected working directory on task $fcdTask" }`,
    `  $cmd = [string]$acts[0].Execute`,
    `  if ($cmd -ne '%SystemRoot%\\System32\\conhost.exe' -and $cmd -ne (Join-Path $env:SystemRoot 'System32\\conhost.exe')) { return "task $fcdTask runs $cmd, not the headless console host" }`,
    `  $want = '--headless "' + $fcdExe + '" serve --port ${CU_DAEMON.port} --token-file "' + $fcdTok + '"'`,
    `  if ([string]$acts[0].Arguments -ne $want) { return "task $fcdTask runs conhost $($acts[0].Arguments), not $want" }`,
    `  $p = $t.Principal`,
    `  if ([string]$p.LogonType -ne 'Interactive') { return "task $fcdTask logs on as $($p.LogonType), not with the interactive token" }`,
    `  if ([string]$p.RunLevel -ne 'Highest') { return "task $fcdTask runs at level $($p.RunLevel), not highest" }`,
    `  $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name`,
    `  $uid = [string]$p.UserId`,
    `  if (-not $uid -or ($uid -ne $me -and $uid -ne $me.Split('\\')[-1])) { return "task $fcdTask runs as '$uid', not $me" }`,
    `  return ''`,
    `}`,
    `function Get-FleetCuVerifiedTask {`,
    `  $task = Get-FleetCuTask`,
    `  if ($task) {`,
    `    $problem = Get-FleetCuTaskProblem $task`,
    `    if ($problem) { Exit-FleetCu "refusing to modify task: $problem" }`,
    `    return $task`,
    `  }`,
    `}`,
    // The budget is wall time on the host and includes each ping's own deadline.
    `function Start-FleetCuDaemon([int]$budgetMs) {`,
    `  $task = Get-FleetCuVerifiedTask`,
    `  if (-not $task) { Exit-FleetCu "scheduled task $fcdTask is missing" }`,
    `  $sw = [Diagnostics.Stopwatch]::StartNew()`,
    `  Start-ScheduledTask -InputObject $task -ErrorAction Stop`,
    `  while ($true) {`,
    `    $left = $budgetMs - $sw.ElapsedMilliseconds`,
    `    if ($left -le 0) { return $false }`,
    `    Start-Sleep -Milliseconds ([Math]::Min(200, $left))`,
    `    $left = $budgetMs - $sw.ElapsedMilliseconds`,
    `    if ($left -le 0) { return $false }`,
    `    if (Test-Path -LiteralPath $fcdTok) { $r = Invoke-FleetCuDaemon '{"method":"ping"}' ([Math]::Min(1500, $left)) ''; if ($r.code -eq 0 -and $sw.ElapsedMilliseconds -le $budgetMs) { return $true } }`,
    `  }`,
    `}`,
    // Created in one call with its final security descriptor: owner
    // Administrators; SYSTEM and Administrators full control, Users read and
    // execute; nothing inherited from ProgramData, where any user may create
    // files. CreateDirectory returns an existing directory untouched, so the
    // result is checked like any existing one.
    `function New-FleetCuDaemonDir {`,
    `  $sec = New-Object System.Security.AccessControl.DirectorySecurity`,
    `  $sec.SetOwner((New-Object System.Security.Principal.SecurityIdentifier($fcdAdmins)))`,
    `  $sec.SetAccessRuleProtection($true, $false)`,
    `  $rules = [ordered]@{ 'S-1-5-18' = 'FullControl'; 'S-1-5-32-544' = 'FullControl'; 'S-1-5-32-545' = 'ReadAndExecute' }`,
    `  foreach ($sid in $rules.Keys) {`,
    `    $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($sid)), $rules[$sid], 'ContainerInherit,ObjectInherit', 'None', 'Allow')))`,
    `  }`,
    // The DirectorySecurity overload is .NET Framework's (Windows PowerShell);
    // PowerShell 7 has it as FileSystemAclExtensions.CreateDirectory.
    `  try {`,
    `    if ($PSVersionTable.PSEdition -eq 'Core') { [void][IO.FileSystemAclExtensions]::CreateDirectory($sec, $fcdDir) }`,
    `    else { [void][IO.Directory]::CreateDirectory($fcdDir, $sec) }`,
    `  } catch { Exit-FleetCu "could not create $fcdDir ($($_.Exception.Message)); install needs an elevated session" }`,
    `  Assert-FleetCuTrusted`,
    `}`,
  ].join("\n");
}

// A global named mutex spans SSH sessions, all users and both routes to a PC.
// Keep it outside the installation directory, which remove deletes. A killed
// owner abandons the mutex; the next owner must validate all state again.
function maintenance(lines: string[]): string[] {
  return [
    `$fcdLock = [Threading.Mutex]::new($false, 'Global\\Fleet.Winhand.Maintenance')`,
    `$fcdHeld = $false`,
    `try {`,
    `  try { $fcdHeld = $fcdLock.WaitOne(5000) } catch [Threading.AbandonedMutexException] { $fcdHeld = $true }`,
    `  if (-not $fcdHeld) { Exit-FleetCu 'winhand maintenance is busy; nothing was sent' }`,
    ...lines,
    `} finally {`,
    `  if ($fcdHeld) { $fcdLock.ReleaseMutex() }`,
    `  if ($fcdLock) { $fcdLock.Dispose() }`,
    `}`,
  ];
}

// Only the running server can attest to the focus fix. A newer exe on disk
// does not prove an older daemon has stopped. Keep this check and send under
// the maintenance lock so a concurrent downgrade cannot split them.
function needsFocusGuard(op: { steps?: unknown; foreground_fallback?: boolean; kind?: { action?: string } }): boolean {
  const unsafeSet = (step: { foreground_fallback?: boolean; kind?: { action?: string } }) =>
    step?.foreground_fallback === true && step.kind?.action === "set_value";
  return unsafeSet(op) || (Array.isArray(op.steps) && op.steps.some(unsafeSet));
}

const checkFocusSupport = [
  `$fcdPing = Invoke-FleetCuDaemon '{"method":"ping"}' 3000 ''`,
  `$fcdRunning = $null`,
  `if ($fcdPing.code -eq 0) { $fcdRunning = ($fcdPing.out | ConvertFrom-Json -ErrorAction Stop).result.daemon_version }`,
  `if (-not $fcdRunning -or [version]$fcdRunning -lt [version]'0.3.4') { Exit-FleetCu 'foreground set requires a running winhand 0.3.4 or newer; nothing was sent' }`,
];

/** The remote script for one action. `upload` is the pushed exe's path relative
 *  to the ssh user's home, with its expected SHA-256 (install only). */
export function cuDaemonScript(action: CuDaemonAction, upload?: { name: string; sha256: string; autoVersion?: string }): string {
  const lines: string[] = [];
  const secs = START_BUDGET_MS / 1000;
  if (action === "install") {
    if (!upload) throw new Error("install needs an uploaded exe");
    if (upload.autoVersion && !/^[\d.]+$/.test(upload.autoVersion)) throw new Error("invalid winhand release version");
    lines.push(
      `$stage = $null`,
      `try {`,
      // An existing directory is checked, never repaired; a new one is born protected.
      `if (Test-Path -LiteralPath $fcdDir) { Assert-FleetCuTrusted } else { New-FleetCuDaemonDir }`,
      `$task = Get-FleetCuVerifiedTask`,
      // Recheck under the maintenance lock: another controller may have upgraded during
      // upload. A missing task needs registration, not a downgrade of the trusted exe.
      ...(upload.autoVersion ? [
        `$keep = $false`,
        `if (Test-Path -LiteralPath $fcdExe) {`,
        `  $installed = (& $fcdExe version --json) | ConvertFrom-Json -ErrorAction Stop`,
        `  $current = $installed.version -as [version]`,
        `  $keep = $current -ge [version]'${upload.autoVersion}' -and $installed.protocol_version -eq ${CU_DAEMON.protocol}`,
        `  if ($keep -and $task) { Write-FleetCuDaemonStatus; exit 0 }`,
        `  if (-not $keep -and $current -gt [version]'${upload.autoVersion}') { Exit-FleetCu 'newer winhand uses a different protocol; update fleet' }`,
        `}`,
        `if ($keep) { Stop-FleetCuDaemon $fcdExe } else {`,
      ] : []),
      // Verify the copy inside the protected directory: the upload spot is
      // user-writable, so a check there would not cover what the task runs.
      // Unique, and ending in .exe: PowerShell only runs a native program
      // (the protocol probe below) whose extension is in PATHEXT.
      `$stage = Join-Path $fcdDir ('winhand.' + [guid]::NewGuid().ToString('N') + '.exe')`,
      `Copy-Item -LiteralPath $src -Destination $stage -ErrorAction Stop`,
      `$got = (Get-FileHash -Algorithm SHA256 -LiteralPath $stage).Hash.ToLowerInvariant()`,
      `if ($got -ne '${upload.sha256}') { Exit-FleetCu "uploaded exe checksum $got does not match ${upload.sha256}; nothing was changed" 3 }`,
      `$problem = Get-FleetCuProtocolProblem $stage`,
      `if ($problem) { Exit-FleetCu "$problem; nothing was changed" }`,
      `Stop-FleetCuDaemon $stage`,
      // PowerShell turns $null into "" for a string argument; [NullString]::Value passes a real null (no backup file).
      `try { if (Test-Path -LiteralPath $fcdExe) { [IO.File]::Replace($stage, $fcdExe, [NullString]::Value) } else { [IO.File]::Move($stage, $fcdExe) } }`,
      `catch { Exit-FleetCu "publishing the new exe failed, so no task was registered or started: $($_.Exception.Message)" }`,
      ...(upload.autoVersion ? [`}`] : []),
      `& $fcdExe install-task --task-name $fcdTask --exe $fcdExe --port ${CU_DAEMON.port} --token-file $fcdTok`,
      `if ($LASTEXITCODE -ne 0) { Exit-FleetCu "registering the scheduled task failed (exit $LASTEXITCODE)" }`,
      `$up = Start-FleetCuDaemon ${START_BUDGET_MS}`,
      `if (-not $up) { Exit-FleetCu 'the daemon did not answer ping within ${secs} s after starting' }`,
      `Write-FleetCuDaemonStatus`,
      `} finally { if ($stage -and (Test-Path -LiteralPath $stage)) { Remove-Item -LiteralPath $stage -Force -ErrorAction Stop } }`,
    );
  } else if (action === "restart") {
    lines.push(
      `Assert-FleetCuTrusted`,
      `if (-not (Get-FleetCuVerifiedTask)) { Write-FleetCuDaemonStatus; Exit-FleetCu 'the daemon is not installed; run fleet cu <host> daemon install' }`,
      `Stop-FleetCuDaemon $fcdExe`,
      `$up = Start-FleetCuDaemon ${START_BUDGET_MS}`,
      `if (-not $up) { Exit-FleetCu 'the daemon did not answer ping within ${secs} s after restarting' }`,
      `Write-FleetCuDaemonStatus`,
    );
  } else if (action === "remove") {
    lines.push(
      `Assert-FleetCuTrusted`,
      `Stop-FleetCuDaemon $fcdExe`,
      `$task = Get-FleetCuVerifiedTask`,
      `if ($task) { Unregister-ScheduledTask -InputObject $task -Confirm:$false -ErrorAction Stop }`,
      `if (Test-Path -LiteralPath $fcdDir) { Remove-Item -LiteralPath $fcdDir -Recurse -Force -ErrorAction Stop }`,
      `Write-FleetCuDaemonStatus`,
    );
  } else {
    lines.push(`Write-FleetCuDaemonStatus`);
  }
  if (action === "status") return [prelude(), ...lines].join("\n");
  const locked = maintenance(lines);
  if (action !== "install") return [prelude(), ...locked].join("\n");
  return [prelude(), `$src = Join-Path $HOME '${psEsc(upload!.name)}'`, `try {`, ...locked,
    `} finally { if (Test-Path -LiteralPath $src) { Remove-Item -LiteralPath $src -Force -ErrorAction Stop } }`].join("\n");
}

/** The status line a daemon script printed, or undefined when there is none. */
export function parseCuDaemonStatus(stdout: string): CuDaemonStatus | undefined {
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith(STATUS_MARK));
  if (!line) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(line.slice(STATUS_MARK.length)); } catch { return undefined; }
  const parsed = CuDaemonStatusSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** One line a person reads: is it installed, running, and answering. */
export function describeCuDaemonStatus(s: CuDaemonStatus): string {
  const warnings = [s.untrusted && `untrusted install, not run: ${s.untrusted}`].filter(Boolean);
  if (!s.exe) return ["not installed", ...warnings].join(", ");
  const parts = [`v${s.version?.version ?? "?"}`, `task ${s.task ?? "missing"}`];
  if (s.ping) parts.push(`answering (pid ${s.ping.pid}, session ${s.ping.session_id}, worker ${s.ping.worker_pid ?? "-"}, up ${Math.round(s.ping.uptime_ms / 1000)}s`
    + (s.ping.integrity_level ? `, integrity ${s.ping.integrity_level}` : "") + ")");
  else if (!s.untrusted) parts.push(`not answering${s.pingError ? `: ${s.pingError}` : ""}`);
  if (s.lastResult !== null && s.lastResult !== 0 && s.lastResult !== 267009) parts.push(`last task result 0x${(s.lastResult >>> 0).toString(16)}`);
  return [...parts, ...warnings].join(", ");
}

function windowsHosts(cfg: FleetConfig, sel: string): Host[] {
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "cu", cfg);
  const other = hosts.filter((h) => h.os !== "windows" || h.android);
  if (other.length) throw new Error(`winhand runs on Windows hosts; ${other.map((h) => h.name).join(", ")} ${other.length === 1 ? "is" : "are"} not`);
  return hosts;
}

function oneWindowsHost(cfg: FleetConfig, sel: string): Host {
  const hosts = windowsHosts(cfg, sel);
  if (hosts.length !== 1) throw new Error(`winhand calls need exactly one host (got ${hosts.length} from '${sel}')`);
  return hosts[0]!;
}

type DaemonDeps = { exec?: typeof exec; scp?: typeof scp };

/** Copy `release` to `h` under a name no concurrent install shares, then run
 *  the install script, which checks the checksum before it touches anything. */
async function installOn(h: Host, release: CuDaemonRelease, deps: DaemonDeps, auto = false): Promise<CuDaemonResult> {
  const upload = { name: `winhand-upload-${release.sha256.slice(0, 12)}-${randomBytes(4).toString("hex")}.exe`,
    sha256: release.sha256, autoVersion: auto ? release.version : undefined };
  const pushed = await (deps.scp ?? scp)(h, release.path, upload.name);
  if (!pushed.ok) return { host: h.name, action: "install", result: { ...pushed, stderr: `copying ${release.path} failed: ${pushed.stderr.trim()}` } };
  const result = await (deps.exec ?? exec)(h, cuDaemonScript("install", upload), "powershell", { timeoutMs: 60_000 });
  return { host: h.name, action: "install", result, status: parseCuDaemonStatus(result.stdout) };
}

/** Run one daemon action on every Windows host a selector resolves to. Install
 *  copies the exe to the host first and refuses a checksum mismatch there. */
export async function cuDaemon(
  cfg: FleetConfig, sel: string, action: CuDaemonAction, opts: { exe?: string } = {}, deps: DaemonDeps = {},
): Promise<CuDaemonResult[]> {
  const hosts = windowsHosts(cfg, sel);
  if (opts.exe && action !== "install") throw new Error("--exe applies only to daemon install");
  if (action === "install") {
    const release = opts.exe ? { path: opts.exe, sha256: sha256File(opts.exe), version: "local" } : findCuDaemonRelease();
    return Promise.all(hosts.map((h) => installOn(h, release, deps)));
  }
  return Promise.all(hosts.map(async (h): Promise<CuDaemonResult> => {
    const result = await (deps.exec ?? exec)(h, cuDaemonScript(action), "powershell", { timeoutMs: 60_000 });
    return { host: h.name, action, result, status: parseCuDaemonStatus(result.stdout) };
  }));
}

/** Lines that send `$fcdOp` and print the reply, the body inline when asked. */
function callLines(deadlineMs: number, wantBody: boolean): string[] {
  return [
    wantBody ? `$fcdBody = Join-Path $env:TEMP ('winhand-body-' + [guid]::NewGuid().ToString('N'))` : `$fcdBody = ''`,
    `$r = Invoke-FleetCuDaemon $fcdOp ${deadlineMs} $fcdBody`,
    `if ($r.out) { Write-Output $r.out }`,
    `if ($r.err) { [Console]::Error.WriteLine($r.err) }`,
    ...(wantBody ? [emitImage("windows", "fcdBody", "body")] : []),
    `exit $r.code`,
  ];
}

/** The remote script for one raw `call`. A capture body comes back inline. */
export function cuDaemonCallScript(opJson: string, deadlineMs: number, wantBody: boolean): string {
  const op = JSON.parse(opJson);
  const guard = needsFocusGuard(op);
  const lines = [
    `if (-not (Test-Path -LiteralPath $fcdExe)) { [Console]::Error.WriteLine('fleet: winhand is not installed; run fleet cu <host> daemon install'); exit 1 }`,
    `Assert-FleetCuTrusted`,
    ...(guard ? checkFocusSupport : []),
    `$fcdOp = ${psText(opJson)}`,
    ...callLines(deadlineMs, wantBody),
  ];
  return [prelude(), ...(guard || op.method === "shutdown" ? maintenance(lines) : lines)].join("\n");
}

export interface CuDaemonCallResult { host: string; result: ExecResult; reply?: unknown; body?: Uint8Array }

/** Send one RequestOp JSON to the daemon on a Windows host, byte for byte as
 *  given (a re-serialised copy would round a 64-bit hwnd). The exit code is
 *  the daemon client's: 0 ok, 1 failure, 2 usage, 3 auth, 4 timeout. */
export async function cuDaemonCall(
  cfg: FleetConfig, sel: string, opJson: string, opts: { deadlineMs?: number; wantBody?: boolean } = {},
  deps: { exec?: typeof exec } = {},
): Promise<CuDaemonCallResult> {
  const h = oneWindowsHost(cfg, sel);
  let op: unknown;
  try { op = JSON.parse(opJson); } catch (e) { throw new Error(`daemon call needs a JSON RequestOp: ${(e as Error).message}`, { cause: e }); }
  if (!op || typeof op !== "object" || Array.isArray(op) || typeof (op as { method?: unknown }).method !== "string")
    throw new Error(`daemon call needs a JSON object with a "method", e.g. {"method":"ping"}`);
  const deadlineMs = opts.deadlineMs ?? 10_000;
  const run = deps.exec ?? exec;
  const result = await run(h, cuDaemonCallScript(opJson, deadlineMs, !!opts.wantBody), "powershell",
    { timeoutMs: deadlineMs + 20_000 });
  const { images, rest } = takeInlineImages(result.stdout);
  const line = rest.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith("{"));
  let reply: unknown;
  if (line) { try { reply = parseJsonExact(line); } catch { reply = undefined; } }
  return { host: h.name, result: { ...result, stdout: rest }, reply, body: images.get("body") };
}

// ── verb routing (host setting cuBackend: "winhand") ────────────────────

// Bun has JSON.rawJSON (ES2025); the TypeScript lib this repo targets predates it.
declare global {
  interface JSON { rawJSON(text: string): { readonly rawJSON: string } }
}

/** JSON.parse that keeps integers beyond 2^53 exact: they stay as raw JSON
 *  (`JSON.rawJSON`), so a re-serialised reply or batch step keeps every digit.
 *  Read them with `numText`. */
export function parseJsonExact(text: string): unknown {
  return JSON.parse(text, (_k, v: unknown, ctx?: { source?: string }) =>
    typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v) && ctx?.source ? JSON.rawJSON(ctx.source) : v);
}

/** The digits of a number from `parseJsonExact`. */
export function numText(v: unknown): string {
  return v !== null && typeof v === "object" && "rawJSON" in v ? String(v.rawJSON) : String(v);
}

/** A TARGET as the daemon addresses a window. */
export type CuWinTarget = { hwnd: string } | { window: { title: string } | { process: string } };

/** TARGET → window selector: a number is an hwnd, `*.exe` a process, anything
 *  else a title substring. */
export function cuWinTarget(q: string): CuWinTarget {
  const t = q.trim();
  if (!t) throw new Error("a TARGET needs a window title, process name (*.exe), or hwnd");
  if (/^\d+$/.test(t)) return { hwnd: t };
  if (/\.exe$/i.test(t)) return { window: { process: t } };
  return { window: { title: t } };
}

/** One RequestOp as JSON; an hwnd keeps all its digits. */
export function cuWinOp(method: string, target: CuWinTarget | undefined, fields: Record<string, unknown> = {}): string {
  const sel = !target ? {} : "hwnd" in target ? { hwnd: JSON.rawJSON(target.hwnd) } : target;
  return JSON.stringify({ method, ...sel, ...fields });
}

/** --element/--label/--role → an ElementTarget. Window-level keyboard input
 *  names no target at all (the daemon's default is the focused element). */
export function cuWinElementTarget(e: { element?: string; label?: string; role?: string }): Record<string, unknown> {
  if (e.element !== undefined) {
    if (e.label !== undefined || e.role !== undefined) throw new Error("address the control by --element or by --label/--role, not both");
    return { by: "token", token: e.element };
  }
  if (e.label === undefined && e.role === undefined) throw new Error("a control needs --label, --role, or --element");
  return { by: "locator", ...(e.role !== undefined ? { role: e.role } : {}), ...(e.label !== undefined ? { name: e.label } : {}) };
}

const BATCH_STEPS = ["act", "observe", "find", "wait", "focus_window", "launch"];

/** A batch op from daemon steps JSON, passed through as written: every step
 *  must name its `"step"`; the TARGET, when given, is the default window. */
export function cuWinBatchOp(source: string, target: CuWinTarget | undefined): string {
  let steps: unknown;
  try { steps = parseJsonExact(source); } catch (e) { throw new Error(`batch needs a JSON array of daemon steps: ${(e as Error).message}`, { cause: e }); }
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 64) throw new Error("batch on winhand takes a JSON array of 1 to 64 daemon steps");
  steps.forEach((s, i) => {
    const step = s && typeof s === "object" && !Array.isArray(s) && "step" in s ? s.step : undefined;
    if (typeof step !== "string" || !BATCH_STEPS.includes(step))
      throw new Error(`batch step ${i + 1} needs "step": one of ${BATCH_STEPS.join(", ")} (winhand takes daemon steps, not Cua tool steps)`);
  });
  return cuWinOp("batch", target, { steps });
}

/** Pin a title or process before a second request, even when input changes the title. */
export async function resolveWinWindow(cfg: FleetConfig, host: string, target: CuWinTarget) {
  const r = await cuWinCall(cfg, host, cuWinOp("windows", undefined, { include_minimized: true }));
  if (!r.result.ok || !r.reply?.ok) throw new Error(r.reply?.error?.message || r.result.stderr || "could not list windows");
  const matches = arr(r.reply.result?.windows).filter(w => {
    if ("hwnd" in target) return numText(w.hwnd) === target.hwnd;
    const q = target.window;
    return "title" in q ? str(w.title).toLowerCase().includes(q.title.toLowerCase())
      : str(w.process_name).toLowerCase() === q.process.toLowerCase();
  });
  const win = matches.find(w => w.is_foreground) ?? matches[0];
  if (!win) throw new Error("No matching window. List windows and use its numeric hwnd.");
  return { hwnd: numText(win.hwnd), frame: win.visible_rect };
}

export async function cuWinScrollOp(cfg: FleetConfig, host: string, win: CuWinTarget, direction: string, amount: number,
  element?: Record<string, unknown>, by = "line") {
  if (!["left", "right", "up", "down"].includes(direction) || !Number.isInteger(amount) || amount < 1 || amount > 50)
    throw new Error("scroll needs up, down, left or right and an amount from 1 to 50");
  if (by === "page") {
    if (element || !["up", "down"].includes(direction)) throw new Error("page scrolling sends PageUp or PageDown to the focused control");
    const kind = { action: "hotkey", keys: [direction === "up" ? "pageup" : "pagedown"] };
    return cuWinOp("batch", win, { steps: Array.from({ length: amount }, () => ({ step: "act", kind })) });
  }
  if (by !== "line") throw new Error("--by must be line or page");
  if (!element) {
    const selected = await resolveWinWindow(cfg, host, win);
    const frame = FrameSchema.parse(selected.frame);
    win = { hwnd: selected.hwnd };
    element = { by: "point", x: Math.floor(frame.width / 2), y: Math.floor(frame.height / 2), expect_frame: frame };
  }
  const delta_x = direction === "left" ? -amount : direction === "right" ? amount : 0;
  const delta_y = direction === "down" ? -amount : direction === "up" ? amount : 0;
  return cuWinOp("act", win, { target: element, kind: { action: "scroll", delta_x, delta_y } });
}

export function cuWinFailed(r: CuWinReply): boolean {
  const result = r.reply?.result;
  return !r.result.ok || !r.reply?.ok || (result?.kind === "wait_change" && !result.satisfied)
    || (result?.kind === "batch" && result.failed_step != null);
}

/** Verbs winhand cannot do, refused before anything runs. */
export const CU_WIN_REFUSED = ["regions", "task", "record", "menu", "drag", "perception", "install", "apps", "tools", "describe",
  "verify", "right-click", "double-click"];

export function cuWinRefusal(what: string): string {
  return `${what} is not supported on winhand; use cuBackend cua`;
}

/** The routed call's script. Before anything in the install directory runs it
 *  checks that directory and exe are trusted; before any op goes out it checks
 *  the exe speaks protocol 3 (and is at least the local release, when built here);
 *  otherwise it asks for an install by a marker and sends nothing. The op is
 *  resent once only when the client proves it never wrote it (exit 5): then
 *  the task is started first. After a write without a reply the client says
 *  "outcome unknown" and nothing is resent. */
export function cuWinCallScript(opJson: string, opts: { deadlineMs: number; wantBody: boolean; need?: string }): string {
  if (opts.need !== undefined && !/^[\d.]+$/.test(opts.need)) throw new Error(`bad release version '${opts.need}'`);
  const install = (reason: string) => `{ Write-Output ('${INSTALL_MARK}' + ${reason}); exit 0 }`;
  const send = `$r = Invoke-FleetCuDaemon $fcdOp ${opts.deadlineMs} $fcdBody`;
  const guard = needsFocusGuard(JSON.parse(opJson));
  // Only a newer local release replaces the host's: other controllers can hold older builds.
  const versionCheck = [
    `if (-not (Test-Path -LiteralPath $fcdExe)) ${install(`'winhand is not installed'`)}`,
    `Assert-FleetCuTrusted`,
    `$fcdVer = $null; try { $fcdVer = (& $fcdExe version --json) | ConvertFrom-Json } catch {}`,
    `if (-not $fcdVer -or [string]$fcdVer.protocol_version -ne '${CU_DAEMON.protocol}') ${install(`'the host exe speaks protocol ' + $fcdVer.protocol_version + ', fleet needs ${CU_DAEMON.protocol}'`)}`,
    ...(opts.need ? [`if (($fcdVer.version -as [version]) -lt [version]'${opts.need}') ${install(`'the host has ' + $fcdVer.version + ', the local release is ${opts.need}'`)}`] : []),
  ];
  const recover = [
    `if (-not (Get-FleetCuVerifiedTask)) ${install("'scheduled task is missing'")}`,
    `$ping = Invoke-FleetCuDaemon '{"method":"ping"}' 1500 ''`,
    `if ($ping.code -ne 0 -and -not (Start-FleetCuDaemon ${START_BUDGET_MS})) { Exit-FleetCu 'winhand did not answer ping after starting; nothing was sent' 5 }`,
  ];
  const request = [
    ...versionCheck,
    `$fcdOp = ${psText(opJson)}`,
    opts.wantBody ? `$fcdBody = Join-Path $env:TEMP ('winhand-body-' + [guid]::NewGuid().ToString('N'))` : `$fcdBody = ''`,
    ...(guard ? [
      ...recover, ...checkFocusSupport, send,
    ] : [
      send,
      `if ($r.code -eq 5) {`,
      ...maintenance([...versionCheck, ...recover]),
      `  ${send}`,
      `}`,
    ]),
    `if ($r.out) { Write-Output $r.out }`,
    `if ($r.err) { [Console]::Error.WriteLine($r.err) }`,
    ...(opts.wantBody ? [emitImage("windows", "fcdBody", "body")] : []),
    `exit $r.code`,
  ];
  return [prelude(), ...(guard ? maintenance(request) : request)].join("\n");
}

export interface CuWinError { code: string; message: string; hint?: string; candidates?: string[]; retryable?: boolean }
export interface CuWinEnvelope { id?: unknown; ok: boolean; elapsed_ms?: number; result?: Record<string, unknown>; error?: CuWinError }

export interface CuWinReply {
  host: string;
  result: ExecResult;
  /** The daemon's reply line as printed, for --json. */
  raw?: string;
  reply?: CuWinEnvelope;
  body?: Uint8Array;
  /** Set when this call installed the daemon first. */
  installed?: { version: string; reason: string };
}

/** One routed call: send; install (once) when the host says it must, then resend. */
export async function cuWinCall(
  cfg: FleetConfig, sel: string, opJson: string, opts: { deadlineMs?: number; wantBody?: boolean } = {},
  deps: DaemonDeps & { release?: () => CuDaemonRelease; need?: () => string | undefined } = {},
): Promise<CuWinReply> {
  const h = oneWindowsHost(cfg, sel);
  const deadlineMs = opts.deadlineMs ?? 10_000;
  const need = deps.need ? deps.need() : newestRelease(cuDaemonDistDir())?.version;
  const script = cuWinCallScript(opJson, { deadlineMs, wantBody: !!opts.wantBody, need });
  const run = () => (deps.exec ?? exec)(h, script, "powershell", { timeoutMs: 2 * deadlineMs + START_BUDGET_MS + 20_000 });
  const installReason = (r: ExecResult) => r.stdout.split(/\r?\n/).find((l) => l.startsWith(INSTALL_MARK))?.slice(INSTALL_MARK.length).trim();
  let result = await run();
  let installed: CuWinReply["installed"];
  const reason = installReason(result);
  if (result.ok && reason !== undefined) {
    let release: CuDaemonRelease;
    try { release = (deps.release ?? findCuDaemonRelease)(); }
    catch (e) { throw new Error(`winhand on ${h.name}: ${reason}, and there is no release to install: ${(e as Error).message}`, { cause: e }); }
    const inst = await installOn(h, release, deps, true);
    if (!inst.result.ok) throw new Error(`winhand on ${h.name}: ${reason}; installing ${release.version} failed: ${inst.result.stderr.trim() || `exit ${inst.result.code}`}`);
    if (!inst.status?.version || inst.status.version.version === release.version) installed = { version: release.version, reason };
    result = await run();
    const again = installReason(result);
    if (again !== undefined) throw new Error(`winhand on ${h.name}: installed ${release.version}, but the host still reports: ${again}`);
  }
  const { images, rest } = takeInlineImages(result.stdout);
  const raw = rest.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith("{"));
  let reply: CuWinEnvelope | undefined;
  if (raw) { try { reply = parseJsonExact(raw) as CuWinEnvelope; } catch { reply = undefined; } }
  return { host: h.name, result: { ...result, stdout: rest }, raw, reply, body: images.get("body"), installed };
}

// ── shot geometry for pixel clicks ───────────────────────────────────────────
// `click <hwnd> X Y` addresses pixels of the last shot-window image of that
// window. The click carries the frame that image was taken from
// (`expect_frame`), and the daemon refuses it (`stale_capture`) when the window
// has moved or resized since.

const FrameSchema = z.object({ x: z.number().int(), y: z.number().int(), width: z.number().int().positive(), height: z.number().int().positive() });
export type CuWinFrame = z.infer<typeof FrameSchema>;
const ShotStoreSchema = z.record(z.string(), z.object({ frame: FrameSchema, savedAt: z.number() }));
const SHOTS_KEPT = 200;

export function cuWinShotFile(): string {
  return process.env.FLEET_WINHAND_SHOTS || join(homedir(), ".cache", "fleet", "cu-win-shots.json");
}

function readShots(file: string): z.infer<typeof ShotStoreSchema> {
  try { return ShotStoreSchema.parse(JSON.parse(readFileSync(file, "utf8"))); } catch { return {}; }
}

/** A capture reply's frame (`physical_rect`), or undefined when it has none. */
export function cuWinCaptureFrame(result: Record<string, unknown> | undefined): CuWinFrame | undefined {
  const parsed = FrameSchema.safeParse(result?.physical_rect);
  return parsed.success ? parsed.data : undefined;
}

/** Remember the frame of the image just taken of `hwnd` on `host`. */
export function saveCuWinShot(host: string, hwnd: string, frame: CuWinFrame, file = cuWinShotFile(), now = Date.now()): void {
  const shots = readShots(file);
  shots[`${host}:${hwnd}`] = { frame, savedAt: now };
  const kept = Object.fromEntries(Object.entries(shots).toSorted(([, a], [, b]) => b.savedAt - a.savedAt).slice(0, SHOTS_KEPT));
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

/** The frame of the last image taken of `hwnd` on `host`, if any. */
export function loadCuWinShot(host: string, hwnd: string, file = cuWinShotFile()): CuWinFrame | undefined {
  return readShots(file)[`${host}:${hwnd}`]?.frame;
}

// ── human output ─────────────────────────────────────────────────────────────

export interface CuWinPaint { ok(s: string): string; bad(s: string): string; warn(s: string): string; dim(s: string): string }
const PLAIN: CuWinPaint = { ok: (s) => s, bad: (s) => s, warn: (s) => s, dim: (s) => s };

export interface CuWinLines { out: string[]; err: string[] }

function errorLines(e: CuWinError, p: CuWinPaint, prefix: string): string[] {
  const lines = [p.bad(`${prefix}✗ ${e.code}: ${e.message}`)];
  if (e.hint) lines.push(p.warn(`${prefix}▲ ${e.hint}`));
  if (e.candidates?.length) lines.push(p.dim(`${prefix}  candidates: ${e.candidates.map((c) => JSON.stringify(c)).join(", ")}`));
  return lines;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v : []);

function resultLines(r: Record<string, unknown>, summary: string, p: CuWinPaint, ms: string): CuWinLines {
  const out: string[] = [];
  const err: string[] = [];
  // A selector that matched several windows names the others, so the agent can re-aim.
  const others = arr(r.other_matches).map((w) => `${numText(w.hwnd)} ${JSON.stringify(str(w.title))}`);
  switch (r.kind) {
    case "observe":
      out.push(p.dim(`${JSON.stringify(str(r.title))} · hwnd ${numText(r.hwnd)} · ${numText(r.total_nodes)} node(s)${r.truncated ? " · truncated" : ""}${ms}`));
      out.push(str(r.compact_text).replace(/\n$/, "") || "no matching element; without a filter observe lists them all");
      break;
    case "find": {
      const matches = arr(r.matches);
      out.push(p.dim(`${matches.length} match(es) · hwnd ${numText(r.hwnd)}${ms}`));
      for (const m of matches) out.push(`  ${str(m.role) || "?"} ${JSON.stringify(str(m.name))}`
        + (str(m.value) ? p.dim(` = ${JSON.stringify(str(m.value).slice(0, 60))}`) : "")
        + (str(m.toggle_state) ? p.dim(` [${str(m.toggle_state)}]`) : "") + (m.enabled === false ? p.warn(" disabled") : ""));
      break;
    }
    case "act":
      out.push(`${p.ok("●")} ${summary}${p.dim(` · ${str(r.tier_used) || "?"}${r.refound ? " (refound)" : ""}${str(r.detail) ? ` · ${str(r.detail)}` : ""}${ms}`)}`);
      break;
    case "wait_change": {
      const line = `${str(r.wake_reason)}${r.events_seen !== undefined ? ` · ${numText(r.events_seen)} event(s)` : ""}${ms}`;
      out.push(r.satisfied ? `${p.ok("● satisfied")} ${p.dim(line)}` : `${p.bad("✗ not satisfied")} ${p.dim(line)}`);
      break;
    }
    case "batch": {
      const steps = arr(r.steps);
      out.push(`${steps.some((s) => !s.ok) ? p.bad("✗") : p.ok("●")} ${summary} · ${numText(r.completed ?? 0)}/${numText(r.total ?? steps.length)} step(s)${p.dim(ms)}`);
      for (const s of steps) {
        const res = s.result && typeof s.result === "object" ? s.result as Record<string, unknown> : undefined;
        const kind = str(s.kind) || "act";
        const sub = res ? resultLines(res, kind, PLAIN, "").out : [];
        const where = res && res.kind !== "observe" && res.kind !== "find" && res.hwnd !== undefined
          ? ` · hwnd ${numText(res.hwnd)}${res.title !== undefined ? ` ${JSON.stringify(str(res.title))}` : ""}` : "";
        const detail = res?.kind === "launch" && res.hwnd === undefined ? ` · ${sub[0]}`
          : res?.kind === "launch" && res.new_window === false ? " · not verified as the one started"
          : res?.kind === "act" || res?.kind === "wait_change" ? ` · ${sub.shift()!.replace(/^(● |✗ )/, "")}` : "";
        out.push(`  ${Number(s.index) + 1}. ${kind}: ${s.ok ? "ok" : "failed"}${detail}${where}`);
        if (res?.kind === "observe" || res?.kind === "find") for (const l of sub) out.push(l.split("\n").map((x) => `     ${x}`).join("\n"));
        if (s.error && typeof s.error === "object") err.push(...errorLines(s.error as CuWinError, p, "     "));
      }
      break;
    }
    case "windows": {
      const ws = arr(r.windows);
      for (const w of ws) {
        const rect = w.rect && typeof w.rect === "object" ? w.rect as Record<string, unknown> : undefined;
        out.push(`${p.dim(numText(w.hwnd).padStart(9))} ${p.dim(numText(w.pid).padStart(7))}  ${str(w.process_name).padEnd(24)} ${str(w.title) || p.dim("(untitled)")}`
          + p.dim(`${rect ? `  ${numText(rect.width)}x${numText(rect.height)}@${numText(rect.x)},${numText(rect.y)}` : ""}`
            + `${w.is_foreground ? " foreground" : ""}${w.is_minimized ? " min" : ""}${w.is_hung ? " hung" : ""}`));
      }
      out.push(p.dim(`${ws.length} top-level window(s)`));
      break;
    }
    case "launch":
      out.push(r.hwnd === undefined ? "started; no new window seen"
        : `${str(r.process_name)} ${JSON.stringify(str(r.title))} · hwnd ${numText(r.hwnd)}${r.new_window ? "" : " (not verified as the one started)"}`);
      break;
    default: out.push(JSON.stringify(r));
  }
  if (others.length) err.push(p.warn(`▲ the selector also matched: ${others.join(", ")}`));
  return { out, err };
}

/** Human lines for a reply: compact_text for observe, one line per act, hint
 *  and candidates on errors. */
export function formatCuWinReply(env: CuWinEnvelope, summary: string, paint: CuWinPaint = PLAIN): CuWinLines {
  if (!env.ok) {
    const e = env.error ?? { code: "failed", message: "the daemon reported a failure without an error" };
    return { out: [], err: [paint.bad(`✗ ${summary}`), ...errorLines(e, paint, "  ")] };
  }
  return resultLines(env.result ?? {}, summary, paint, env.elapsed_ms !== undefined ? ` · ${env.elapsed_ms} ms` : "");
}
