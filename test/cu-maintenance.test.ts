import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cuDaemonCallScript, cuDaemonScript, cuWinCallScript } from "../src/cu-daemon.ts";

// Exercise the generated programs in a real PowerShell process. Redirect all
// paths and the mutex, and never touch the machine's scheduler or installed exe.
const pwsh = Bun.which("pwsh");
const windowsTest = test.skipIf(process.platform !== "win32" || !pwsh);
const prelude = cuDaemonScript("status").replace(/\nWrite-FleetCuDaemonStatus$/, "");
function exercise(script: string, fixture: string) {
  const dir = mkdtempSync(join(tmpdir(), "cu-lock-"));
  const path = join(dir, "fixture.ps1");
  const name = `Global\\FleetTest-${crypto.randomUUID()}`;
  const code = `
$env:ProgramData = $PSScriptRoot
${prelude}
$ErrorActionPreference = 'Stop'
function Get-ScheduledTask { throw 'lookup failed' }
function Get-CimInstance { throw 'unexpected process query' }
function Stop-ScheduledTask { throw 'unexpected stop' }
function Unregister-ScheduledTask { throw 'unexpected unregister' }
function Start-ScheduledTask { throw 'unexpected start' }
${fixture.replaceAll("TEST_MUTEX", name)}
${script.slice(prelude.length).replaceAll("Global\\Fleet.Winhand.Maintenance", name)}
`;
  try {
    writeFileSync(path, code);
    const r = Bun.spawnSync([pwsh!, "-NoProfile", "-NonInteractive", "-File", path], { timeout: 15000 });
    return { code: r.exitCode, stderr: r.stderr.toString(), stdout: r.stdout.toString() };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

windowsTest("another process holding the host lock prevents maintenance before any task query", () => {
  const r = exercise(cuDaemonScript("restart"), `
$ready = [Threading.EventWaitHandle]::new($false, 'ManualReset', 'TEST_MUTEX-ready')
$job = Start-Job -ArgumentList 'TEST_MUTEX' -ScriptBlock {
  param($name)
  $m = [Threading.Mutex]::new($true, $name)
  try {
    [void][Threading.EventWaitHandle]::OpenExisting("$name-ready").Set()
    [void][Threading.EventWaitHandle]::new($false, 'ManualReset').WaitOne(9000)
  } finally { $m.ReleaseMutex(); $m.Dispose() }
}
if (-not $ready.WaitOne(4000)) { throw 'mutex owner did not start' }
`);
  expect(r.code).not.toBe(0);
  expect(r.stderr).toContain("maintenance is busy");
}, 20000);

windowsTest("stop and remove fail closed on scheduler errors or a different task action", () => {
  for (const action of ["restart", "remove"] as const) {
    const lookup = exercise(cuDaemonScript(action), "");
    expect(lookup.code).not.toBe(0);
    expect(lookup.stderr).toContain("lookup failed");
    const mismatch = exercise(cuDaemonScript(action), `
function Get-ScheduledTask {
  [pscustomobject]@{ TaskName='Winhand'; TaskPath='\\'; Actions=@([pscustomobject]@{
    CimClass=@{CimClassName='MSFT_TaskExecAction'}; Execute='other.exe'
  }) }
}`);
    expect(mismatch.code).not.toBe(0);
    expect(mismatch.stderr).toContain("not the headless console host");
  }
}, 20000);

windowsTest("raw and routed fallback requests refuse an older running daemon", () => {
  const act = { foreground_fallback: true, kind: { action: "set_value", value: "example" } };
  for (const op of [{ method: "act", ...act }, { method: "batch", steps: [{ step: "act", ...act }] }]) {
    const json = JSON.stringify(op);
    for (const script of [cuDaemonCallScript(json, 1000, false), cuWinCallScript(json, { deadlineMs: 1000, wantBody: false })]) {
      const r = exercise(script, `
$fcdExe = "$PSScriptRoot\\version.ps1"
Set-Content -LiteralPath $fcdExe -Value '\u0027\u0027{"protocol_version":3,"version":"0.3.4"}\u0027\u0027'
function Assert-FleetCuTrusted { return }
function Get-FleetCuVerifiedTask { return $true }
function Invoke-FleetCuDaemon($op) {
  if (($op | ConvertFrom-Json).method -ne 'ping') { throw 'unsafe foreground input was sent' }
  return @{code=0; out='{"result":{"daemon_version":"0.3.3"}}'}
}`);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain("foreground set requires");
    }
  }
}, 20000);
