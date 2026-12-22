/**
 * jobs — detached background jobs that outlive the SSH session.
 *
 * The controller stays STATELESS (just like the rest of fleet): the only state
 * lives ON the remote host, under a per-host spool dir, and every `jobs` command
 * is a thin read/write over the existing quoting-proof `exec` primitive.
 *
 *   spool layout:  <home>/.fleet/jobs/<id>/
 *     cmd      — the command, verbatim (base64-decoded on the way in)
 *     cwd      — resolved working directory
 *     started  — epoch seconds at launch
 *     umask    — original POSIX workload mask; spool files stay private
 *     pid      — pid of the detached session/process leader
 *     out      — combined stdout+stderr
 *     exit     — exit code (written only on completion → its presence = "done")
 *     run      — the generated runner script (cd → run → record exit)
 *
 * Linux launches via `setsid`; macOS uses `nohup` because `setsid` is not a
 * system utility there. Windows jobs need an *interactive* token so they can see
 * the GPU/OpenCL (session-0 non-interactive tasks cannot). We get one by
 * registering a Scheduled Task with an Interactive logon principal, starting it
 * on demand, then unregistering the definition once the runner records its pid.
 * Requires a user to be logged on at the console.
 */
import { assertFeature, resolveHosts } from "./config.ts";
import type { FleetConfig, Host } from "./config.ts";
import { buildArgvCommand, exec, execStream, bashEsc, psEsc, psHiddenTaskAction } from "./ssh.ts";
import type { ExecResult, Shell } from "./ssh.ts";
import { execParallelism } from "./settings.ts";
import { mapPool } from "./tools.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const shellFor = (h: Host): Shell => (h.os === "windows" ? "powershell" : "bash");

/** Job ids are time-sortable + collision-resistant, and intentionally limited to
 *  [a-z0-9-] so they're safe to interpolate into remote paths without quoting. */
const ID_RE = /^[a-z0-9-]+$/;
export function newId(label?: string): string {
  const rand = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  if (!label) return rand;
  // sanitise the label to the id charset so it stays path/quote-safe, then prefix
  const slug = label.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return slug ? `${slug}-${rand}` : rand;
}
function assertId(id: string): void {
  if (!ID_RE.test(id)) throw new Error(`bad job id: ${id}`);
}
/** Clamp a caller-supplied line count to a sane positive integer before it is
 *  interpolated into a remote command (`tail -n NaN` must never happen). */
