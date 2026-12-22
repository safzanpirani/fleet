import { test, expect, describe, spyOn } from "bun:test";
import { followScript, jobLog, jobTail, killScript, listJobs, pruneJobs, removeScript, resolveJobRef, parseRows, newId, spawnJob, unixSpawnScript, waitJob, waitPoll } from "../src/jobs.ts";
import * as ssh from "../src/ssh.ts";
import type { FleetConfig, Host } from "../src/config.ts";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const host = (name: string, os: Host["os"]): Host => ({ name, ssh: name, os });
const cfg: FleetConfig = {
  hosts: { web: host("web", "linux"), winbox: host("winbox", "windows") },
  groups: { cloud: ["web", "winbox"] },
};

describe("resolveJobRef", () => {
  test("two-arg form: host + id", () => {
    const { host, id } = resolveJobRef(cfg, "web", "abc123-xy");
    expect(host.name).toBe("web");
    expect(id).toBe("abc123-xy");
  });

  test("collapsed host:id form", () => {
    const { host, id } = resolveJobRef(cfg, "web:abc123-xy");
    expect(host.name).toBe("web");
    expect(id).toBe("abc123-xy");
  });

  test("collapsed Daytona ref splits the job id at the last colon", () => {
    const { host, id } = resolveJobRef(cfg, "dt:sandbox-123:abc123-xy");
    expect(host).toMatchObject({ name: "dt:sandbox-123", ssh: "sandbox-123", transport: "daytona" });
    expect(id).toBe("abc123-xy");
  });

  test("a Daytona job address percent-encodes its host and resolves back to it", () => {
    const { host, id } = resolveJobRef(cfg, parseRows("dt:sandbox-123", "abc123-xy\texited\t0\t-\t-\tx")[0]!.address);
    expect(host).toMatchObject({ name: "dt:sandbox-123", transport: "daytona" });
    expect(id).toBe("abc123-xy");
  });

  test("label-prefixed id (contains hyphens) round-trips", () =>
    expect(resolveJobRef(cfg, "web:my-train-mr0g-rzgy").id).toBe("my-train-mr0g-rzgy"));

  test("missing id throws usage", () =>
    expect(() => resolveJobRef(cfg, "web")).toThrow(/usage:/));

  test("id outside [a-z0-9-] is rejected (path-injection guard)", () => {
    expect(() => resolveJobRef(cfg, "web", "../etc")).toThrow(/bad job id/);
    expect(() => resolveJobRef(cfg, "web", "a b")).toThrow(/bad job id/);
    expect(() => resolveJobRef(cfg, "web:$(whoami)")).toThrow(/bad job id/);
  });

  test("a selector that resolves to >1 host is rejected", () =>
    expect(() => resolveJobRef(cfg, "@cloud:abc")).toThrow(/exactly one host/));
});

describe("parseRows", () => {
  test("a starting row preserves the missing-PID state", () => {
    expect(parseRows("fixture", "startup\tstarting\t-\t-\t-\tcmd")[0])
      .toMatchObject({ status: "starting", pid: null, code: null });
  });

  test("parses a well-formed row", () => {
    const [r] = parseRows("web", "id1\trunning\t-\t4242\t1700000000\techo hi");
    expect(r).toEqual({
      host: "web", id: "id1", address: "fleet://web/job/id1", status: "running",
      code: null, pid: 4242, started: 1700000000, cmd: "echo hi",
    });
  });

  test("exited row carries the exit code; '-' fields become null", () => {
    const [r] = parseRows("web", "id2\texited\t0\t-\t-\tdone");
    expect(r!.status).toBe("exited");
    expect(r!.code).toBe(0);
    expect(r!.pid).toBeNull();
    expect(r!.started).toBeNull();
  });

  test("strips trailing CR (windows CRLF output)", () =>
    expect(parseRows("winbox", "id3\texited\t1\t100\t1700\tcmd\r")[0]!.cmd).toBe("cmd"));

  test("a command containing tabs is preserved (rejoined)", () =>
    expect(parseRows("web", "id4\trunning\t-\t1\t2\ta\tb\tc")[0]!.cmd).toBe("a\tb\tc"));

  test("blank lines are skipped", () =>
    expect(parseRows("web", "\nid5\trunning\t-\t1\t2\tx\n\n").length).toBe(1));

  test("an unrecognised status token degrades to 'dead', never garbage", () =>
    expect(parseRows("web", "id6\tWARNING: whatever\t-\t1\t2\tx")[0]!.status).toBe("dead"));

  test("non-numeric code/pid/started become null, not NaN", () => {
    const [r] = parseRows("web", "id7\texited\tabc\txyz\tnope\tx");
    expect(r!.code).toBeNull();
    expect(r!.pid).toBeNull();
    expect(r!.started).toBeNull();
  });
});

describe("newId", () => {
  test("bare id matches the safe charset and is time-sortable shape", () =>
    expect(newId()).toMatch(/^[a-z0-9]+-[a-z0-9]{4}$/));

  test("label is slugged onto the front, kept in the id charset", () => {
    expect(newId("My Train Run!")).toMatch(/^my-train-run-[a-z0-9]+-[a-z0-9]{4}$/);
    expect(newId("../../etc")).toMatch(/^etc-[a-z0-9]+-[a-z0-9]{4}$/);   // dangerous chars stripped
  });

  test("an all-junk label degrades to a bare id (never empty/unsafe)", () =>
    expect(newId("!!!")).toMatch(/^[a-z0-9]+-[a-z0-9]{4}$/));
});

describe("killScript", () => {
  test("Windows diagnostic delimits the pid variable before a colon", () => {
    const script = killScript(host("winbox", "windows"), "job-123");
    expect(script).toContain("pid $($jpid): it is not job job-123");
    expect(script).not.toContain("pid $jpid:");
  });
});

