import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createHash } from "node:crypto";
import type { Host } from "../src/config.ts";
import {
  CU_DAEMON, cuDaemon, cuDaemonCall, cuDaemonCallScript, cuDaemonScript, cuWinBatchOp, cuWinCall, cuWinCallScript, cuWinCaptureFrame,
  cuWinElementTarget, cuWinOp, cuWinTarget, describeCuDaemonStatus, findCuDaemonRelease, formatCuWinReply, loadCuWinShot,
  parseCuDaemonStatus, parseJsonExact, numText, saveCuWinShot,
} from "../src/cu-daemon.ts";
import type { ExecResult } from "../src/ssh.ts";

const tmp = mkdtempSync(join(tmpdir(), "fleet-cu-daemon-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const win: Host = { name: "win", ssh: "win", os: "windows" };
const lin: Host = { name: "lin", ssh: "lin", os: "linux" };
const cfg = { hosts: { win, lin } };
const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const ok = (stdout = "", code = 0): ExecResult => ({ host: "win", ok: code === 0, code, stdout, stderr: "" });
const BIG = "18446744073709551615";

/** Every op a script carries, decoded from its base64 literals. */
const decoded = (script: string) => [...script.matchAll(/ConvertFrom-FleetB64 '([A-Za-z0-9+/=]+)'/g)]
  .map((m) => Buffer.from(m[1]!, "base64").toString("utf8"));
/** What a script runs after the shared prelude (the prelude only defines functions). */
const PRELUDE = cuDaemonScript("status").replace(/\nWrite-FleetCuDaemonStatus$/, "");
const body = (script: string) => {
  expect(script.startsWith(PRELUDE)).toBe(true);
  return script.slice(PRELUDE.length);
};
/** Positions of `marks` in `text`, each required to be present and in this order. */
function expectInOrder(text: string, marks: string[]) {
  const at = marks.map((m) => ({ m, i: text.indexOf(m) }));
  expect(at.filter((a) => a.i < 0).map((a) => a.m)).toEqual([]);
  expect(at.map((a) => a.m)).toEqual(at.toSorted((a, b) => a.i - b.i).map((a) => a.m));
}

function release(dir: string, version: string, bytes: string, recorded = sha(bytes)) {
  const name = `winhand-${version}-x86_64-pc-windows-msvc.exe`;
  writeFileSync(join(dir, name), bytes);
  writeFileSync(join(dir, `${name}.sha256`), `${recorded}  ${name}\n`);
}

const fullStatus = {
  exe: true, version: { version: "0.1.0", protocol_version: 1, os: "windows", arch: "x86_64" },
  task: "Running", lastResult: 267009, token: true,
  ping: { kind: "pong", pid: 4100, session_id: 1, worker_pid: 4200, uptime_ms: 61_000, daemon_version: "0.1.0" },
  pingError: null,
};

describe("findCuDaemonRelease", () => {
  test("picks the highest version and checks its bytes against the recorded sha256", () => {
    const dir = mkdtempSync(join(tmp, "dist-"));
    release(dir, "0.1.0", "old");
    release(dir, "0.10.0", "newest");
    release(dir, "0.9.2", "middle");
    const r = findCuDaemonRelease(dir);
    expect(r.version).toBe("0.10.0");
    expect(r.sha256).toBe(sha("newest"));
  });

  test("refuses a release whose bytes do not match its .sha256 instead of falling back", () => {
    const dir = mkdtempSync(join(tmp, "dist-"));
    release(dir, "0.1.0", "good");
    release(dir, "0.2.0", "tcloud-armd", sha("original"));
    expect(() => findCuDaemonRelease(dir)).toThrow(/does not match its \.sha256/);
  });

  test("names the build script when nothing is built", () => {
    expect(() => findCuDaemonRelease(join(tmp, "missing"))).toThrow(/build-release\.sh/);
    expect(() => findCuDaemonRelease(mkdtempSync(join(tmp, "empty-")))).toThrow(/no winhand release exe/);
  });
});

describe("daemon scripts", () => {
  test("install checks trust, verifies the staged copy and its protocol, drains, then publishes", () => {
    const s = body(cuDaemonScript("install", { name: "winhand-upload-abc.exe", sha256: "ab".repeat(32) }));
    expectInOrder(s, [
      "if (Test-Path -LiteralPath $fcdDir) { Assert-FleetCuTrusted } else { New-FleetCuDaemonDir }",
      "Copy-Item -LiteralPath $src -Destination $stage",
      "Get-FileHash -Algorithm SHA256 -LiteralPath $stage",
      "$problem = Get-FleetCuProtocolProblem $stage",
      "Stop-FleetCuDaemon $stage",
      "[IO.File]::Replace($stage, $fcdExe, [NullString]::Value)",
      "& $fcdExe install-task",
    ]);
    expect(s).not.toContain("Get-FileHash -Algorithm SHA256 -LiteralPath $src");
    // The staged copy is run (protocol probe, drain client), so it must end in .exe.
    expect(s).toContain("$stage = Join-Path $fcdDir ('winhand.' + [guid]::NewGuid().ToString('N') + '.exe')");
    expect(s).not.toContain(".new");
    expect(s).toContain(`--port ${CU_DAEMON.port}`);
    expect(() => cuDaemonScript("install")).toThrow(/uploaded exe/);
  });

  test("ProgramData is created with its final descriptor and an existing path is only ever checked", () => {
    const s = cuDaemonScript("install", { name: "u.exe", sha256: "ab".repeat(32) });
    expect(s).toContain("$fcdDir = Join-Path $env:ProgramData 'winhand'");
    expect(s).toContain("$fcdTok = Join-Path $fcdDir 'daemon.token'");
    // Windows PowerShell has the Framework overload; PowerShell 7 the ACL extension.
    expect(s).toContain("if ($PSVersionTable.PSEdition -eq 'Core') { [void][IO.FileSystemAclExtensions]::CreateDirectory($sec, $fcdDir) }");
    expect(s).toContain("else { [void][IO.Directory]::CreateDirectory($fcdDir, $sec) }");
    expect(s).toContain("$sec.SetOwner((New-Object System.Security.Principal.SecurityIdentifier($fcdAdmins)))");
    expect(s).toContain("$sec.SetAccessRuleProtection($true, $false)");
    // Nothing anywhere repairs an existing path's owner or permissions.
    expect(s).not.toContain("icacls");
    expect(s).not.toContain("Set-Acl");
    // The checks: reparse point, owner, and write access for anyone else.
    expect(s).toContain("if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)");
    expect(s).toContain("if ($owner -ne $fcdAdmins -and $owner -ne $fcdSystem)");
    expect(s).toContain("[int]$rule.FileSystemRights -band $fcdWriteRights");
  });

  test("nothing in the install directory runs before the trust check, on any maintenance path", () => {
    const scripts = [cuDaemonScript("restart"), cuDaemonScript("remove"), cuDaemonCallScript(`{"method":"ping"}`, 1000, false),
      cuWinCallScript(`{"method":"ping"}`, { deadlineMs: 1000, wantBody: false })];
    for (const s of scripts) {
      const b = body(s);
      const trusted = b.indexOf("Assert-FleetCuTrusted");
      expect(trusted).toBeGreaterThan(-1);
      for (const run of ["& $fcdExe", "Invoke-FleetCuDaemon", "Stop-FleetCuDaemon", "Get-FleetCuProtocolProblem", "Start-FleetCuDaemon"]) {
        const i = b.indexOf(run);
        if (i >= 0) expect(i).toBeGreaterThan(trusted);
      }
    }
    // Status reports an untrusted install without running anything in it.
    expectInOrder(PRELUDE.slice(PRELUDE.indexOf("function Get-FleetCuDaemonStatus")), ["if ($s.untrusted) { return $s }", "(& $fcdExe version --json)"]);
  });

  test("stop drains with a protocol-3 client, never force-kills, and fails when the drain fails", () => {
    const stop = PRELUDE.slice(PRELUDE.indexOf("function Stop-FleetCuDaemon"), PRELUDE.indexOf("function Start-FleetCuDaemon"));
    expectInOrder(stop, [
      "$problem = Get-FleetCuProtocolProblem $client",
      `Invoke-FleetCuDaemon '{"method":"shutdown"}' 15000 '' $client`,
      "if ($r.code -ne 0) { Exit-FleetCu",
      "while ($sw.ElapsedMilliseconds -lt 10000 -and (Get-FleetCuDaemonProcs).Count -gt 0)",
      "if ($left) { Exit-FleetCu",
      "Stop-ScheduledTask",
    ]);
    expect(PRELUDE).toContain(`if ([string]$v.protocol_version -ne '3')`);
    expect(PRELUDE).not.toContain("Stop-Process");
    expect(body(cuDaemonScript("restart"))).toContain("Stop-FleetCuDaemon $fcdExe");
    const remove = cuDaemonScript("remove");
    expect(remove).toContain("Remove-Item -LiteralPath $fcdDir -Recurse -Force -ErrorAction Stop");
    expect(remove).not.toMatch(/Remove-Item[^\n]*SilentlyContinue[^\n]*\$fcd(Exe|Tok|Dir)/);
  });

  test("the startup wait is bounded by elapsed time, each ping's deadline included", () => {
    const s = cuDaemonScript("restart");
    expect(s).toContain("$sw = [Diagnostics.Stopwatch]::StartNew()");
    expect(s).toContain("Invoke-FleetCuDaemon '{\"method\":\"ping\"}' ([Math]::Min(1500, $left)) ''");
    expect(s).toContain("Start-FleetCuDaemon 10000");
  });

  test("a raw call ships the RequestOp base64-encoded, so no PowerShell quote can break out", () => {
    const op = `{"method":"find","hwnd":${BIG},"name":"it’s ‘quoted’ and 'plain'"}`;
    const s = cuDaemonCallScript(op, 5000, false);
    expect(s).not.toContain("quoted");
    expect(decoded(s)).toEqual([op]);
    expect(s).toContain(`$lines = @($op | & $exe @a 2>&1)`);
    expect(s).not.toContain("__FLEET_B64__");
    expect(cuDaemonCallScript(`{"method":"capture"}`, 5000, true)).toContain("__FLEET_B64__body");
    // PowerShell 5.1 would pipe a non-ASCII filter to the client as '?' without this.
    expect(s.indexOf("$OutputEncoding = New-Object System.Text.UTF8Encoding($false)")).toBeLessThan(s.indexOf("$op | & $exe"));
  });

  test("restart refuses a host without the task, remove unregisters it", () => {
    expect(cuDaemonScript("restart")).toContain("the daemon is not installed");
    expect(cuDaemonScript("remove")).toContain("Unregister-ScheduledTask -InputObject $task -Confirm:$false");
  });
});

describe("status parsing", () => {
  test("reads a full status line and describes it", () => {
    const s = parseCuDaemonStatus(`noise\n__FLEET_CUD__${JSON.stringify(fullStatus)}\n`)!;
    expect(s.ping?.worker_pid).toBe(4200);
    expect(describeCuDaemonStatus(s)).toBe("v0.1.0, task Running, answering (pid 4100, session 1, worker 4200, up 61s)");
    const elevated = parseCuDaemonStatus(`__FLEET_CUD__${JSON.stringify({ ...fullStatus, ping: { ...fullStatus.ping, integrity_level: "high" } })}`)!;
    expect(describeCuDaemonStatus(elevated)).toContain("integrity high)");
  });

  test("keeps the readable parts when one part is malformed or missing", () => {
    const s = parseCuDaemonStatus(`__FLEET_CUD__${JSON.stringify({
      ...fullStatus, ping: { pid: "x" }, task: null, lastResult: 2147942402, pingError: "exit 1: failed to connect",
    })}`)!;
    expect(s.ping).toBeNull();
    expect(describeCuDaemonStatus(s)).toBe("v0.1.0, task missing, not answering: exit 1: failed to connect, last task result 0x80070002");
    expect(describeCuDaemonStatus(parseCuDaemonStatus(`__FLEET_CUD__${JSON.stringify({ exe: false, token: false })}`)!))
      .toBe("not installed");
  });

  test("an untrusted install is named, and an untrusted one is not reported as not answering", () => {
    const s = parseCuDaemonStatus(`__FLEET_CUD__${JSON.stringify({
      ...fullStatus, version: null, ping: null, pingError: null,
      untrusted: String.raw`C:\ProgramData\winhand is owned by S-1-5-21-1-1001, not Administrators or SYSTEM`,
    })}`)!;
    expect(describeCuDaemonStatus(s)).toBe("v?, task Running, "
      + String.raw`untrusted install, not run: C:\ProgramData\winhand is owned by S-1-5-21-1-1001, not Administrators or SYSTEM`);
  });

  test("no status line or broken JSON reads as no status", () => {
    expect(parseCuDaemonStatus("nothing here")).toBeUndefined();
    expect(parseCuDaemonStatus("__FLEET_CUD__{not json")).toBeUndefined();
    expect(parseCuDaemonStatus(`__FLEET_CUD__${JSON.stringify({ exe: "yes" })}`)).toBeUndefined();
  });
});

describe("cuDaemon", () => {
  test("refuses non-Windows hosts and --exe outside install", async () => {
    expect(cuDaemon(cfg, "lin", "status")).rejects.toThrow(/runs on Windows hosts; lin is not/);
    expect(cuDaemon(cfg, "win", "status", { exe: "/tmp/x.exe" })).rejects.toThrow(/--exe applies only/);
  });

  test("install uploads under a fresh checksum-tagged name and stops when the copy fails", async () => {
    const exe = join(tmp, "local.exe");
    writeFileSync(exe, "exe-bytes");
    const copied: string[] = [];
    let execs = 0;
    const failing = await cuDaemon(cfg, "win", "install", { exe }, {
      scp: async (_h, _l, remote) => { copied.push(String(remote)); return { host: "win", ok: false, code: 1, stdout: "", stderr: "Permission denied" }; },
      exec: async () => { execs++; return ok(); },
    });
    await cuDaemon(cfg, "win", "install", { exe }, {
      scp: async (_h, _l, remote) => { copied.push(String(remote)); return { host: "win", ok: false, code: 1, stdout: "", stderr: "x" }; },
    });
    const prefix = `winhand-upload-${sha("exe-bytes").slice(0, 12)}-`;
    expect(copied.every((c) => c.startsWith(prefix) && /-[0-9a-f]{8}\.exe$/.test(c))).toBe(true);
    expect(copied[0]).not.toBe(copied[1]);
    expect(execs).toBe(0);
    expect(failing[0]!.result.ok).toBe(false);
    expect(failing[0]!.result.stderr).toContain("Permission denied");

    let script = "";
    const done = await cuDaemon(cfg, "win", "install", { exe }, {
      scp: async () => ok(),
      exec: async (_h, cmd) => { script = cmd; return ok(`__FLEET_CUD__${JSON.stringify(fullStatus)}`); },
    });
    expect(script).toContain(`'${sha("exe-bytes")}'`);
    expect(done[0]!.status?.task).toBe("Running");
  });
});

describe("cuDaemonCall", () => {
  test("validates the RequestOp before contacting the host and keeps the parse error as cause", async () => {
    let calls = 0;
    const exec = async () => { calls++; return ok(); };
    const bad = await cuDaemonCall(cfg, "win", "{nope", {}, { exec }).catch((e: Error) => e);
    expect(bad).toBeInstanceOf(Error);
    expect((bad as Error).cause).toBeInstanceOf(SyntaxError);
    expect(cuDaemonCall(cfg, "win", `{"op":"ping"}`, {}, { exec })).rejects.toThrow(/"method"/);
    expect(calls).toBe(0);
  });

  test("forwards the original JSON, so a 64-bit hwnd keeps every digit", async () => {
    const op = `{"method":"observe", "hwnd": ${BIG}}`;
    let script = "";
    await cuDaemonCall(cfg, "win", op, {}, { exec: async (_h, cmd) => { script = cmd; return ok(); } });
    expect(decoded(script)).toEqual([op]);
  });

  test("returns the parsed reply, the inline body, and the client's exit code", async () => {
    const reply = { id: 1, ok: true, elapsed_ms: 31, result: { kind: "capture", bytes: 4 } };
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
    const stdout = [JSON.stringify(reply), "__FLEET_B64__body", Buffer.from(png).toString("base64"), "__FLEET_B64END__"].join("\n");
    const r = await cuDaemonCall(cfg, "win", `{"method":"capture","hwnd":1}`, { wantBody: true }, { exec: async () => ok(stdout) });
    expect(r.reply).toEqual(reply);
    expect(Array.from(r.body!)).toEqual(Array.from(png));
    expect(r.result.stdout).not.toContain("__FLEET_B64__");

    const timedOut = await cuDaemonCall(cfg, "win", `{"method":"ping"}`, {}, {
      exec: async () => ({ host: "win", ok: false, code: 4, stdout: "", stderr: "winhand: deadline" }),
    });
    expect(timedOut.result.code).toBe(4);
    expect(timedOut.reply).toBeUndefined();
  });
});

describe("winhand requests", () => {
  test("TARGET maps to hwnd, process, or title", () => {
    expect(cuWinTarget("1311204")).toEqual({ hwnd: "1311204" });
    expect(cuWinTarget("ThrottleStop.EXE")).toEqual({ window: { process: "ThrottleStop.EXE" } });
    expect(cuWinTarget("notepad")).toEqual({ window: { title: "notepad" } });
    expect(cuWinTarget(" Turbo Power ")).toEqual({ window: { title: "Turbo Power" } });
    expect(() => cuWinTarget("  ")).toThrow(/TARGET/);
  });

  test("an hwnd beyond 2^53 reaches the op with every digit", () => {
    const op = cuWinOp("observe", cuWinTarget(BIG), { filter: "it’s" });
    expect(op).toBe(`{"method":"observe","hwnd":${BIG},"filter":"it’s"}`);
    expect(numText((parseJsonExact(op) as { hwnd: unknown }).hwnd)).toBe(BIG);
    expect(cuWinOp("windows", undefined)).toBe(`{"method":"windows"}`);
    expect(JSON.parse(cuWinOp("act", cuWinTarget("Notes.exe"), { target: cuWinElementTarget({ label: "OK", role: "button" }) })))
      .toEqual({ method: "act", window: { process: "Notes.exe" }, target: { by: "locator", role: "button", name: "OK" } });
    expect(cuWinElementTarget({ element: "s0000002a:7" })).toEqual({ by: "token", token: "s0000002a:7" });
    expect(() => cuWinElementTarget({ element: "s1:1", label: "OK" })).toThrow(/not both/);
    expect(() => cuWinElementTarget({})).toThrow(/needs --label, --role, or --element/);
  });

  test("batch passes daemon steps through as written and names the TARGET as default window", () => {
    const steps = `[{"step":"focus_window","hwnd":${BIG}},{"step":"act","target":{"by":"locator","name":"‘Save’"},"kind":{"action":"invoke"}},`
      + `{"step":"wait","condition":{"kind":"stable"}}]`;
    const op = cuWinBatchOp(steps, cuWinTarget("Notepad"));
    expect(op).toBe(`{"method":"batch","window":{"title":"Notepad"},"steps":${steps}}`);
    expect(cuWinBatchOp(`[{"step":"launch","path":"notepad.exe"}]`, undefined)).toBe(`{"method":"batch","steps":[{"step":"launch","path":"notepad.exe"}]}`);
    expect(() => cuWinBatchOp(`[{"tool":"click","element":{"label":"OK"}}]`, undefined)).toThrow(/step 1 needs "step".*not Cua tool steps/);
    expect(() => cuWinBatchOp(`[{"step":"capture"}]`, undefined)).toThrow(/step 1/);
    expect(() => cuWinBatchOp(JSON.stringify(Array(65).fill({ step: "observe" })), undefined)).toThrow(/1 to 64/);
    expect(() => cuWinBatchOp("{nope", undefined)).toThrow(/JSON array of daemon steps/);
  });

  test("the call script checks protocol 3 before any op goes out and resends only a request never written", () => {
    const op = cuWinOp("act", cuWinTarget("Notes"), { kind: { action: "set_value", value: "it’s" } });
    const s = cuWinCallScript(op, { deadlineMs: 10_000, wantBody: false, need: "0.3.1" });
    expect(decoded(s)).toEqual([op]);
    const sends = [...s.matchAll(/\$r = Invoke-FleetCuDaemon \$fcdOp 10000 \$fcdBody/g)].map((m) => m.index!);
    expect(sends).toHaveLength(2);
    const protocol = s.indexOf("[string]$fcdVer.protocol_version -ne '3'");
    const version = s.indexOf("($fcdVer.version -as [version]) -lt [version]'0.3.1'");
    expect(protocol).toBeGreaterThan(-1);
    expect(version).toBeGreaterThan(-1);
    expect(protocol).toBeLessThan(sends[0]!);
    expect(version).toBeLessThan(sends[0]!);
    // The resend sits behind exit 5 (not written) alone; "outcome unknown" (exit 1) is never resent.
    expect(s.slice(sends[0]!, sends[1]!)).toContain("if ($r.code -eq 5) {");
    expect(s.slice(sends[0]!, sends[1]!)).toContain("Start-FleetCuDaemon 10000");
    expect(cuWinCallScript(op, { deadlineMs: 1, wantBody: false })).not.toContain("$fcdVer.version -ne");
    expect(() => cuWinCallScript(op, { deadlineMs: 1, wantBody: false, need: "1'; rm" })).toThrow(/bad release version/);
  });

  test("the task is checked against exactly what install-task registers before it is ever started", () => {
    const problem = PRELUDE.slice(PRELUDE.indexOf("function Get-FleetCuTaskProblem"), PRELUDE.indexOf("function Start-FleetCuDaemon"));
    // Same action string the daemon's task XML renders: conhost --headless "<exe>" serve --port P --token-file "<token>".
    expect(problem).toContain(`$want = '--headless "' + $fcdExe + '" serve --port ${CU_DAEMON.port} --token-file "' + $fcdTok + '"'`);
    expect(problem).toContain("if ([string]$acts[0].Arguments -ne $want)");
    expect(problem).toContain(String.raw`if ($cmd -ne '%SystemRoot%\System32\conhost.exe' -and $cmd -ne (Join-Path $env:SystemRoot 'System32\conhost.exe'))`);
    expect(problem).toContain("$acts.Count -ne 1 -or $acts[0].CimClass.CimClassName -ne 'MSFT_TaskExecAction'");
    expect(problem).toContain("if ([string]$p.LogonType -ne 'Interactive')");
    expect(problem).toContain("if ([string]$p.RunLevel -ne 'Highest')");
    expect(problem).toContain("$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name");
    const start = PRELUDE.slice(PRELUDE.indexOf("function Start-FleetCuDaemon"));
    expectInOrder(start, ["$task = Get-FleetCuVerifiedTask", "if (-not $task) { Exit-FleetCu", "Start-ScheduledTask"]);
  });

  test("a shot's frame is kept per host and hwnd for later pixel clicks", () => {
    const file = join(mkdtempSync(join(tmp, "shots-")), "nested", "shots.json");
    const frame = cuWinCaptureFrame({ kind: "capture", hwnd: 4242, physical_rect: { x: -1080, y: -476, width: 800, height: 600 } })!;
    expect(frame).toEqual({ x: -1080, y: -476, width: 800, height: 600 });
    expect(cuWinCaptureFrame({ kind: "capture", hwnd: null })).toBeUndefined();
    expect(loadCuWinShot("main", "4242", file)).toBeUndefined();
    saveCuWinShot("main", "4242", frame, file, 1);
    saveCuWinShot("main", "4242", { ...frame, width: 801 }, file, 2);
    saveCuWinShot("other", "4242", { ...frame, x: 0 }, file, 3);
    expect(loadCuWinShot("main", "4242", file)).toEqual({ ...frame, width: 801 });
    expect(loadCuWinShot("other", "4242", file)?.x).toBe(0);
    expect(loadCuWinShot("main", "4243", file)).toBeUndefined();
    writeFileSync(file, "{broken");
    expect(loadCuWinShot("main", "4242", file)).toBeUndefined();
  });
});

describe("cuWinCall", () => {
  const reply = `{"id":1,"ok":true,"elapsed_ms":12,"result":{"kind":"act","tier_used":"tier1_uia_invoke","refound":false,"detail":"invoked"}}`;
  const rel = { path: join(tmp, "rel.exe"), sha256: "cd".repeat(32), version: "0.2.0" };

  test("a reply on the first try installs nothing", async () => {
    let execs = 0;
    const r = await cuWinCall(cfg, "win", `{"method":"ping"}`, {}, {
      need: () => "0.2.0", release: () => { throw new Error("no release lookup expected"); },
      exec: async () => { execs++; return ok(reply); },
    });
    expect(execs).toBe(1);
    expect(r.raw).toBe(reply);
    expect(r.reply?.result?.kind).toBe("act");
    expect(r.installed).toBeUndefined();
  });

  test("an install marker installs the local release once and resends", async () => {
    const scripts: string[] = [];
    const copied: string[] = [];
    let calls = 0;
    const r = await cuWinCall(cfg, "win", `{"method":"windows"}`, {}, {
      need: () => "0.2.0", release: () => rel,
      scp: async (_h, _l, remote) => { copied.push(String(remote)); return ok(); },
      exec: async (_h, cmd) => {
        scripts.push(cmd);
        if (cmd.includes("install-task")) return ok(`__FLEET_CUD__${JSON.stringify({ ...fullStatus, version: { version: rel.version, protocol_version: 3 } })}`);
        return ok(calls++ === 0 ? "__FLEET_CUD_INSTALL__the host has 0.1.0, the local release is 0.2.0" : reply);
      },
    });
    expect(copied).toHaveLength(1);
    expect(scripts.filter((s) => s.includes("install-task"))).toHaveLength(1);
    expect(r.installed).toEqual({ version: "0.2.0", reason: "the host has 0.1.0, the local release is 0.2.0" });
    expect(r.reply?.ok).toBe(true);
  });

  test("a second install marker or a failed install is an error, never a loop", async () => {
    const marker = ok("__FLEET_CUD_INSTALL__its scheduled task is missing");
    await expect(cuWinCall(cfg, "win", `{"method":"ping"}`, {}, {
      need: () => undefined, release: () => rel, scp: async () => ok(),
      exec: async (_h, cmd) => (cmd.includes("install-task") ? ok() : marker),
    })).rejects.toThrow(/installed 0.2.0, but the host still reports: its scheduled task is missing/);
    await expect(cuWinCall(cfg, "win", `{"method":"ping"}`, {}, {
      need: () => undefined, release: () => { throw new Error("no winhand release exe"); }, exec: async () => marker,
    })).rejects.toThrow(/its scheduled task is missing, and there is no release to install/);
  });
});

describe("winhand output", () => {
  test("an empty observe and a launch say what was found", () => {
    const observe = formatCuWinReply({ ok: true, result: { kind: "observe", title: "App", hwnd: 7, total_nodes: 5, compact_text: "" } }, "observe");
    expect(observe.out.join("\n")).toContain("no matching element");
    const steps = [{ index: 0, ok: true, kind: "launch", result: { kind: "launch", new_window: false } }];
    expect(formatCuWinReply({ ok: true, result: { kind: "batch", total: 1, completed: 1, steps } }, "batch").out[1]).toContain("no new window seen");
    const launch = { kind: "launch", new_window: false, hwnd: 42, title: "Unrelated" };
    const batch = { kind: "batch", steps: [{ index: 0, ok: true, kind: "launch", result: launch }] };
    expect(formatCuWinReply({ ok: true, result: batch }, "batch").out[1]).toMatch(/not verified.*hwnd 42/);
  });

  test("observe prints the header and the daemon's compact_text", () => {
    const env = parseJsonExact(`{"id":1,"ok":true,"elapsed_ms":408,"result":{"kind":"observe","hwnd":${BIG},"epoch":3,"title":"ThrottleStop",`
      + `"truncated":false,"total_nodes":124,"strategy":"uia","compact_text":"s3:1 Button \\"TPL\\"\\ns3:2 Button \\"Options\\"\\n",`
      + `"other_matches":[{"hwnd":77,"title":"ThrottleStop - TPL"}]}}`) as Parameters<typeof formatCuWinReply>[0];
    expect(formatCuWinReply(env, "elements")).toEqual({
      out: [`"ThrottleStop" · hwnd ${BIG} · 124 node(s) · 408 ms`, `s3:1 Button "TPL"\ns3:2 Button "Options"`],
      err: [`▲ the selector also matched: 77 "ThrottleStop - TPL"`],
    });
  });

  test("an act is one line; an error carries its hint and candidates", () => {
    expect(formatCuWinReply({ ok: true, elapsed_ms: 191, result: { kind: "act", tier_used: "tier1_uia_invoke", refound: true, detail: "invoked" } },
      `invoke "TPL"`).out).toEqual([`● invoke "TPL" · tier1_uia_invoke (refound) · invoked · 191 ms`]);
    expect(formatCuWinReply({ ok: false, elapsed_ms: 5, error: {
      code: "not_found", message: "no element named \"Turbo\"", hint: "re-observe the window", candidates: ["Turbo Power", "Turbo Boost"],
    } }, `invoke "Turbo"`)).toEqual({ out: [], err: [
      `✗ invoke "Turbo"`, `  ✗ not_found: no element named "Turbo"`, "  ▲ re-observe the window", `    candidates: "Turbo Power", "Turbo Boost"`,
    ] });
  });

  test("a batch lists each step with its result or error", () => {
    const lines = formatCuWinReply({ ok: true, elapsed_ms: 900, result: { kind: "batch", completed: 2, total: 3, failed_step: 2, steps: [
      { index: 0, ok: true, kind: "launch", result: { kind: "launch", hwnd: 4242, title: "Untitled - Notepad" } },
      { index: 1, ok: true, kind: "wait", result: { kind: "wait_change", satisfied: true, events_seen: 3, wake_reason: "stable" } },
      { index: 2, ok: false, kind: "act", error: { code: "uipi_blocked", message: "blocked", hint: "notepad.exe runs as administrator" } },
    ] } }, "batch");
    expect(lines.out).toEqual([
      "✗ batch · 2/3 step(s) · 900 ms",
      `  1. launch: ok · hwnd 4242 "Untitled - Notepad"`,
      "  2. wait: ok · satisfied stable · 3 event(s)",
      "  3. act: failed",
    ]);
    expect(lines.err).toEqual(["     ✗ uipi_blocked: blocked", "     ▲ notepad.exe runs as administrator"]);
  });
});

describe("Windows PowerShell scripts", () => {
  const pscheck = Bun.which("pscheck");
  test.skipIf(!pscheck)("every generated daemon script parses under Windows PowerShell 5.1", async () => {
    const dir = mkdtempSync(join(tmp, "ps-"));
    const op = cuWinOp("act", cuWinTarget(BIG), { kind: { action: "type_text", text: "it’s 'x' \"y\" $z `w" } });
    const scripts: Record<string, string> = {
      "status.ps1": cuDaemonScript("status"),
      "install.ps1": cuDaemonScript("install", { name: "winhand-upload-abc-0123abcd.exe", sha256: "ab".repeat(32) }),
      "restart.ps1": cuDaemonScript("restart"),
      "remove.ps1": cuDaemonScript("remove"),
      "call.ps1": cuDaemonCallScript(op, 5000, false),
      "call-body.ps1": cuDaemonCallScript(`{"method":"capture"}`, 5000, true),
      "win-call.ps1": cuWinCallScript(op, { deadlineMs: 10_000, wantBody: false, need: "0.3.1" }),
      "win-call-body.ps1": cuWinCallScript(`{"method":"capture","hwnd":1}`, { deadlineMs: 15_000, wantBody: true }),
      "auto-install.ps1": cuDaemonScript("install", { name: "auto.exe", sha256: "ab".repeat(32), autoVersion: "0.3.4" }),
      "guarded.ps1": cuWinCallScript(`{"method":"act","foreground_fallback":true,"kind":{"action":"set_value","value":"x"}}`, { deadlineMs: 10000, wantBody: false }),
    };
    const files = Object.entries(scripts).map(([name, body]) => { const p = join(dir, name); writeFileSync(p, body); return p; });
    const proc = Bun.spawn([pscheck!, ...files], { stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect({ code, out, err }).toMatchObject({ code: 0 });
  });
});

describe("fleet cu on a winhand host (CLI)", () => {
  const cli = join(import.meta.dir, "../src/cli.ts");
  async function runCli(args: string[], env: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number; sshCalled: boolean }> {
    const root = mkdtempSync(join(tmp, "cli-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    const marker = join(root, "ssh-called");
    for (const tool of ["ssh", "scp"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
      chmodSync(join(bin, tool), 0o755);
    }
    const config = join(root, "fleet.config.json");
    writeFileSync(config, JSON.stringify({ hosts: { box: { ssh: "fake-box", os: "windows", cuBackend: "winhand" },
      other: { ssh: "other", os: "windows" } } }));
    const proc = Bun.spawn(["bun", cli, ...args], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, FLEET_CONFIG: config, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, FLEET_WINHAND_DIST: join(root, "none"),
        FLEET_WINHAND_SHOTS: join(root, "shots.json"), ...env },
      stdout: "pipe", stderr: "pipe", stdin: "ignore",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    let sshCalled = true;
    try { readFileSync(marker); } catch { sshCalled = false; }
    return { stdout, stderr, code, sshCalled };
  }

  test("verbs the daemon cannot do refuse in one line before any ssh", async () => {
    for (const args of [["regions", "Notes"], ["verify", "Notes", "--label", "OK"], ["right-click", "Notes", "--label", "OK"],
      ["elements", "Notes", "--diff"], ["set", "Notes", "--value-file", "/tmp/x", "--label", "P"],
      ["get_window_state", "{}"]]) {
      const r = await runCli(["cu", "box", ...args]);
      expect({ args, code: r.code, sshCalled: r.sshCalled }).toEqual({ args, code: 1, sshCalled: false });
      expect(r.stderr.trim().split("\n")).toHaveLength(1);
      expect(r.stderr).toContain("not supported on winhand; use cuBackend cua");
    }
  });

  test("flags that do not apply are refused before any ssh, daemon included", async () => {
    const click = await runCli(["cu", "box", "click", "Notes", "--label", "OK", "--region", "x"]);
    expect(click.stderr).toContain("--region does not apply to click on winhand");
    const daemon = await runCli(["cu", "box", "daemon", "remove", "--grid"]);
    expect(daemon.stderr).toContain("--grid does not apply to daemon");
    // A flag written with its default value is still a flag.
    const count = await runCli(["cu", "box", "daemon", "remove", "--count", "1"]);
    expect(count.stderr).toContain("--count does not apply to daemon");
    expect([click.code, daemon.code, count.code, click.sshCalled, daemon.sshCalled, count.sshCalled]).toEqual([1, 1, 1, false, false, false]);
  });

  test("unconsumed options cannot become typed text or other operands", async () => {
    for (const args of [["type", "Notes", "--gone"], ["open", "Notes", "--typo"],
      ["type", "Notes", "x", "--no-open"], ["key", "Notes", "-z"], ["windows", "--wait"]]) {
      const r = await runCli(["cu", "box", ...args]);
      expect(r).toMatchObject({ code: 1, sshCalled: false });
      expect(r.stderr).toContain("does not apply");
    }
  });

  test("a mixed selector cannot fall through to the Cua installer", async () => {
    for (const sel of ["box,other", "other,box", "@windows"]) {
      const r = await runCli(["cu", sel, "install"]);
      expect(r).toMatchObject({ code: 1, sshCalled: false });
      expect(r.stderr).toContain("mixed cuBackend");
    }
  });

  test("a pixel click needs the hwnd of a stored shot, before any ssh", async () => {
    const byTitle = await runCli(["cu", "box", "click", "Notes", "10", "20"]);
    expect(byTitle.stderr).toContain("a pixel click names the hwnd that shot-window printed: fleet cu box click <HWND> 10 20");
    const noShot = await runCli(["cu", "box", "click", "4242", "10", "20"]);
    expect(noShot.stderr).toContain("no shot-window image of hwnd 4242 on box to read X Y from; take one first: fleet cu box shot-window 4242");
    // A shot of the same hwnd on another host does not count.
    const shots = join(mkdtempSync(join(tmp, "shots-")), "shots.json");
    saveCuWinShot("elsewhere", "4242", { x: 0, y: 0, width: 10, height: 10 }, shots);
    const otherHost = await runCli(["cu", "box", "click", "4242", "10", "20"], { FLEET_WINHAND_SHOTS: shots });
    expect(otherHost.stderr).toContain("no shot-window image of hwnd 4242 on box");
    expect([byTitle, noShot, otherHost].map((r) => [r.code, r.sshCalled])).toEqual([[1, false], [1, false], [1, false]]);
  });
});