function lineCount(n: number, fallback = 40): number {
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

// A pid is not proof of ownership: operating systems reuse them. Every
// destructive or "running" check also verifies that the process command line
// names this exact job's generated runner.
const UNIX_EXIT_FNS = `
read_exit() {
  local value
  value="$(cat "$1/exit" 2>/dev/null)" || return 1
  [[ "$value" =~ ^-?[0-9]+$ ]] || return 1
  printf '%s\\n' "$value"
}
publish_exit() {
  local destination="$1" code="$2" pending
  pending="$(mktemp "$destination/.exit.XXXXXX")" || return 1
  if printf '%s\\n' "$code" > "$pending" && mv -f -- "$pending" "$destination/exit"; then return 0; fi
  rm -f -- "$pending"
  return 1
}
`;

const UNIX_OWNED_FN = UNIX_EXIT_FNS + `
is_owned() {
  owned_pid="$1"
  owned_runner="$2"
  owned_id="$(basename "$(dirname "$owned_runner")")"
  [ -n "$owned_pid" ] || return 1
  if [ "$(uname -s)" = "Darwin" ]; then
    ps -p "$owned_pid" -o command= 2>/dev/null | grep -F -- "$owned_runner" >/dev/null
  else
    { [ -r "/proc/$owned_pid/cmdline" ] &&
      tr '\\0' '\\n' < "/proc/$owned_pid/cmdline" 2>/dev/null | grep -Fqx -- "$owned_runner"; } ||
    { [ -r "/proc/$owned_pid/environ" ] &&
      tr '\\0' '\\n' < "/proc/$owned_pid/environ" 2>/dev/null | grep -Fqx -- "FLEET_JOB_ID=$owned_id"; }
  fi
}
`;

const WIN_EXIT_FNS = `
function Get-FleetJobExit([string]$Directory) {
  try { $value = [IO.File]::ReadAllText((Join-Path $Directory 'exit')).Trim() } catch { return $null }
  if ($value -match '^-?[0-9]+$') { return $value }
  return $null
}
function Set-FleetJobExit([string]$Directory, [int]$Code) {
  if ($null -ne (Get-FleetJobExit $Directory)) { return }
  $path = Join-Path $Directory 'exit'
  $pending = Join-Path $Directory ('.exit.' + [guid]::NewGuid().ToString('N'))
  try {
    [IO.File]::WriteAllText($pending, [string]$Code)
    if ([IO.File]::Exists($path)) { [IO.File]::Replace($pending, $path, $null) }
    else { [IO.File]::Move($pending, $path) }
  } finally { if ([IO.File]::Exists($pending)) { [IO.File]::Delete($pending) } }
}
`;

const WIN_OWNED_FN = WIN_EXIT_FNS + `
function Test-FleetJobProcess([int]$ProcessId, [string]$Runner) {
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -EA SilentlyContinue
  return ($null -ne $proc -and $proc.CommandLine -and $proc.CommandLine.Contains($Runner))
}
`;

export interface JobRow {
  host: string;
  id: string;
  address: string;            // fleet://<host>/job/<id>
  status: "starting" | "running" | "exited" | "dead";
  code: number | null;        // exit code when status === "exited"
  pid: number | null;
  started: number | null;     // epoch seconds
  cmd: string;                // truncated for display
}
export interface SpawnResult {
  host: string;
  ok: boolean;
  id: string | null;
  address: string | null;     // fleet://<host>/job/<id>, also for an unconfirmed launch
  pid: number | null;
  error?: string;
}

// ── address parsing ───────────────────────────────────────────────────────────
/** A job's address: `fleet://<host>/job/<id>`. The host is percent-encoded
 *  (a Daytona host is `dt:<sandbox>`); ids are already [a-z0-9-]. */
export function jobAddress(host: string, id: string): string {
  return `fleet://${encodeURIComponent(host)}/job/${id}`;
}
const JOB_ADDRESS_RE = /^fleet:\/\/([^/?#]+)\/job\/([a-z0-9-]+)$/;
function parseJobAddress(address: string): { host: string; id: string } {
  const m = JOB_ADDRESS_RE.exec(address);
  let host = "";
  try { host = m ? decodeURIComponent(m[1]!) : ""; } catch { /* bad percent-encoding */ }
  if (!m || !host) throw new Error(`usage: fleet://<host>/job/<id> (got '${address}')`);
  return { host, id: m[2]! };
}

/** Accept `host id`, a collapsed `host:id` in the host slot, or a job address
 *  `fleet://<host>/job/<id>`. Returns a single resolved Host + the id.
 *  Single-host only — addressed verbs (log/tail/kill/wait) act on exactly one job. */
export function resolveJobRef(cfg: FleetConfig, a: string, b?: string): { host: Host; id: string } {
  let hostSel = a, id = b;
  if (a.startsWith("fleet://")) {
    if (b !== undefined) throw new Error("usage: a job address takes no separate id: fleet://<host>/job/<id>");
    ({ host: hostSel, id } = parseJobAddress(a));
  } else if (!id && a.includes(":")) { const i = a.lastIndexOf(":"); hostSel = a.slice(0, i); id = a.slice(i + 1); }
  if (!id) throw new Error("usage: <host> <id>  (or  <host:id>, or  fleet://<host>/job/<id>)");
  assertId(id);
  const hosts = resolveHosts(cfg, hostSel);
  if (hosts.length !== 1) throw new Error(`'${hostSel}' must resolve to exactly one host (got ${hosts.length})`);
  return { host: hosts[0]!, id };
}

// ── spawn ─────────────────────────────────────────────────────────────────────
export function unixSpawnScript(host: Host, id: string, cmd: string, cwd?: string): string {
  assertId(id);
  // The runner is materialised on the host via a QUOTED heredoc (zero expansion,
  // so a cwd containing quotes/$ can't break it) and derives its own spool dir
  // from its path — the detached process needs no controller state.
  const cwdSrc = cwd ? `cwd="$(printf '%s' '${b64(cwd)}' | base64 -d)"` : `cwd=""`;
  const launch = host.os === "mac"
    ? `nohup "$dir/run" < /dev/null > /dev/null 2>&1 &`
    : "FLEET_JOB_ID=\"$id\" setsid \"$dir/run\" < /dev/null > /dev/null 2>&1 &";
  return [
    `set -e`,
    `job_umask="$(umask)"`,
    `umask 077`,
    `id='${id}'`,
    `base="$HOME/.fleet/jobs"`,
    `dir="$base/$id"`,
    `mkdir -p "$base"`,
    `mkdir "$dir"`,
    `printf '%s' "$job_umask" > "$dir/umask"`,
    `printf '%s' '${b64(cmd)}' | base64 -d > "$dir/cmd"`,
    cwdSrc,
    `cwd="\${cwd:-$HOME}"`,
    `case "$cwd" in "~") cwd="$HOME";; "~/"*) cwd="$HOME/\${cwd#\\~/}";; esac`,
    `printf '%s' "$cwd" > "$dir/cwd"`,
    `date +%s > "$dir/started"`,
    `cat > "$dir/run" <<'RUNEOF'`,
    `#!/bin/bash`,
    UNIX_EXIT_FNS,
    `dir="$(cd "$(dirname "$0")" && pwd)"`,
    `echo $$ > "$dir/pid"`,
    `cwd="$(cat "$dir/cwd")"`,
    `cd -- "$cwd" || { echo "fleet: cwd not found: $cwd" | tee "$dir/out" 1>&2; publish_exit "$dir" 127; exit 127; }`,
    `(umask "$(cat "$dir/umask")"; bash "$dir/cmd") > "$dir/out" 2>&1`,
    `publish_exit "$dir" "$?"`,
    `RUNEOF`,
    `chmod +x "$dir/run"`,
    launch,
    `i=0; while [ "$i" -lt 100 ] && [ ! -s "$dir/pid" ]; do sleep 0.05; i=$((i+1)); done`,
    `pid="$(cat "$dir/pid" 2>/dev/null)"`,
    `[ -n "$pid" ] || { echo "ERR runner did not record a pid" 1>&2; exit 1; }`,
    `printf 'OK %s %s\\n' "$id" "$pid"`,
  ].join("\n");
}

// Static runner for Windows jobs: derives its own spool dir from its own path, so
// nothing needs interpolation. Records its pid, cd's to the saved cwd, runs the
// user command capturing combined output, then writes its exit code (presence of
// the `exit` file == "done"). Base64'd into the spawn script below.
const WIN_RUNNER = [
  `$ErrorActionPreference='Continue'`,
  WIN_EXIT_FNS,
  `$dir = Split-Path -Parent $MyInvocation.MyCommand.Path`,
  `$PID | Set-Content -Encoding ascii "$dir\\pid"`,
  `$cwd = (Get-Content "$dir\\cwd" -Raw).Trim()`,
  `try { Set-Location -LiteralPath $cwd -ErrorAction Stop } catch { "fleet: cwd not found: $cwd" | Set-Content "$dir\\out"; Set-FleetJobExit $dir 127; exit }`,
  // A hidden scheduled-task console is cp1252, so Python tools that print
  // anything outside it (a ✓, an emoji) die with a misleading codec error.
  // UTF-8 unless the job asked for something else.
  `if (-not $env:PYTHONUTF8) { $env:PYTHONUTF8 = '1' }`,
  `if (-not $env:PYTHONIOENCODING) { $env:PYTHONIOENCODING = 'utf-8' }`,
  `try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}`,
  `$global:LASTEXITCODE = 0`,
  `try { & "$dir\\cmd.ps1" *> "$dir\\out" 2>&1; $code = $LASTEXITCODE } catch { $_ | Out-File -Append "$dir\\out"; $code = 1 }`,
  `if ($null -eq $code) { $code = 0 }`,
  `Set-FleetJobExit $dir $code`,
].join("\n");

function windowsSpawnScript(id: string, cmd: string, cwd?: string, elevated = false): string {
  assertId(id);
  // Register an Interactive-logon task → start it → wait for the runner to record
  // its pid → unregister the task definition (the running instance is unaffected).
  return [
    `$ErrorActionPreference='Stop'`,
    `$id='${id}'`,
    `$base="$env:USERPROFILE\\.fleet\\jobs"`,
    `$dir="$base\\$id"`,
    `New-Item -ItemType Directory -Force -Path $base | Out-Null`,
    `if (Test-Path $dir) { throw "fleet: job id collision: $id" }`,
    `New-Item -ItemType Directory -Path $dir | Out-Null`,
    // A BOM, or Windows PowerShell 5.1 reads a non-ASCII command as ANSI and fails to parse it.
    `[IO.File]::WriteAllText("$dir\\cmd.ps1", [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(cmd)}')), (New-Object Text.UTF8Encoding $true))`,
    `$cwd = '${cwd ? b64(cwd) : ""}'`,
    `$cwd = if ($cwd) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($cwd)) } else { $env:USERPROFILE }`,
    `if ($cwd -eq '~') { $cwd = $env:USERPROFILE } elseif ($cwd.StartsWith('~/') -or $cwd.StartsWith('~\\')) { $cwd = Join-Path $env:USERPROFILE $cwd.Substring(2) }`,
    `[IO.File]::WriteAllText("$dir\\cwd", $cwd)`,
    `[IO.File]::WriteAllText("$dir\\started", [string][long]([DateTimeOffset]::UtcNow.ToUnixTimeSeconds()))`,
    `[IO.File]::WriteAllText("$dir\\run.ps1", [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(WIN_RUNNER)}')))`,
    `$task="fleet_$id"`,
    `$psexe = (Get-Process -Id $PID).Path`,
    `$arg = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + "$dir\\run.ps1" + '"'`,
    `$action = ${psHiddenTaskAction("$psexe", "$arg")}`,
    // Limited drops the administrator token, so storage and other CIM cmdlets
    // fail with "Access to a CIM resource was not available". --elevated asks
    // for the full token, which an administrator's ssh session can grant.
    `$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel ${elevated ? "Highest" : "Limited"}`,
    `Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Force | Out-Null`,
    `Start-ScheduledTask -TaskName $task`,
    `for ($i=0; $i -lt 100; $i++) { if (Test-Path "$dir\\pid") { break }; Start-Sleep -Milliseconds 50 }`,
    `Start-Sleep -Milliseconds 100`,
    `$jpid = (Get-Content "$dir\\pid" -EA SilentlyContinue | Select-Object -First 1)`,
    `Unregister-ScheduledTask -TaskName $task -Confirm:$false -EA SilentlyContinue`,
    `if ($jpid) { "OK $id $jpid" } else { "ERR no pid (task did not launch — is a user logged on at the console?)" }`,
  ].join("\n");
}

/** A Windows job's command that runs inside WSL. The bash program travels
 *  base64-encoded, so its redirects, pipes and quotes are bash's, never
 *  PowerShell's: `> /home/u/x.log` writes inside Linux instead of creating
 *  `C:\home\u\x.log`. The cwd change happens in bash, where Linux paths mean
 *  what they say. The job's exit code is bash's. */
export function wslJobCommand(cmd: string, distro: string, cwd?: string): string {
  const body = cwd
    ? `cd -- ${cwd === "~" ? '"$HOME"' : cwd.startsWith("~/") ? `"$HOME"/'${cwd.slice(2).replace(/'/g, "'\\''")}'` : `'${cwd.replace(/'/g, "'\\''")}'`} || { echo "fleet: cwd not found: ${cwd.replace(/["$`\\]/g, "")}" 1>&2; exit 127; }\n${cmd}`
    : cmd;
  // Parse the whole program before running stdin readers, and keep its set -e
  // inside the subshell so login-shell logout hooks cannot replace its status.
  const program = `(\n${body}\n) </dev/null\nexit $?`;
  return `& wsl.exe -d '${distro.replace(/'/g, "''")}' -- bash -c 'printf %s ${b64(program)} | base64 -d | bash -ls'\nexit $LASTEXITCODE`;
}

/** Launch a detached job on each host the selector resolves to. An argv
 *  vector is quoted per host, so `bash -c "a; b"` keeps its one argument. */
export async function spawnJob(
  cfg: FleetConfig, sel: string, cmd: string | string[], opts: { cwd?: string; label?: string; wsl?: boolean; elevated?: boolean; fresh?: boolean } = {},
  dependencies: { exec?: typeof exec; newId?: typeof newId } = {},
): Promise<SpawnResult[]> {
  const hosts = resolveHosts(cfg, sel);
  assertFeature(hosts, "exec", cfg);
  if (opts.wsl) {
    const bad = hosts.filter((h) => h.os !== "windows").map((h) => h.name);
    if (bad.length) throw new Error(`--wsl needs Windows hosts; ${bad.join(", ")} ${bad.length === 1 ? "is" : "are"} not`);
  }
  if (opts.elevated) {
    const bad = hosts.filter((h) => h.os !== "windows").map((h) => h.name);
    if (bad.length) throw new Error(`--elevated needs Windows hosts; on ${bad.join(", ")} put sudo inside the job's command`);
  }
  return mapPool(hosts, execParallelism(cfg, hosts.length), async (h): Promise<SpawnResult> => {
    const id = (dependencies.newId ?? newId)(opts.label);
    const command = Array.isArray(cmd) ? buildArgvCommand(cmd, h.os === "windows" && !opts.wsl) : cmd;
    const script = h.os === "windows"
      ? (opts.wsl
        ? windowsSpawnScript(id, wslJobCommand(command, h.wsl ?? "Ubuntu", opts.cwd), undefined, opts.elevated)
        : windowsSpawnScript(id, command, opts.cwd, opts.elevated))
      : unixSpawnScript(h, id, command, opts.cwd);
    const run = dependencies.exec ?? exec;
    let detail = "";
    try {
      const r = await run(h, script, shellFor(h), opts.fresh ? { fresh: true } : undefined);
      const m = r.stdout.match(/^OK ([a-z0-9-]+) ([1-9]\d*)\r?$/m);
      if (r.ok && m && m[1] === id) return { host: h.name, ok: true, id, address: jobAddress(h.name, id), pid: Number(m[2]) };
      detail = r.stderr || (r.stdout.includes("ERR no pid")
        ? "Windows runner did not record a PID; check interactive login and task status" : "");
    } catch { /* the reply is unknown; the spool decides below */ }
    // A lost reply does not mean a failed launch. The runner records its PID
    // first, so a PID in the spool proves the job started.
    const pid = await recordedPid(run, h, id);
    if (pid) return { host: h.name, ok: true, id, address: jobAddress(h.name, id), pid };
    return { host: h.name, ok: false, id, address: jobAddress(h.name, id), pid: null, error: "launch unconfirmed; inspect this job before retrying" + (detail ? `: ${detail}` : "") };
  });
}

/** The PID a job's runner recorded in its spool, read once over a new login
 *  so a broken shared connection or Windows session cannot hide it. Null when
 *  there is none or the read fails. Never launches anything. */
async function recordedPid(run: typeof exec, h: Host, id: string): Promise<number | null> {
  assertId(id);
  const script = h.os === "windows"
    ? `$p = "$env:USERPROFILE\\.fleet\\jobs\\${id}\\pid"; if (Test-Path -LiteralPath $p) { [Console]::Out.WriteLine('PID ' + ([IO.File]::ReadAllText($p).Trim())) }`
    : `p="$HOME/.fleet/jobs/${id}/pid"; if [ -s "$p" ]; then printf 'PID %s\\n' "$(cat "$p")"; fi`;
  try {
    const r = await run(h, script, shellFor(h), { fresh: true, timeoutMs: 30_000 });
    const m = r.ok ? r.stdout.match(/^PID ([1-9]\d*)\r?$/m) : null;
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

// ── list ──────────────────────────────────────────────────────────────────────
const LINUX_LIST = `
${UNIX_OWNED_FN}
base="$HOME/.fleet/jobs"
[ -d "$base" ] || exit 0
for d in "$base"/*/; do
  [ -d "$d" ] || continue
  d="\${d%/}"
  id="$(basename "$d")"
  pid="$(cat "$d/pid" 2>/dev/null)"
  started="$(cat "$d/started" 2>/dev/null)"
  if code="$(read_exit "$d")"; then st="exited"
  elif [ -z "$pid" ]; then st="starting"; code="-"
  elif is_owned "$pid" "$d/run"; then st="running"; code="-"
  else st="dead"; code="-"; fi
  cmd="$(tr '\\n\\t' '  ' < "$d/cmd" 2>/dev/null | cut -c1-160)"
  printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$id" "$st" "\${code:--}" "\${pid:--}" "\${started:--}" "$cmd"
done
`;

const WIN_LIST = `
${WIN_OWNED_FN}
$base="$env:USERPROFILE\\.fleet\\jobs"
if (!(Test-Path $base)) { return }
foreach ($d in (Get-ChildItem -Directory $base -EA SilentlyContinue)) {
  $p=$d.FullName; $id=$d.Name
  $jpid=(Get-Content "$p\\pid" -EA SilentlyContinue | Select-Object -First 1)
  $started=(Get-Content "$p\\started" -EA SilentlyContinue | Select-Object -First 1)
  $code=Get-FleetJobExit $p
  if ($null -ne $code) { $st="exited" }
  elseif (-not $jpid) { $st="starting"; $code="-" }
  elseif ($jpid -and (Test-FleetJobProcess ([int]$jpid) "$p\\run.ps1")) { $st="running"; $code="-" }
  else { $st="dead"; $code="-" }
  $cmd=(Get-Content "$p\\cmd.ps1" -Raw -EA SilentlyContinue)
  if ($null -eq $cmd) { $cmd="" }
  $cmd=($cmd -replace '[\\r\\n\\t]',' ')
  if ($cmd.Length -gt 160) { $cmd=$cmd.Substring(0,160) }
  $c = if ($code) { $code } else { '-' }
  $pp = if ($jpid) { $jpid } else { '-' }
  $ss = if ($started) { $started } else { '-' }
  ("{0}\`t{1}\`t{2}\`t{3}\`t{4}\`t{5}" -f $id,$st,$c,$pp,$ss,$cmd)
}
`;

const STATUSES = new Set<JobRow["status"]>(["starting", "running", "exited", "dead"]);
export function parseRows(host: string, stdout: string): JobRow[] {
  return stdout.split("\n").map((l) => l.replace(/\r$/, "")).filter(Boolean).map((line) => {
    const [id, st, code, pid, started, ...rest] = line.split("\t");
    const num = (v: string | undefined) => {
      if (!v || v === "-") return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    return {
      host, id: id ?? "?", address: jobAddress(host, id ?? "?"),
      status: STATUSES.has(st as JobRow["status"]) ? (st as JobRow["status"]) : "dead",
      code: num(code),
      pid: num(pid),
      started: num(started),
      cmd: rest.join("\t"),
    };
  });
}

/** List jobs across every host the selector resolves to (default: all). A host
 *  whose list script fails is reported via `onError` — never silently rendered
 *  as "no jobs". */
export async function listJobs(
  cfg: FleetConfig, sel = "all", onError?: (host: string, error: string) => void,
): Promise<JobRow[]> {
  const hosts = resolveHosts(cfg, sel);
  const out = await Promise.all(hosts.map(async (h) => {
    const r = await exec(h, h.os === "windows" ? WIN_LIST : LINUX_LIST, shellFor(h));
    if (!r.ok) { onError?.(h.name, r.stderr || `exit ${r.code}`); return []; }
    return parseRows(h.name, r.stdout);
  }));
  return out.flat();
}

// ── log / tail ────────────────────────────────────────────────────────────────
export async function jobLog(cfg: FleetConfig, a: string, b?: string): Promise<{ host: string; output: string }> {
  const { host, id } = resolveJobRef(cfg, a, b);
  const script = host.os === "windows"
    ? `$d="$env:USERPROFILE\\.fleet\\jobs\\${id}"
if (!(Test-Path -LiteralPath $d -PathType Container)) { Write-Error "fleet: no such job: ${id}"; exit 1 }
$o=Join-Path $d 'out'
if (Test-Path -LiteralPath $o -PathType Leaf) { Get-Content -LiteralPath $o -Raw }`
    : `d="$HOME/.fleet/jobs/${id}"
[ -d "$d" ] || { echo "fleet: no such job: ${id}" 1>&2; exit 1; }
if [ -f "$d/out" ]; then cat "$d/out"; fi`;
  const r = await exec(host, script, shellFor(host));
  if (!r.ok) throw new Error(r.stderr || r.stdout || `failed to read job ${id} output (exit ${r.code})`);
  return { host: host.name, output: r.stdout };
}

export interface JobLogFilters { include?: string; exclude?: string }
export interface JobLogResult { host: string; output: string; truncated?: boolean }
const FILTER_OUTPUT_BYTES = 65536;
const shQuote = (s: string) => `'${bashEsc(s)}'`;
const psQuote = (s: string) => `'${psEsc(s)}'`;

/** Filter before tailing on the host. Temporary files never touch the job spool. */
function filteredTailScript(host: Host, id: string, lines: number, filters: JobLogFilters): string {
  if (host.os === "windows") {
    const stages = [filters.include === undefined ? "" : ` | Select-String -Pattern ${psQuote(filters.include)} -CaseSensitive -ErrorAction Stop | ForEach-Object { $_.Line }`,
      filters.exclude === undefined ? "" : ` | Select-String -Pattern ${psQuote(filters.exclude)} -NotMatch -CaseSensitive -ErrorAction Stop | ForEach-Object { $_.Line }`].join("");
    return `$ErrorActionPreference='Stop'
$d="$env:USERPROFILE\\.fleet\\jobs\\${id}"
if (!(Test-Path -LiteralPath $d -PathType Container)) { throw 'fleet: no such job' }
$o=Join-Path $d 'out'
${[filters.include, filters.exclude].filter((p) => p !== undefined).map((p) => `[void][regex]::new(${psQuote(p!)})`).join("\n")}
if (Test-Path -LiteralPath $o) {
  $selected=@(Get-Content -LiteralPath $o -ErrorAction Stop${stages} | Select-Object -Last ${lines})
  $text=if ($selected.Count) { ($selected -join "\`n") + "\`n" } else { '' }
  $bytes=[Text.Encoding]::UTF8.GetBytes($text)
  if ($bytes.Length -gt ${FILTER_OUTPUT_BYTES}) { [Console]::Error.WriteLine('FLEET_LOG_TRUNCATED'); $text=[Text.Encoding]::UTF8.GetString($bytes,0,${FILTER_OUTPUT_BYTES}) }
  [Console]::Write($text)
}`;
  }
  const stages = [filters.include === undefined ? "" : `grep -E -e ${shQuote(filters.include)} "$input" > "$tmp/include"; rc=$?
[ "$rc" -le 1 ] || exit "$rc"
input="$tmp/include"`,
    filters.exclude === undefined ? "" : `grep -vE -e ${shQuote(filters.exclude)} "$input" > "$tmp/exclude"; rc=$?
[ "$rc" -le 1 ] || exit "$rc"
input="$tmp/exclude"`].join("\n");
  return `d="$HOME/.fleet/jobs/${id}"
[ -d "$d" ] || { echo 'fleet: no such job' >&2; exit 1; }
tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
input="$d/out"
if [ ! -e "$input" ]; then input=/dev/null; fi
${stages}
tail -n ${lines} "$input" > "$tmp/tail" || exit 1
size=$(wc -c < "$tmp/tail") || exit 1
if [ "$size" -gt ${FILTER_OUTPUT_BYTES} ]; then echo FLEET_LOG_TRUNCATED >&2; fi
head -c ${FILTER_OUTPUT_BYTES} "$tmp/tail"`;
}

export async function jobTail(cfg: FleetConfig, a: string, b: string | undefined, n: number, filters: JobLogFilters = {}): Promise<JobLogResult> {
  const { host, id } = resolveJobRef(cfg, a, b);
  const lines = lineCount(n);
  const filtered = filters.include !== undefined || filters.exclude !== undefined;
  const script = filtered ? filteredTailScript(host, id, lines, filters) : host.os === "windows"
    ? `$d="$env:USERPROFILE\\.fleet\\jobs\\${id}"
if (!(Test-Path -LiteralPath $d -PathType Container)) { Write-Error "fleet: no such job: ${id}"; exit 1 }
$o=Join-Path $d 'out'
if (Test-Path -LiteralPath $o -PathType Leaf) { Get-Content -LiteralPath $o -Tail ${lines} }`
    : `d="$HOME/.fleet/jobs/${id}"
[ -d "$d" ] || { echo "fleet: no such job: ${id}" 1>&2; exit 1; }
if [ -f "$d/out" ]; then tail -n ${lines} "$d/out"; fi`;
  const r = await exec(host, script, shellFor(host));
  if (!r.ok) throw new Error(r.stderr || r.stdout || `failed to tail job ${id} output (exit ${r.code})`);
  let output = r.stdout;
  // UTF-8 decoding can expand a cut final code point into a replacement character.
  const truncated = filtered && (r.stderr.includes("FLEET_LOG_TRUNCATED") || Buffer.byteLength(output) > FILTER_OUTPUT_BYTES);
  while (filtered && Buffer.byteLength(output) > FILTER_OUTPUT_BYTES) output = output.slice(0, -1);
  return { host: host.name, output, ...(truncated ? { truncated: true } : {}) };
}

/** The program `jobs tail -f` runs on the host: the last `lines` lines, then
 *  new output until the job records an exit or its runner is gone. A bare
 *  `tail -f` never ended, so a monitor following a finished job hung. Exported
 *  for tests; it never writes to the spool. */
export function followScript(host: Host, id: string, lines: number): string {
  assertId(id);
  // Progress records from the CIM check would reach a piped stderr as CLIXML.
  if (host.os === "windows") return `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
${WIN_OWNED_FN}
$d="$env:USERPROFILE\\.fleet\\jobs\\${id}"
if (!(Test-Path -LiteralPath $d -PathType Container)) { [Console]::Error.WriteLine('fleet: no such job: ${id}'); exit 1 }
$o=Join-Path $d 'out'
$rd=$null; $tick=0
try {
  while ($true) {
    $over=$null -ne (Get-FleetJobExit $d)
    # A process check costs a CIM query, so only every few ticks.
    $tick++
    if (-not $over -and ($tick % 5) -eq 0) {
      $jpid=(Get-Content -LiteralPath "$d\\pid" -EA SilentlyContinue | Select-Object -First 1)
      if ($jpid -and -not (Test-FleetJobProcess ([int]$jpid) "$d\\run.ps1")) { $over=$true }
    }
    if (-not $rd -and (Test-Path -LiteralPath $o -PathType Leaf)) {
      # Shared read, BOM detection: Windows PowerShell writes the spool as UTF-16.
      $rd=New-Object IO.StreamReader((New-Object IO.FileStream($o,[IO.FileMode]::Open,[IO.FileAccess]::Read,([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))),$true)
      $text=$rd.ReadToEnd()
      if ($text) {
        $ends=$text.EndsWith("\`n")
        $all=@($text -split "\`n")
        if ($ends) { $all=@($all | Select-Object -SkipLast 1) }
        [Console]::Out.Write((@($all | Select-Object -Last ${lines}) -join "\`n") + $(if ($ends) { "\`n" } else { '' }))
      }
    } elseif ($rd) {
      $text=$rd.ReadToEnd()
      if ($text) { [Console]::Out.Write($text) }
    }
    [Console]::Out.Flush()
    if ($over) {
      if ($rd) { [Console]::Out.Write($rd.ReadToEnd()); [Console]::Out.Flush() }
      break
    }
    Start-Sleep -Milliseconds 500
  }
} finally { if ($rd) { $rd.Dispose() } }`;
  return `${UNIX_OWNED_FN}
d="$HOME/.fleet/jobs/${id}"
[ -d "$d" ] || { echo "fleet: no such job: ${id}" 1>&2; exit 1; }
job_over() {
  read_exit "$d" >/dev/null && return 0
  local p; p="$(cat "$d/pid" 2>/dev/null)"
  [ -n "$p" ] && ! is_owned "$p" "$d/run"
}
until [ -e "$d/out" ]; do job_over && exit 0; sleep 0.5; done
if job_over; then tail -n ${lines} "$d/out"; exit 0; fi
tail -n ${lines} -f "$d/out" & follower=$!
trap 'kill "$follower" 2>/dev/null' EXIT
trap 'exit 0' HUP INT TERM
# Without a pty an ssh hangup sends no HUP; the follower dies of SIGPIPE on its
# next write, and the loop must not outlive it until the job ends.
until job_over; do kill -0 "$follower" 2>/dev/null || exit 1; sleep 1; done
# tail -f polls about once a second; let it print the last lines.
sleep 1.2`;
}

/** Live follow (`tail -f`): streams to the local terminal until the job
 *  finishes or ctrl-c. Returns the ssh exit code. */
export function jobFollow(cfg: FleetConfig, a: string, b: string | undefined, n: number): Promise<number> {
  const { host, id } = resolveJobRef(cfg, a, b);
  return execStream(host, followScript(host, id, lineCount(n)));
}

// ── kill ──────────────────────────────────────────────────────────────────────
export function killScript(host: Host, id: string): string {
  assertId(id);
  if (host.os === "windows") {
    return WIN_OWNED_FN +
      `$d="$env:USERPROFILE\\.fleet\\jobs\\${id}"\n` +
      `if ($null -ne (Get-FleetJobExit $d)) { Write-Error "fleet: job ${id} already exited"; exit 1 }\n` +
      `$jpid=(Get-Content "$d\\pid" -EA SilentlyContinue | Select-Object -First 1)\n` +
      `if (-not $jpid) { Write-Error "fleet: no such job: ${id}"; exit 1 }\n` +
      `if (-not (Test-FleetJobProcess ([int]$jpid) "$d\\run.ps1")) { Write-Error "fleet: refusing to kill pid $($jpid): it is not job ${id}"; exit 1 }\n` +
      `taskkill /PID $jpid /T /F 2>&1 | Out-Null\n` +
      `for ($i=0; $i -lt 40; $i++) { if (-not (Test-FleetJobProcess ([int]$jpid) "$d\\run.ps1")) { break }; Start-Sleep -Milliseconds 250 }\n` +
      `if (Test-FleetJobProcess ([int]$jpid) "$d\\run.ps1") { Write-Error "fleet: pid $jpid survived taskkill /F — not marking exited"; exit 1 }\n` +
      `Set-FleetJobExit $d 137\n` +
      `"killed $jpid"`;
  }

  // Preserve descendant identities before signalling: a runner can exit on TERM
  // while its resistant children become orphans and still need escalation.
  const signal = `command -v ps >/dev/null && command -v pgrep >/dev/null || { echo "fleet: cancellation requires ps and pgrep" >&2; exit 1; }\n` +
    `tree_pids=(); tree_identities=()\n` +
    `process_identity() {\n` +
    `  local state identity\n` +
    `  state="$(ps -p "$1" -o stat= 2>/dev/null)"\n` +
    `  case "$state" in ''|*Z*) return 1 ;; esac\n` +
    `  if [ -r "/proc/$1/stat" ]; then\n` +
    `    identity="$(cat "/proc/$1/stat" 2>/dev/null)" || return 1\n` +
    `    identity="\${identity##*) }"\n` +
    `    set -- $identity\n` +
    `    [ "$1" != Z ] && [ "$1" != X ] || return 1\n` +
    `    printf '%s\\n' "\${20}"\n` +
    `  else\n` +
    `    ps -p "$1" -o lstart= -o command= 2>/dev/null\n` +
    `  fi\n` +
    `}\n` +
    // Parents first: a loop shell signalled after its current child would reap
    // it and start the next one, which this capture never saw.
    `capture_tree() {\n` +
    `  local tree_pid="$1" child identity children listed\n` +
    `  if identity="$(process_identity "$tree_pid")"; then tree_pids+=("$tree_pid"); tree_identities+=("$identity"); fi\n` +
    `  children="$(pgrep -P "$tree_pid" 2>/dev/null)"; listed=$?\n` +
    `  [ "$listed" -le 1 ] || return 1\n` +
    `  for child in $children; do capture_tree "$child" || return 1; done\n` +
    `}\n` +
    `tree_owned() {\n` +
    `  local identity\n` +
    `  identity="$(process_identity "\${tree_pids[$1]}")" || return 1\n` +
    `  [ "$identity" = "\${tree_identities[$1]}" ]\n` +
    `}\n` +
    `tree_alive() {\n` +
    `  local i\n` +
    `  for i in "\${!tree_pids[@]}"; do tree_owned "$i" && return 0; done\n` +
    `  return 1\n` +
    `}\n` +
    // A Linux runner started by setsid leads its own process group, which also
    // holds children started after the capture. Signal the group only while
    // the captured runner still owns that id.
    `group_pid=""\n` +
    `[ "$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')" = "$pid" ] && group_pid="$pid"\n` +
    `signal_tree() {\n` +
    `  local tree_signal="$1" i\n` +
    `  if [ -n "$group_pid" ] && [ "\${tree_pids[0]}" = "$group_pid" ] && tree_owned 0; then kill "-$tree_signal" -- "-$group_pid" 2>/dev/null || true; fi\n` +
    `  for i in "\${!tree_pids[@]}"; do\n` +
    `    if tree_owned "$i"; then kill "-$tree_signal" "\${tree_pids[$i]}" 2>/dev/null || true; fi\n` +
    `  done\n` +
    `}\n` +
    `capture_tree "$pid" || { echo "fleet: could not enumerate the job process tree; no signals sent" >&2; exit 1; }\nsignal_tree TERM`;
  const force = `signal_tree KILL`;

  const running = "tree_alive";
  return UNIX_OWNED_FN +
    `d="$HOME/.fleet/jobs/${id}"\n` +
    `if read_exit "$d" >/dev/null; then echo "fleet: job ${id} already exited" 1>&2; exit 1; fi\n` +
    `pid="$(cat "$d/pid" 2>/dev/null)"\n` +
    `[ -n "$pid" ] || { echo "fleet: no such job: ${id}" 1>&2; exit 1; }\n` +
    `is_owned "$pid" "$d/run" || { echo "fleet: refusing to kill pid $pid: it is not job ${id}" 1>&2; exit 1; }\n` +
    `${signal}\n` +
    `code=143\n` +
    `i=0; while [ "$i" -lt 20 ] && ${running}; do sleep 0.25; i=$((i+1)); done\n` +
    `if ${running}; then\n` +
    `  ${force}\n` +
    `  code=137\n` +
    `  i=0; while [ "$i" -lt 8 ] && ${running}; do sleep 0.25; i=$((i+1)); done\n` +
    `fi\n` +
    `if ${running}; then echo "fleet: job process survived SIGKILL — not marking exited" 1>&2; exit 1; fi\n` +
    `read_exit "$d" >/dev/null || publish_exit "$d" "$code" || exit 1\n` +
    `echo "killed $pid"`;
}

export async function killJob(cfg: FleetConfig, a: string, b?: string): Promise<ExecResult> {
  const { host, id } = resolveJobRef(cfg, a, b);
  return exec(host, killScript(host, id), shellFor(host));
}

// ── wait --until ──────────────────────────────────────────────────────────────
export const JOB_STARTUP_GRACE_MS = 120_000;

export interface WaitOpts {
  until?: string;        // regex; resolve as soon as `out` matches
  timeoutMs?: number;
  intervalMs?: number;
  onTick?: (state: string, elapsedMs: number) => void;
}
export interface JobWaitResult {
  host: string; id: string; address: string;
  outcome: "exited" | "matched" | "timeout" | "dead" | "launch-unconfirmed";
  code: number | null;
  elapsedMs: number;
  detail?: string;
}

export function waitPoll(host: Host, id: string, until?: string): string {
  assertId(id);
  if (host.os === "windows") {
    const untilSrc = until
      ? `$rx=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(until)}')); try { if (Test-Path "$dir\\out") { if (Select-String -Path "$dir\\out" -Pattern $rx -CaseSensitive -EA Stop) { 'MATCH' } } } catch { Write-Error "fleet: invalid --until regex: $($_.Exception.Message)" -EA Continue; exit 2 }`
      : "";
    return [
      `$ErrorActionPreference='Stop'`,
      WIN_OWNED_FN,
      `$dir="$env:USERPROFILE\\.fleet\\jobs\\${id}"`,
      `if (!(Test-Path -LiteralPath $dir)) { 'MISSING'; exit 0 }`,
      `Get-ChildItem -LiteralPath $dir -Force -EA Stop | Out-Null`,
      untilSrc,
      // Read directly so an unreadable record is an inspection failure.
      `$code=$null; if (Test-Path -LiteralPath "$dir\\exit") { $value=[IO.File]::ReadAllText("$dir\\exit").Trim(); if ($value -match '^-?[0-9]+$') { $code=$value } }`,
      `if ($null -ne $code) { 'EXIT:' + $code; exit 0 }`,
      `$jpid=$null; if (Test-Path -LiteralPath "$dir\\pid") { $jpid=(Get-Content -LiteralPath "$dir\\pid" -EA Stop | Select-Object -First 1) }`,
      `if (-not $jpid) {`,
      `  $age=''; try { $created=([DateTimeOffset](Get-Item -LiteralPath $dir -EA Stop).CreationTimeUtc).ToUnixTimeSeconds(); if ($created -gt 0) { $age=[Math]::Max(0, [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $created) } } catch { }`,
      `  'STARTING:' + $age`,
      `} elseif (-not (Test-FleetJobProcess ([int]$jpid) "$dir\\run.ps1")) { 'DEAD' }`,
      `exit 0`,
    ].join("\n");
  }
  const untilSrc = until
    ? `rx="$(printf '%s' '${b64(until)}' | base64 -d)"; if [ -f "$dir/out" ]; then grep -qE -- "$rx" "$dir/out"; grep_code=$?; [ "$grep_code" -eq 0 ] && echo MATCH; [ "$grep_code" -le 1 ] || { echo "fleet: invalid --until regex" 1>&2; exit 2; }; fi`
    : "";
  // A running job has no exit file yet. Keep that branch exit-0: a bare
  // `[ -f ] && echo` as the last statement makes the poll exit 1 and reads as
  // an inspection failure on every tick.
  return UNIX_OWNED_FN + `dir="$HOME/.fleet/jobs/${id}"\n` +
    `[ -d "$dir" ] || { echo MISSING; exit 0; }\n` +
    `[ -r "$dir" ] && [ -x "$dir" ] || { echo "fleet: job spool is unreadable" >&2; exit 1; }\n` +
    `ls -A "$dir" >/dev/null || exit 1\n` +
    untilSrc +
    `\ncode=""; if [ -e "$dir/exit" ] || [ -L "$dir/exit" ]; then code="$(cat "$dir/exit")" || exit 1; fi\n` +
    `if [[ "$code" =~ ^-?[0-9]+$ ]]; then echo "EXIT:$code"; exit 0; fi\n` +
    `pid=""; if [ -e "$dir/pid" ] || [ -L "$dir/pid" ]; then pid="$(cat "$dir/pid")" || exit 1; fi\n` +
    `if [ -z "$pid" ]; then\n` +
    // Birth time is immutable; directory mtime changes as the runner writes files.
    // Report age from the host's clock to avoid controller/host clock skew.
    `  created="$(stat -c %W "$dir" 2>/dev/null)" || created="$(stat -f %B "$dir" 2>/dev/null)" || created=""\n` +
    `  age=""; if [[ "$created" =~ ^[0-9]+$ ]] && [ "$created" -gt 0 ]; then\n` +
    `    current="$(date +%s)"; if [[ "$current" =~ ^[0-9]+$ ]]; then age=$((current-created)); [ "$age" -ge 0 ] || age=0; fi\n` +
    `  fi\n` +
    `  echo "STARTING:$age"\n` +
    `elif ! is_owned "$pid" "$dir/run"; then echo DEAD; fi` +
    `\nexit 0`;
}

/** Observe exit/match, the caller's deadline, or repeated dead/unconfirmed
 *  launch evidence. Polls never change the spool or relaunch the job. */
export async function waitJob(
  cfg: FleetConfig, a: string, b: string | undefined, opts: WaitOpts = {},
  dependencies: { exec?: typeof exec; now?: () => number; sleep?: (ms: number) => Promise<unknown> } = {},
): Promise<JobWaitResult> {
  const { host, id } = resolveJobRef(cfg, a, b);
  const address = jobAddress(host.name, id);
  const timeoutMs = opts.timeoutMs ?? 0;       // 0 = wait forever
  const intervalMs = opts.intervalMs ?? 3000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error("timeoutMs must be a finite nonnegative number");
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new Error("intervalMs must be a finite positive number");
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? Bun.sleep;
  const inspect = dependencies.exec ?? exec;
  const poll = waitPoll(host, id, opts.until);
  const start = now();
  let inspectionFailures = 0;
  let missingPolls = 0;
  let deadPolls = 0;
  let startupSince: number | undefined;
  let startupPolls = 0;
  for (;;) {
    const beforePoll = now() - start;
    if (timeoutMs && beforePoll >= timeoutMs)
      return { host: host.name, id, address, outcome: "timeout", code: null, elapsedMs: beforePoll };
    const remaining = timeoutMs ? Math.max(1, timeoutMs - beforePoll) : undefined;
    const r = await inspect(host, poll, shellFor(host), { timeoutMs: remaining });
    const elapsed = now() - start;
    if (!r.ok) {
      if (r.code === 124 && timeoutMs)
        return { host: host.name, id, address, outcome: "timeout", code: null, elapsedMs: elapsed };
      inspectionFailures++;
      deadPolls = 0;
      startupPolls = 0;
      if (r.code === 2) throw new Error(r.stderr || `invalid wait poll for ${id}`);
      if (inspectionFailures >= 3)
        throw new Error(r.stderr || `failed to inspect job ${id} after ${inspectionFailures} attempts (exit ${r.code})`);
      opts.onTick?.(`inspection failed; retrying (${inspectionFailures}/3)`, elapsed);
    } else {
      inspectionFailures = 0;
      if (/^MISSING$/m.test(r.stdout)) {
        deadPolls = 0;
        startupPolls = 0;
        startupSince = undefined;
        missingPolls++;
        if (missingPolls >= 3) throw new Error(`no such job: ${id}`);
        opts.onTick?.(`job spool not visible; retrying (${missingPolls}/3)`, elapsed);
      } else {
        missingPolls = 0;
        const exit = r.stdout.match(/^EXIT:(-?\d+)\r?$/m);
        if (opts.until && /^MATCH$/m.test(r.stdout))
          return { host: host.name, id, address, outcome: "matched", code: exit ? Number(exit[1]) : null, elapsedMs: elapsed };
        if (exit)
          return { host: host.name, id, address, outcome: "exited", code: Number(exit[1]), elapsedMs: elapsed };
        const starting = r.stdout.match(/^STARTING:(\d*)\r?$/m);
        if (starting) {
          const ageMs = Number(starting[1]) * 1000;
          startupSince ??= now() - (Number.isFinite(ageMs) ? ageMs : 0);
          startupPolls = now() - startupSince >= JOB_STARTUP_GRACE_MS ? startupPolls + 1 : 0;
          deadPolls = 0;
          if (startupPolls >= 3)
            return {
              host: host.name, id, address, outcome: "launch-unconfirmed", code: null, elapsedMs: elapsed,
              detail: "launch never recorded a PID; the scheduler might still start it. Inspect this job before taking further action.",
            };
          opts.onTick?.("starting; launch has not recorded a PID", elapsed);
        } else {
          startupSince = undefined;
          startupPolls = 0;
          deadPolls = /^DEAD\r?$/m.test(r.stdout) ? deadPolls + 1 : 0;
          if (deadPolls >= 3)
            return { host: host.name, id, address, outcome: "dead", code: null, elapsedMs: elapsed };
          opts.onTick?.(opts.until ? "waiting for match/exit" : "running", elapsed);
        }
      }
    }
    if (timeoutMs && elapsed >= timeoutMs)
      return { host: host.name, id, address, outcome: "timeout", code: null, elapsedMs: elapsed };
    const sleepMs = timeoutMs ? Math.min(intervalMs, Math.max(0, timeoutMs - elapsed)) : intervalMs;
    if (sleepMs > 0) await sleep(sleepMs);
  }
}

// ── prune ─────────────────────────────────────────────────────────────────────
function pruneScript(host: Host, all: boolean): string {
  if (host.os === "windows") {
    return `
${WIN_OWNED_FN}
$base="$env:USERPROFILE\\.fleet\\jobs"
if (!(Test-Path $base)) { '0'; exit 0 }
$n=0
foreach ($d in (Get-ChildItem -Directory $base -EA SilentlyContinue)) {
  $p=$d.FullName
  $jpid=(Get-Content "$p\\pid" -EA SilentlyContinue | Select-Object -First 1)
  if ($null -ne (Get-FleetJobExit $p)) { }
  elseif ($jpid -and (Test-FleetJobProcess ([int]$jpid) "$p\\run.ps1")) { continue }
  elseif ('${all ? "1" : "0"}' -ne '1') { continue }
  Remove-Item -Recurse -Force -LiteralPath $p -EA Stop
  $n++
}
"$n"`;
  }
  return `
${UNIX_OWNED_FN}
base="$HOME/.fleet/jobs"
[ -d "$base" ] || { echo 0; exit 0; }
n=0
for d in "$base"/*/; do
  [ -d "$d" ] || continue
  d="\${d%/}"
  pid="$(cat "$d/pid" 2>/dev/null)"
  if read_exit "$d" >/dev/null; then :
  elif is_owned "$pid" "$d/run"; then continue                       # running — never prune
  elif [ "${all ? "1" : "0"}" != "1" ]; then continue               # dead, but not --all
  fi
  rm -rf "$d" || exit 1
  n=$((n+1))
done
echo "$n"`;
}

/** Remove finished job spools. By default only `exited` jobs; `--all` also drops
 *  `dead` ones. Never touches a still-running job. Returns count removed, plus
 *  the error when a host's prune failed (instead of a silent 0). */
export async function pruneJobs(
  cfg: FleetConfig, sel = "all", all = false,
): Promise<{ host: string; removed: number; error?: string }[]> {
  const hosts = resolveHosts(cfg, sel);
  return Promise.all(hosts.map(async (h) => {
    const r = await exec(h, pruneScript(h, all), shellFor(h));
    if (!r.ok) return { host: h.name, removed: 0, error: r.stderr || `exit ${r.code}` };
    return { host: h.name, removed: Number(r.stdout.trim()) || 0 };
  }));
}

/** Remove one job's spool, the way prune does for every finished job on a host.
 *  Refuses a running job, and a job that has not recorded a PID yet, since its
 *  launch may still start it. Exported for tests. */
export function removeScript(host: Host, id: string): string {
  assertId(id);
  if (host.os === "windows") return `$ErrorActionPreference='Stop'
${WIN_OWNED_FN}
$d="$env:USERPROFILE\\.fleet\\jobs\\${id}"
if (!(Test-Path -LiteralPath $d -PathType Container)) { [Console]::Error.WriteLine('fleet: no such job: ${id}'); exit 1 }
if ($null -eq (Get-FleetJobExit $d)) {
  $jpid=(Get-Content -LiteralPath "$d\\pid" -EA SilentlyContinue | Select-Object -First 1)
  if (-not $jpid) { [Console]::Error.WriteLine('fleet: job ${id} has not recorded a PID and may still start; inspect it before removing'); exit 1 }
  # Test-FleetJobProcess reads a failed query as "not running"; rm must not.
  try { [void](Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -EA Stop) } catch { [Console]::Error.WriteLine('fleet: cannot inspect processes, so job ${id} may still be running; not removing'); exit 1 }
  if (Test-FleetJobProcess ([int]$jpid) "$d\\run.ps1") { [Console]::Error.WriteLine('fleet: job ${id} is running; fleet jobs kill it first'); exit 1 }
}
Remove-Item -Recurse -Force -LiteralPath $d
'removed ${id}'`;
  return `${UNIX_OWNED_FN}
d="$HOME/.fleet/jobs/${id}"
[ -d "$d" ] || { echo "fleet: no such job: ${id}" 1>&2; exit 1; }
if ! read_exit "$d" >/dev/null; then
  pid="$(cat "$d/pid" 2>/dev/null)"
  [ -n "$pid" ] || { echo "fleet: job ${id} has not recorded a PID and may still start; inspect it before removing" 1>&2; exit 1; }
  ! is_owned "$pid" "$d/run" || { echo "fleet: job ${id} is running; fleet jobs kill it first" 1>&2; exit 1; }
fi
rm -rf -- "$d" || exit 1
echo "removed ${id}"`;
}

export async function removeJob(cfg: FleetConfig, a: string, b?: string): Promise<ExecResult> {
  const { host, id } = resolveJobRef(cfg, a, b);
  return exec(host, removeScript(host, id), shellFor(host));
}