describe("Windows spawn", () => {
  test("the job task runs under a headless conhost, so Windows Terminal opens no window", async () => {
    const scripts: string[] = [];
    const [r] = await spawnJob(cfg, "winbox", "Get-Date", {}, {
      newId: () => "job-1",
      exec: async (h, script) => { scripts.push(script); return { host: h.name, ok: true, code: 0, stdout: "OK job-1 42\n", stderr: "" }; },
    });
    expect(r).toMatchObject({ ok: true, pid: 42 });
    expect(scripts[0]).toContain(`$action = ${ssh.psHiddenTaskAction("$psexe", "$arg")}`);
  });

  test("the runner gives Python tools a UTF-8 console unless the job chose an encoding", async () => {
    const scripts: string[] = [];
    await spawnJob(cfg, "winbox", "hf download x", {}, {
      newId: () => "job-2",
      exec: async (h, script) => { scripts.push(script); return { host: h.name, ok: true, code: 0, stdout: "OK job-2 42\n", stderr: "" }; },
    });
    const runnerB64 = scripts[0]!.match(/run\.ps1", \[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)/)?.[1];
    const runner = Buffer.from(runnerB64!, "base64").toString("utf8");
    expect(runner).toContain("if (-not $env:PYTHONUTF8) { $env:PYTHONUTF8 = '1' }");
    expect(runner).toContain("if (-not $env:PYTHONIOENCODING) { $env:PYTHONIOENCODING = 'utf-8' }");
    expect(runner.indexOf("PYTHONUTF8")).toBeLessThan(runner.indexOf("cmd.ps1"));
  });
});

async function runBash(script: string, home: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bash"], {
    env: { ...process.env, HOME: home },
    stdin: new TextEncoder().encode(script),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe("job log and tail", () => {
  test("an existing POSIX job with no output returns an empty result", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-empty-"));
    const id = "empty-job";
    mkdirSync(join(home, ".fleet", "jobs", id), { recursive: true });
    const execSpy = spyOn(ssh, "exec").mockImplementation(async (remoteHost, script) => {
      const result = await runBash(script, home);
      return { host: remoteHost.name, ok: result.code === 0, ...result };
    });
    try {
      expect(await jobLog(cfg, "web", id)).toEqual({ host: "web", output: "" });
      expect(await jobTail(cfg, "web", id, 10)).toEqual({ host: "web", output: "" });
    } finally {
      execSpy.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a missing POSIX job fails log and tail explicitly", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-missing-"));
    const execSpy = spyOn(ssh, "exec").mockImplementation(async (remoteHost, script) => {
      const result = await runBash(script, home);
      return { host: remoteHost.name, ok: result.code === 0, ...result };
    });
    try {
      await expect(jobLog(cfg, "web", "missing-job")).rejects.toThrow("fleet: no such job: missing-job");
      await expect(jobTail(cfg, "web", "missing-job", 10)).rejects.toThrow("fleet: no such job: missing-job");
    } finally {
      execSpy.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("Windows log and tail scripts fail a missing spool but allow a missing output file", async () => {
    const execSpy = spyOn(ssh, "exec").mockResolvedValue({
      host: "winbox", ok: true, code: 0, stdout: "", stderr: "",
    });
    try {
      await jobLog(cfg, "winbox", "windows-job");
      await jobTail(cfg, "winbox", "windows-job", 10);
      for (const call of execSpy.mock.calls) {
        const script = call[1];
        expect(script).toContain("Test-Path -LiteralPath $d -PathType Container");
        expect(script).toContain("fleet: no such job: windows-job");
        expect(script).toContain("exit 1");
        expect(script).toContain("Test-Path -LiteralPath $o -PathType Leaf");
      }
    } finally {
      execSpy.mockRestore();
    }
  });

  test("log and tail throw a useful fallback for every failed exec", async () => {
    const execSpy = spyOn(ssh, "exec").mockResolvedValue({
      host: "web", ok: false, code: 255, stdout: "", stderr: "",
    });
    try {
      await expect(jobLog(cfg, "web", "failed-job")).rejects.toThrow(
        "failed to read job failed-job output (exit 255)",
      );
      await expect(jobTail(cfg, "web", "failed-job", 10)).rejects.toThrow(
        "failed to tail job failed-job output (exit 255)",
      );
    } finally {
      execSpy.mockRestore();
    }
  });
});

describe("detached job lifecycle", () => {
  test("POSIX prune reports deletion errors instead of successful zero removals", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-prune-failed-"));
    const dir = join(home, ".fleet", "jobs", "failed-prune");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "exit"), "0\n");
    writeFileSync(join(dir, "out"), "finished\n");
    const execute = spyOn(ssh, "exec").mockImplementation(async (h, script) => {
      const r = await runBash(`rm() { printf 'fixture removal denied\\n' >&2; return 1; }\n` + script, home);
      return { host: h.name, ok: r.code === 0, ...r };
    });
    try {
      expect(await pruneJobs(cfg, "web")).toEqual([
        { host: "web", removed: 0, error: "fixture removal denied\n" },
      ]);
      expect(readFileSync(join(dir, "out"), "utf8")).toBe("finished\n");
    } finally {
      execute.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("Windows prune stops on removal errors before incrementing its count", async () => {
    const execute = spyOn(ssh, "exec").mockResolvedValue({
      host: "winbox", ok: false, code: 1, stdout: "", stderr: "fixture removal denied",
    });
    try {
      expect(await pruneJobs(cfg, "winbox")).toEqual([
        { host: "winbox", removed: 0, error: "fixture removal denied" },
      ]);
      expect(execute.mock.calls[0]![1]).toContain(
        "Remove-Item -Recurse -Force -LiteralPath $p -EA Stop\n  $n++",
      );
    } finally {
      execute.mockRestore();
    }
  });

  test("list and prune preserve a live macOS job spool", async () => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "fleet-job-live-prune-"));
    const local = host("local", "mac");
    const fixtureConfig: FleetConfig = { hosts: { local }, groups: {} };
    const dir = join(fixtureHome, ".fleet", "jobs", "live-job");
    const execSpy = spyOn(ssh, "exec").mockImplementation(async (h, script) => {
      const r = await runBash(script, fixtureHome);
      return { host: h.name, ok: r.code === 0, ...r };
    });
    try {
      const launch = await runBash(unixSpawnScript(local, "live-job",
        'for i in {1..100}; do [ -f "$HOME/release" ] && break; sleep 0.05; done'), fixtureHome);
      expect(launch.code, launch.stderr).toBe(0);
      expect(await listJobs(fixtureConfig, "local")).toMatchObject([{ id: "live-job", status: "running" }]);
      expect(await pruneJobs(fixtureConfig, "local", true)).toEqual([{ host: "local", removed: 0 }]);
      expect(await Bun.file(join(dir, "run")).exists()).toBe(true);
      expect(() => process.kill(Number(readFileSync(join(dir, "pid"), "utf8")), 0)).not.toThrow();
    } finally {
      execSpy.mockRestore();
      writeFileSync(join(fixtureHome, "release"), "");
      for (let i = 0; i < 200 && !Bun.file(join(dir, "exit")).size; i++) await Bun.sleep(10);
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  });

  test.each(["mac", "linux"] as const)("%s kill escalates against resistant descendants after their runner exits", async (os) => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "fleet-job-kill-tree-"));
    const local = host("local", os);
    const dir = join(fixtureHome, ".fleet", "jobs", "resistant-job");
    const unrelated = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    const pids: number[] = [];
    const running = async (pid: number) => {
      const ps = Bun.spawn(["ps", "-p", String(pid), "-o", "stat="], { stdout: "pipe", stderr: "ignore" });
      const state = (await new Response(ps.stdout).text()).trim();
      await ps.exited;
      return state !== "" && !state.includes("Z");
    };
    try {
      // nohup is available on both test platforms; exercise each kill branch
      // against the same real descendant tree without requiring setsid on macOS.
      const launch = await runBash(unixSpawnScript({ ...local, os: "mac" }, "resistant-job",
        'trap "" TERM\necho $$ > "$HOME/workload-pid"\nsleep 30 &\necho $! > "$HOME/leaf-pid"\nwait'), fixtureHome);
      expect(launch.code, launch.stderr).toBe(0);
      pids.push(Number(readFileSync(join(dir, "pid"), "utf8")));
      for (let i = 0; i < 100 && !Bun.file(join(fixtureHome, "leaf-pid")).size; i++) await Bun.sleep(10);
      pids.push(Number(readFileSync(join(fixtureHome, "workload-pid"), "utf8")),
        Number(readFileSync(join(fixtureHome, "leaf-pid"), "utf8")));
      const killed = await runBash(killScript(local, "resistant-job"), fixtureHome);
      expect(killed.code, killed.stderr).toBe(0);
      for (const pid of pids) expect(await running(pid)).toBe(false);
      // Preserve a runner exit record if TERM completed its immediate shell;
      // escalation still has to remove the resistant descendants.
      expect(["137", "143"]).toContain(readFileSync(join(dir, "exit"), "utf8").trim());
      expect(await running(unrelated.pid)).toBe(true);
    } finally {
      for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
      unrelated.kill();
      await unrelated.exited;
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  }, 15_000);

  test.each(["mac", "linux"] as const)("%s kill stops a loop before it starts its next child", async (os) => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "fleet-job-kill-loop-"));
    const local = host("local", os);
    const children = join(fixtureHome, "children");
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const pids = () => (Bun.file(children).size ? readFileSync(children, "utf8").trim().split("\n").map(Number) : []);
    try {
      // Each child the loop starts records its pid. A loop shell that outlives
      // its current child for a moment starts the next one, which nobody kills.
      const launch = await runBash(unixSpawnScript({ ...local, os: "mac" }, "loop-job",
        'while :; do sleep 30 & echo $! >> "$HOME/children"; wait $!; done'), fixtureHome);
      expect(launch.code, launch.stderr).toBe(0);
      for (let i = 0; i < 100 && !pids().length; i++) await Bun.sleep(10);
      const killed = await runBash(killScript(local, "loop-job"), fixtureHome);
      expect(killed.code, killed.stderr).toBe(0);
      // Real processes: give a surviving loop time to start the child it would leak.
      await Bun.sleep(200);
      expect(pids().filter(alive)).toEqual([]);
    } finally {
      for (const pid of pids()) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  }, 15_000);

  test("follow prints new output and ends when the job exits", async () => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "fleet-job-follow-"));
    const local = host("local", "mac");
    try {
      const launch = await runBash(unixSpawnScript(local, "follow-job",
        'echo one; echo two; until [ -f "$HOME/release" ]; do sleep 0.05; done; echo three'), fixtureHome);
      expect(launch.code, launch.stderr).toBe(0);
      const follow = runBash(followScript(local, "follow-job", 1), fixtureHome);
      // Real processes: let the follower reach tail -f before the job finishes.
      await Bun.sleep(1000);
      writeFileSync(join(fixtureHome, "release"), "");
      const followed = await follow;
      expect(followed.code, followed.stderr).toBe(0);
      expect(followed.stdout).toEndWith("three\n");
      expect(followed.stdout).not.toContain("one");
      // A finished job prints its tail and returns at once.
      expect((await runBash(followScript(local, "follow-job", 2), fixtureHome)).stdout).toBe("two\nthree\n");
    } finally {
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  }, 15_000);

  test("follow stops once its reader is gone, while the job still runs", async () => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "fleet-job-follow-gone-"));
    const local = host("local", "mac");
    const jobDir = join(fixtureHome, ".fleet", "jobs", "chatty-job");
    try {
      const launch = await runBash(unixSpawnScript(local, "chatty-job",
        'until [ -f "$HOME/release" ]; do echo tick; sleep 0.1; done'), fixtureHome);
      expect(launch.code, launch.stderr).toBe(0);
      writeFileSync(join(fixtureHome, "follow.sh"), followScript(local, "chatty-job", 1));
      // `head` stands in for an ssh session that hung up without a pty: no HUP
      // arrives, only a closed pipe.
      const follow = runBash('bash "$HOME/follow.sh" | head -n 1', fixtureHome);
      // Real processes: a deadline, not a wait. The old loop polled until the job ended.
      const ended = await Promise.race([follow.then(() => true), Bun.sleep(8000).then(() => false)]);
      expect(ended).toBe(true);
      expect(Bun.file(join(jobDir, "exit")).size).toBe(0);
    } finally {
      writeFileSync(join(fixtureHome, "release"), "");
      for (let i = 0; i < 200 && !Bun.file(join(jobDir, "exit")).size; i++) await Bun.sleep(10);
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  }, 15_000);

  test("rm removes only the named finished job and refuses a running one", async () => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "fleet-job-rm-"));
    const local = host("local", "mac");
    const jobs = join(fixtureHome, ".fleet", "jobs");
    try {
      for (const id of ["done-one", "done-two"]) {
        expect((await runBash(unixSpawnScript(local, id, "true"), fixtureHome)).code).toBe(0);
        for (let i = 0; i < 200 && !Bun.file(join(jobs, id, "exit")).size; i++) await Bun.sleep(10);
      }
      expect((await runBash(unixSpawnScript(local, "busy", 'until [ -f "$HOME/release" ]; do sleep 0.05; done'), fixtureHome)).code).toBe(0);
      const refused = await runBash(removeScript(local, "busy"), fixtureHome);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("is running");
      expect((await runBash(removeScript(local, "done-one"), fixtureHome)).code).toBe(0);
      expect(readdirSync(jobs).sort()).toEqual(["busy", "done-two"]);
    } finally {
      writeFileSync(join(fixtureHome, "release"), "");
      for (let i = 0; i < 200 && !Bun.file(join(jobs, "busy", "exit")).size; i++) await Bun.sleep(10);
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  }, 15_000);

  test("exit publication exposes only the complete code, even when rename is delayed", async () => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "fleet-job-exit-publish-"));
    const local = host("local", "mac");
    const dir = join(fixtureHome, ".fleet", "jobs", "publish-job");
    try {
      // Delay the final rename while the prepared record is already on disk.
      const launch = await runBash(`mv() {
        touch "$HOME/publishing"
        for i in {1..300}; do [ -f "$HOME/release" ] && break; sleep 0.01; done
        command mv "$@"
      }
      export -f mv
      ` + unixSpawnScript(local, "publish-job", "exit 7"), fixtureHome);
      expect(launch.code, launch.stderr).toBe(0);
      for (let i = 0; i < 100 && !await Bun.file(join(fixtureHome, "publishing")).exists(); i++) await Bun.sleep(10);
      expect(await Bun.file(join(fixtureHome, "publishing")).exists()).toBe(true);
      expect(await Bun.file(join(dir, "exit")).exists()).toBe(false);
      expect((await runBash(waitPoll(local, "publish-job"), fixtureHome)).stdout).toBe("");
      writeFileSync(join(fixtureHome, "release"), "");
      for (let i = 0; i < 100 && !await Bun.file(join(dir, "exit")).exists(); i++) await Bun.sleep(10);
      expect(await Bun.file(join(dir, "exit")).text()).toBe("7\n");
      expect(readdirSync(dir).filter((name) => name.startsWith(".exit."))).toEqual([]);
    } finally {
      writeFileSync(join(fixtureHome, "release"), "");
      for (let i = 0; i < 100 && !await Bun.file(join(dir, "exit")).exists(); i++) await Bun.sleep(10);
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  });

  test.each(["", "invalid"])("a malformed legacy exit record (%j) cannot hide or prune a live runner", async (record) => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "fleet-job-exit-invalid-"));
    const local = host("local", "mac");
    const fixtureConfig: FleetConfig = { hosts: { local } };
    const dir = join(fixtureHome, ".fleet", "jobs", "invalid-exit");
    const execute = spyOn(ssh, "exec").mockImplementation(async (h, script) => {
      const r = await runBash(script, fixtureHome);
      return { host: h.name, ok: r.code === 0, ...r };
    });
    try {
      const launch = await runBash(unixSpawnScript(local, "invalid-exit", "echo ready; exec sleep 10"), fixtureHome);
      expect(launch.code, launch.stderr).toBe(0);
      for (let i = 0; i < 100 && !Bun.file(join(dir, "out")).size; i++) await Bun.sleep(10);
      writeFileSync(join(dir, "exit"), record);
      expect((await runBash(waitPoll(local, "invalid-exit"), fixtureHome)).stdout).toBe("");
      expect(await listJobs(fixtureConfig, "local")).toMatchObject([{ status: "running", code: null }]);
      expect(await pruneJobs(fixtureConfig, "local", true)).toEqual([{ host: "local", removed: 0 }]);
      const unreadable = await runBash("pgrep() { return 2; }\n" + killScript(local, "invalid-exit"), fixtureHome);
      expect(unreadable.code).toBe(1);
      expect(unreadable.stderr).toContain("no signals sent");
      expect(await listJobs(fixtureConfig, "local")).toMatchObject([{ status: "running" }]);
      const killed = await runBash(killScript(local, "invalid-exit"), fixtureHome);
      expect(killed.code, killed.stderr).toBe(0);
      expect(readFileSync(join(dir, "exit"), "utf8").trim()).toMatch(/^\d+$/);
    } finally {
      execute.mockRestore();
      await runBash(killScript(local, "invalid-exit"), fixtureHome);
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  });

  test("unconfirmed launches retain each attempted id and never retry", async () => {
    const launches: string[] = [];
    const results = await spawnJob(cfg, "@cloud", "echo fixture", {}, {
      newId: () => "attempt-id",
      exec: async (h, script) => {
        // The spool read after a lost reply is not a launch.
        if (script.includes("PID ")) return { host: h.name, ok: true, code: 0, stdout: "", stderr: "" };
        launches.push(h.name);
        if (h.os === "windows") throw new Error("transport disconnected");
        return { host: h.name, ok: false, code: 255, stdout: "", stderr: "connection lost" };
      },
    });
    expect(launches).toEqual(["web", "winbox"]);
    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r).toMatchObject({ ok: false, id: "attempt-id", pid: null });
      expect(r.error).toContain("inspect this job before retrying");
    }
  });

  test("a launch whose reply was lost succeeds once its runner's PID is in the spool", async () => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "fleet-job-lost-reply-"));
    const local = host("local", "mac");
    const dir = join(fixtureHome, ".fleet", "jobs", "lost-reply");
    const launches: string[] = [];
    try {
      const [r] = await spawnJob({ hosts: { local }, groups: {} }, "local",
        'for i in {1..100}; do [ -f "$HOME/release" ] && break; sleep 0.05; done', {}, {
          newId: () => "lost-reply",
          exec: async (h, script, _shell, opts) => {
            const run = await runBash(script, fixtureHome);
            if (script.includes("PID ")) {
              expect(opts?.fresh).toBe(true);
              return { host: h.name, ok: run.code === 0, ...run };
            }
            launches.push(script);
            // The job started, but the reply never arrived.
            return { host: h.name, ok: false, code: 1, stdout: "", stderr: "Cannot access a closed Stream." };
          },
        });
      expect(launches).toHaveLength(1);
      expect(r).toMatchObject({ ok: true, id: "lost-reply", pid: Number(readFileSync(join(dir, "pid"), "utf8")) });
    } finally {
      writeFileSync(join(fixtureHome, "release"), "");
      // A real detached runner: poll its exit record before removing its spool.
      for (let i = 0; i < 200 && !Bun.file(join(dir, "exit")).size; i++) await Bun.sleep(10);
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  });

  test("spawn does not accept another job's acknowledgement", async () => {
    const [r] = await spawnJob(cfg, "web", "echo fixture", {}, {
      newId: () => "expected-id",
      exec: async () => ({ host: "web", ok: true, code: 0, stdout: "OK other-id 123\n", stderr: "" }),
    });
    expect(r).toMatchObject({ ok: false, id: "expected-id" });
  });

  test("wait detects a dead runner without mistaking a reused PID for ownership", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-dead-"));
    const sleeper = Bun.spawn(["sleep", "10"], { stdout: "ignore", stderr: "ignore" });
    const id = "dead-runner";
    const dir = join(home, ".fleet", "jobs", id);
    let inspections = 0;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pid"), String(sleeper.pid));
      const result = await waitJob(cfg, "web", id, { intervalMs: 1, timeoutMs: 1000 }, {
        exec: async (h, script) => {
          inspections++;
          const r = await runBash(script, home);
          return { host: h.name, ok: r.code === 0, ...r };
        },
      });
      expect(result).toMatchObject({ outcome: "dead", code: null });
      expect(inspections).toBe(3);
      expect(() => process.kill(sleeper.pid, 0)).not.toThrow();
      expect(await Bun.file(join(dir, "exit")).exists()).toBe(false);
    } finally {
      sleeper.kill();
      await sleeper.exited;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("wait permits an exit record to arrive after a dead observation", async () => {
    const outputs = ["DEAD\n", "EXIT:7\n"];
    const result = await waitJob(cfg, "web:race", undefined, { intervalMs: 1 }, {
      exec: async () => ({ host: "web", ok: true, code: 0, stdout: outputs.shift()!, stderr: "" }),
    });
    expect(result).toMatchObject({ outcome: "exited", code: 7, address: "fleet://web/job/race" });
  });

  test("wait validates timing and does not retry permanent poll failures", async () => {
    for (const opts of [{ timeoutMs: NaN }, { timeoutMs: -1 }, { intervalMs: 0 }, { intervalMs: Infinity }])
      await expect(waitJob(cfg, "web:bad", undefined, opts)).rejects.toThrow("must be a finite");
    let calls = 0;
    await expect(waitJob(cfg, "web:regex", undefined, {}, {
      exec: async () => {
        calls++;
        return { host: "web", ok: false, code: 2, stdout: "", stderr: "invalid --until regex" };
      },
    })).rejects.toThrow("invalid --until regex");
    expect(calls).toBe(1);
  });

  test("a deadline preserves the remote job and a new wait observes completion", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-resume-"));
    const id = "resume-job";
    const dir = join(home, ".fleet", "jobs", id);
    const inspect: typeof ssh.exec = async (h, script) => {
      const r = await runBash(script, home);
      return { host: h.name, ok: r.code === 0, ...r };
    };
    try {
      const launch = await runBash("umask 022\n" + unixSpawnScript(host("local", "mac"), id,
        'for i in {1..100}; do [ -f "$HOME/release" ] && break; sleep 0.05; done; touch "$HOME/artifact"; printf done; exit 7'), home);
      expect(launch.code, launch.stderr).toBe(0);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, "cmd")).mode & 0o777).toBe(0o600);
      const first = await waitJob(cfg, "web", id, { timeoutMs: 60, intervalMs: 10 }, { exec: inspect });
      expect(first.outcome).toBe("timeout");
      expect(await Bun.file(join(dir, "exit")).exists()).toBe(false);
      writeFileSync(join(home, "release"), "");
      const second = await waitJob(cfg, "web", id, { timeoutMs: 2000, intervalMs: 10 }, { exec: inspect });
      expect(second).toMatchObject({ outcome: "exited", code: 7 });
      expect(readFileSync(join(dir, "out"), "utf8")).toBe("done");
      expect(statSync(join(dir, "out")).mode & 0o777).toBe(0o600);
      expect(statSync(join(home, "artifact")).mode & 0o777).toBe(0o644);
    } finally {
      writeFileSync(join(home, "release"), "");
      // Finish the bounded fixture runner before removing its spool.
      for (let i = 0; i < 100 && !Bun.file(join(dir, "exit")).size; i++) await Bun.sleep(10);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a regex beginning with a dash is data, not a grep option", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-dash-"));
    try {
      const dir = join(home, ".fleet", "jobs", "dash-regex");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "out"), "--ready\n");
      const r = await runBash(waitPoll(host("local", "mac"), "dash-regex", "--ready"), home);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("MATCH");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  test("Linux launch stamps an ownership marker for runner command-line changes", () => {
    const script = unixSpawnScript(host("web", "linux"), "owned-job", "true");
    expect(script).toContain('FLEET_JOB_ID="$id" setsid');
  });

  test("wait retries transient inspection failures", async () => {
    const execSpy = spyOn(ssh, "exec")
      .mockResolvedValueOnce({ host: "web", ok: false, code: 255, stdout: "", stderr: "connection reset" })
      .mockResolvedValueOnce({ host: "web", ok: true, code: 0, stdout: "EXIT:0\n", stderr: "" });
    try {
      const result = await waitJob(cfg, "web:retry-job", undefined, { intervalMs: 1 });
      expect(result).toMatchObject({ outcome: "exited", code: 0 });
      expect(execSpy).toHaveBeenCalledTimes(2);
    } finally {
      execSpy.mockRestore();
    }
  });

  test("wait tolerates brief spool visibility delay", async () => {
    const execSpy = spyOn(ssh, "exec")
      .mockResolvedValueOnce({ host: "web", ok: true, code: 0, stdout: "MISSING\n", stderr: "" })
      .mockResolvedValueOnce({ host: "web", ok: true, code: 0, stdout: "EXIT:7\n", stderr: "" });
    try {
      const result = await waitJob(cfg, "web:late-spool", undefined, { intervalMs: 1 });
      expect(result).toMatchObject({ outcome: "exited", code: 7 });
    } finally {
      execSpy.mockRestore();
    }
  });

  test("macOS launch uses nohup, records the runner pid, and really completes", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-home-"));
    const mac = host("mac", "mac");
    const id = "mac-real-job";
    try {
      const launched = await runBash(unixSpawnScript(mac, id, "printf 'done\\n'; exit 7"), home);
      expect(launched.code, launched.stderr).toBe(0);
      expect(launched.stdout).toMatch(/^OK mac-real-job \d+/);
      const dir = join(home, ".fleet", "jobs", id);
      for (let i = 0; i < 100 && !Bun.file(join(dir, "exit")).size; i++) await Bun.sleep(10);
      expect(readFileSync(join(dir, "out"), "utf8")).toBe("done\n");
      expect(readFileSync(join(dir, "exit"), "utf8").trim()).toBe("7");
      expect(unixSpawnScript(mac, "another", "true")).toContain('nohup "$dir/run"');
      expect(unixSpawnScript(mac, "another", "true")).not.toContain('setsid "$dir/run"');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("kill refuses a live pid whose command line is not this job's runner", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-owner-"));
    const sleeper = Bun.spawn(["sleep", "10"], { stdout: "ignore", stderr: "ignore" });
    const id = "reused-pid";
    const dir = join(home, ".fleet", "jobs", id);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pid"), String(sleeper.pid));
      writeFileSync(join(dir, "run"), "#!/bin/bash\n");
      const result = await runBash(killScript(host("linux", "linux"), id), home);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("refusing to kill");
      expect(() => process.kill(sleeper.pid, 0)).not.toThrow();
    } finally {
      sleeper.kill();
      await sleeper.exited;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("spawn expands a leading ~ in --cwd and records a missing cwd in the job output", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-cwd-"));
    const mac = host("mac", "mac");
    try {
      mkdirSync(join(home, "work"), { recursive: true });
      const ok = await runBash(unixSpawnScript(mac, "tilde-cwd", "pwd", "~/work"), home);
      expect(ok.code, ok.stderr).toBe(0);
      const okDir = join(home, ".fleet", "jobs", "tilde-cwd");
      for (let i = 0; i < 100 && !Bun.file(join(okDir, "exit")).size; i++) await Bun.sleep(10);
      expect(readFileSync(join(okDir, "cwd"), "utf8")).toBe(join(home, "work"));
      expect(readFileSync(join(okDir, "exit"), "utf8").trim()).toBe("0");

      const bad = await runBash(unixSpawnScript(mac, "missing-cwd", "pwd", "~/nope"), home);
      expect(bad.code, bad.stderr).toBe(0);
      const badDir = join(home, ".fleet", "jobs", "missing-cwd");
      for (let i = 0; i < 100 && !Bun.file(join(badDir, "exit")).size; i++) await Bun.sleep(10);
      expect(readFileSync(join(badDir, "exit"), "utf8").trim()).toBe("127");
      expect(readFileSync(join(badDir, "out"), "utf8")).toContain("cwd not found: " + join(home, "nope"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a live runner with busy children is not reported dead", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-live-"));
    const id = "live-runner";
    const dir = join(home, ".fleet", "jobs", id);
    let proc: Bun.Subprocess | undefined;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "run"), "sleep 30 & sleep 30 & wait\n");
      proc = Bun.spawn(["bash", join(dir, "run")], { stdout: "ignore", stderr: "ignore" });
      writeFileSync(join(dir, "pid"), `${proc.pid}\n`);
      const result = await runBash(waitPoll(host("linux", "linux"), id), home);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).not.toMatch(/DEAD|EXIT:|MISSING/);
    } finally {
      proc?.kill("SIGKILL");
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("polling a still-running job without --until exits 0 with no verdict", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-running-"));
    const id = "still-running";
    const dir = join(home, ".fleet", "jobs", id);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "out"), "starting\n");
      const plain = await runBash(waitPoll(host("linux", "linux"), id), home);
      expect(plain.code, plain.stderr).toBe(0);
      expect(plain.stdout).not.toMatch(/EXIT:|MISSING|MATCH/);
      const until = await runBash(waitPoll(host("linux", "linux"), id, "never"), home);
      expect(until.code, until.stderr).toBe(0);
      expect(until.stdout).not.toMatch(/EXIT:|MISSING|MATCH/);
      writeFileSync(join(dir, "exit"), "3\n");
      const done = await runBash(waitPoll(host("linux", "linux"), id), home);
      expect(done.code).toBe(0);
      expect(done.stdout).toContain("EXIT:3");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an invalid --until regex fails the poll instead of spinning", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-regex-"));
    const id = "bad-regex";
    const dir = join(home, ".fleet", "jobs", id);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "out"), "hello\n");
      const result = await runBash(waitPoll(host("linux", "linux"), id, "["), home);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("invalid --until regex");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("job startup wait", () => {
  async function fixture(
    run: (f: {
      dir: string; ticks: string[]; polls: () => number;
      wait: (before?: (poll: number) => string | void) => ReturnType<typeof waitJob>;
    }) => Promise<void>,
    ageSeconds: number | null = 0,
  ) {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-startup-"));
    const dir = join(home, ".fleet", "jobs", "startup-job");
    mkdirSync(dir, { recursive: true });
    let clock = 1_700_000_000_000;
    const created = clock / 1000 - (ageSeconds ?? 0);
    let polls = 0;
    const ticks: string[] = [];
    try {
      await run({ dir, ticks, polls: () => polls, wait: (before) => waitJob(cfg, "web:startup-job", undefined, {
        intervalMs: 30_000,
        onTick: (state) => ticks.push(state),
      }, {
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        exec: async (h, script) => {
          if (polls >= 12) throw new Error("fixture poll budget exhausted: wait did not terminate");
          const prefix = before?.(polls) ?? "";
          polls++;
          const r = await runBash([
            // Keep production poll execution local; fake only time and transport failures.
            `stat() { ${ageSeconds === null ? "return 1" : `echo ${created}`}; }`,
            `date() { echo ${clock / 1000}; }`,
            prefix, script,
          ].join("\n"), home);
          return { host: h.name, ok: r.code === 0, ...r };
        },
      }) });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }

  test.each([0, 180, null])("no PID terminates after grace and repeated observations (initial age %j)", async (age) => {
    await fixture(async (f) => {
      const result = await f.wait();
      expect(result).toMatchObject({ outcome: "launch-unconfirmed", code: null, elapsedMs: age === 180 ? 60_000 : 180_000 });
      expect(result).toHaveProperty("detail", expect.stringContaining("launch never recorded a PID"));
      expect(result).toHaveProperty("detail", expect.stringContaining("scheduler might still start it"));
      expect(f.polls()).toBe(age === 180 ? 3 : 7);
      expect(f.ticks.every((tick) => tick.includes("starting"))).toBe(true);
      expect(readdirSync(f.dir)).toEqual([]);
    }, age);
  });

  test("PID arriving during grace becomes running and then exits normally", async () => {
    await fixture(async (f) => {
      const result = await f.wait((poll) => {
        if (poll === 2) writeFileSync(join(f.dir, "pid"), "123");
        if (poll === 6) writeFileSync(join(f.dir, "exit"), "7\n");
        // Supply a known process identity to the real POSIX ownership check.
        return 'uname() { echo Darwin; }; ps() { echo "$dir/run"; }';
      });
      expect(result).toMatchObject({ outcome: "exited", code: 7 });
      expect(f.ticks.slice(0, 2).every((tick) => tick.includes("starting"))).toBe(true);
      expect(f.ticks.slice(2)).toEqual(["running", "running", "running", "running"]);
      expect(readdirSync(f.dir).sort()).toEqual(["exit", "pid"]);
    });
  });

  test("an exit record before any PID wins over the startup verdict", async () => {
    await fixture(async (f) => {
      const result = await f.wait((poll) => {
        if (poll === 6) writeFileSync(join(f.dir, "exit"), "9\n");
      });
      expect(result).toMatchObject({ outcome: "exited", code: 9, elapsedMs: 180_000 });
      expect(f.ticks.every((tick) => tick.includes("starting"))).toBe(true);
      expect(readdirSync(f.dir)).toEqual(["exit"]);
    });
  });

  test.each(["ssh", "spool"])("%s inspection failures before and after grace reset no-PID evidence", async (failure) => {
    await fixture(async (f) => {
      const result = await f.wait((poll) => {
        if ([1, 5, 7].includes(poll)) return failure === "ssh"
          ? 'echo "fixture SSH failure" >&2; exit 255'
          : 'ls() { echo "fixture spool unreadable" >&2; return 1; }';
        if (poll === 10) writeFileSync(join(f.dir, "exit"), "0\n");
      });
      expect(result).toMatchObject({ outcome: "exited", code: 0, elapsedMs: 300_000 });
      expect(f.ticks.filter((tick) => tick.includes("inspection failed"))).toHaveLength(3);
      expect(f.ticks[0]).toContain("starting");
      expect(readdirSync(f.dir)).toEqual(["exit"]);
    });
  });

  test("persistent inspection failures report an inspection error", async () => {
    await fixture(async (f) => {
      await expect(f.wait((poll) => poll >= 5 ? 'echo "fixture SSH failure" >&2; exit 255' : ""))
        .rejects.toThrow("fixture SSH failure");
      expect(readdirSync(f.dir)).toEqual([]);
    });
  });

  test("both poll generators explicitly finish successfully and emit startup age", () => {
    for (const os of ["linux", "mac", "windows"] as const) {
      const script = waitPoll(host("fixture", os), "startup-job");
      expect(script).toContain("STARTING:");
      expect(script.trim()).toEndWith("exit 0");
    }
    expect(waitPoll(host("fixture", "windows"), "startup-job")).toContain("CreationTimeUtc");
  });

  test("the real POSIX poll reads creation time and never modifies an empty spool", async () => {
    const home = mkdtempSync(join(tmpdir(), "fleet-job-birth-"));
    const dir = join(home, ".fleet", "jobs", "birth-job");
    try {
      mkdirSync(dir, { recursive: true });
      const result = await runBash(waitPoll(host("fixture", "mac"), "birth-job"), home);
      expect(result.code, result.stderr).toBe(0);
      const match = result.stdout.match(/^STARTING:(\d*)\n$/);
      expect(match).not.toBeNull();
      if (statSync(dir).birthtimeMs > 0) {
        expect(match![1]).not.toBe("");
        expect(Number(match![1])).toBeLessThan(10);
      }
      expect(readdirSync(dir)).toEqual([]);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test.each(["pid", "exit"])("an unreadable %s is an inspection error, not missing-PID evidence", async (file) => {
    await fixture(async (f) => {
      mkdirSync(join(f.dir, file));
      await expect(f.wait()).rejects.toThrow();
      expect(f.polls()).toBe(3);
      expect(f.ticks.every((tick) => tick.includes("inspection failed"))).toBe(true);
      expect(readdirSync(f.dir)).toEqual([file]);
    }, 180);
  });

  test("a spool without search permission cannot establish missing-PID evidence", async () => {
    await fixture(async (f) => {
      chmodSync(f.dir, 0o600);
      try {
        await expect(f.wait()).rejects.toThrow("spool is unreadable");
        expect(f.polls()).toBe(3);
        expect(f.ticks.every((tick) => tick.includes("inspection failed"))).toBe(true);
      } finally { chmodSync(f.dir, 0o700); }
      expect(readdirSync(f.dir)).toEqual([]);
    }, 180);
  });
});

describe("spawn --wsl", () => {
  test("the bash program travels base64-encoded, so its redirects stay bash's", async () => {
    const { wslJobCommand } = await import("../src/jobs.ts");
    const cmd = wslJobCommand("echo hi > /home/u/x.log | cat", "Ubuntu", "~/work dir");
    expect(cmd).toStartWith("& wsl.exe -d 'Ubuntu' -- bash -c 'printf %s ");
    expect(cmd).not.toContain("/home/u/x.log");
    const b64 = /printf %s (\S+) \|/.exec(cmd)![1]!;
    const body = Buffer.from(b64, "base64").toString("utf8");
    expect(body).toStartWith("(\n");
    expect(body).toContain(`cd -- "$HOME"/'work dir' || {`);
    expect(body).toEndWith("echo hi > /home/u/x.log | cat\n) </dev/null\nexit $?");
    expect(cmd.endsWith("exit $LASTEXITCODE")).toBe(true);
  });

  test("WSL stdin readers cannot consume later commands or their exit code", async () => {
    const { wslJobCommand } = await import("../src/jobs.ts");
    const home = mkdtempSync(join(tmpdir(), "fleet-job-wsl-stdin-"));
    mkdirSync(join(home, "work dir"));
    writeFileSync(join(home, "work dir", "cwd-marker"), "");
    try {
      const command = wslJobCommand("cat\ntest -f cwd-marker || exit 9\nprintf AFTER\nexit 7", "Ubuntu", "~/work dir");
      const encoded = /printf %s (\S+) \|/.exec(command)![1]!;
      const result = await runBash(Buffer.from(encoded, "base64").toString("utf8"), home);
      expect(result).toEqual({ code: 7, stdout: "AFTER", stderr: "" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("WSL jobs isolate errexit and preserve the program status through shell cleanup", async () => {
    const { wslJobCommand } = await import("../src/jobs.ts");
    const home = mkdtempSync(join(tmpdir(), "fleet-job-wsl-exit-"));
    try {
      for (const [cmd, code, stdout] of [
        ["set -e\nprintf done", 0, "done"],
        ["set -e\nfalse\nprintf unreachable", 1, ""],
        ["exit 7", 7, ""],
      ] as const) {
        const command = wslJobCommand(cmd, "Ubuntu");
        const encoded = /printf %s (\S+) \|/.exec(command)![1]!;
        const program = Buffer.from(encoded, "base64").toString("utf8");
        const result = await runBash("trap 'false' EXIT\n" + program, home);
        expect(result).toEqual({ code, stdout, stderr: "" });
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--wsl refuses hosts that are not Windows", async () => {
    const { spawnJob } = await import("../src/jobs.ts");
    await expect(spawnJob({ hosts: { l: { name: "l", ssh: "l", os: "linux" } } } as any, "l", "true", { wsl: true },
      { exec: async () => { throw new Error("must not run"); } })).rejects.toThrow("--wsl needs Windows hosts");
  });
});

describe("filtered job tails", () => {
  async function fixtureLog(body: string, fn: (id: string, home: string) => Promise<void>) {
    const home = mkdtempSync(join(tmpdir(), "fleet-filter-"));
    const id = "filter-job";
    const dir = join(home, ".fleet", "jobs", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "out"), body);
    const execute = spyOn(ssh, "exec").mockImplementation(async (h, script) => {
      const r = await runBash(script, home);
      return { host: h.name, ok: r.code === 0, ...r };
    });
    try { await fn(id, home); expect(readFileSync(join(dir, "out"), "utf8")).toBe(body); }
    finally { execute.mockRestore(); rmSync(home, { recursive: true, force: true }); }
  }
  test("filtered tail applies include and exclude before the line limit", async () => {
    await fixtureLog("READY first\nREADY skip\nREADY second\nREADY third\n" + "noise\n".repeat(30), async (id) => {
      expect((await jobTail(cfg, "web", id, 2, { include: "^READY", exclude: "skip" })).output)
        .toBe("READY second\nREADY third\n");
    });
  });
  test("filtered tail treats shell metacharacters as pattern data", async () => {
    const pattern = "-quote'[$]";
    await fixtureLog("noise\r\n-quote'$ first\r\n-quote'$ last", async (id) => {
      expect((await jobTail(cfg, "web", id, 3, { include: pattern })).output)
        .toBe("-quote'$ first\r\n-quote'$ last\n");
    });
    const execute = spyOn(ssh, "exec").mockResolvedValue({ host: "winbox", ok: true, code: 0, stdout: "", stderr: "" });
    try {
      await jobTail(cfg, "winbox", "filter-job", 2, { include: pattern, exclude: "NOISE" });
      const script = execute.mock.calls[0]![1];
      expect(script).toContain("-CaseSensitive");
      expect(script).toContain("-ErrorAction Stop");
      expect(script).toContain(pattern.replaceAll("'", "''"));
      expect(script.indexOf("-Pattern")).toBeLessThan(script.indexOf("Select-Object -Last"));
    } finally { execute.mockRestore(); }
  });
  test("filtered tail distinguishes no matches from unreadable logs and invalid regex", async () => {
    await fixtureLog("hello\n", async (id, home) => {
      expect((await jobTail(cfg, "web", id, 2, { include: "absent" })).output).toBe("");
      await expect(jobTail(cfg, "web", id, 2, { include: "[" })).rejects.toThrow();
      await expect(jobTail(cfg, "web", "missing", 2, { include: "hello" })).rejects.toThrow();
    });
    await fixtureLog("x".repeat(200_000), async (id) => {
      const r = await jobTail(cfg, "web", id, 2, { include: "x" });
      expect(Buffer.byteLength(r.output)).toBeLessThanOrEqual(65536);
      expect(r.truncated).toBe(true);
    });
  });
});

test("until READY does not match lowercase ready", async () => {
  const home = mkdtempSync(join(tmpdir(), "fleet-case-"));
  const dir = join(home, ".fleet", "jobs", "case-job");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "out"), "ready\n");
  try {
    const posix = await runBash(waitPoll(host("local", "linux"), "case-job", "^READY$"), home);
    expect(posix.code).toBe(0);
    expect(posix.stdout).not.toContain("MATCH");
    let clock = 0;
    const r = await waitJob(cfg, "winbox:case-job", undefined, { until: "^READY$", timeoutMs: 2, intervalMs: 1 }, {
      now: () => clock, sleep: async (ms) => { clock += ms; },
      exec: async (h, script) => ({ host: h.name, ok: true, code: 0, stdout: script.includes("-CaseSensitive") ? "STARTING:0\n" : "MATCH\n", stderr: "" }),
    });
    expect(r.outcome).toBe("timeout");
    expect(readFileSync(join(dir, "out"), "utf8")).toBe("ready\n");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("until exact-case match preserves match and exit precedence", async () => {
  const home = mkdtempSync(join(tmpdir(), "fleet-exact-"));
  const dir = join(home, ".fleet", "jobs", "case-job");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "out"), "READY\n");
  writeFileSync(join(dir, "exit"), "7\n");
  try {
    for (const target of ["web", "winbox"]) {
      const r = await waitJob(cfg, `${target}:case-job`, undefined, { until: "^READY$" }, {
        exec: async (h, script) => {
          if (h.os === "windows") {
            expect(script).toContain("-CaseSensitive");
            return { host: h.name, ok: true, code: 0, stdout: "MATCH\nEXIT:7\n", stderr: "" };
          }
          const r = await runBash(script, home);
          return { host: h.name, ok: r.code === 0, ...r };
        },
      });
      expect(r).toMatchObject({ outcome: "matched", code: 7 });
    }
    expect(readFileSync(join(dir, "exit"), "utf8")).toBe("7\n");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("filtered tail bounds decoded unicode and fails unreadable log paths", async () => {
  const home = mkdtempSync(join(tmpdir(), "fleet-filter-bound-"));
  const dir = join(home, ".fleet", "jobs", "bounded");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "out"), "雪".repeat(30_000));
  const execute = spyOn(ssh, "exec").mockImplementation(async (h, script) => {
    const r = await runBash(script, home);
    return { host: h.name, ok: r.code === 0, ...r };
  });
  try {
    const result = await jobTail(cfg, "web:bounded", undefined, 1, { include: "." });
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(65536);
    expect(result.truncated).toBe(true);
    rmSync(join(dir, "out"));
    mkdirSync(join(dir, "out"));
    await expect(jobTail(cfg, "web:bounded", undefined, 1, { include: "." })).rejects.toThrow();
  } finally { execute.mockRestore(); rmSync(home, { recursive: true, force: true }); }
});
