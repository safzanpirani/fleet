import { describe, expect, test } from "bun:test";
import { applyProxyFlags, completionScript, fleetJsonCommand, keepsArgvBoundaries, remoteListenDefault, trailingFleetFlag } from "../src/cli.ts";
import type { FleetConfig } from "../src/config.ts";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { cuaFixture } from "./helpers/cua-driver.ts";
import { helpText, overviewGroups } from "../src/help.ts";

test("remote --listen without an address listens everywhere and never swallows the host", () => {
  expect(remoteListenDefault(["laptop", "--listen"])).toEqual(["laptop", "--listen", "0.0.0.0"]);
  expect(remoteListenDefault(["--listen", "laptop"])).toEqual(["--listen", "0.0.0.0", "laptop"]);
  expect(remoteListenDefault(["laptop", "--listen", "--no-open"])).toEqual(["laptop", "--listen", "0.0.0.0", "--no-open"]);
  expect(remoteListenDefault(["laptop", "--listen", "192.0.2.2"])).toEqual(["laptop", "--listen", "192.0.2.2"]);
  expect(remoteListenDefault(["laptop", "--listen", "localhost"])).toEqual(["laptop", "--listen", "localhost"]);
});

const cli = join(import.meta.dir, "../src/cli.ts");

function fixture(): { root: string; bin: string; config: string } {
  const root = mkdtempSync(join(tmpdir(), "fleet-cli-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const config = join(root, "fleet.config.json");
  writeFileSync(config, JSON.stringify({
    hosts: { local: { ssh: "local", os: "linux" } },
  }));
  return { root, bin, config };
}

function executable(path: string, source: string): void {
  writeFileSync(path, source);
  chmodSync(path, 0o755);
}

const RUN_CLI_DEADLINE_MS = 20_000;

async function runCli(
  args: string[],
  config: string,
  bin?: string,
  env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(["bun", cli, ...args], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      FLEET_CONFIG: config,
      ...(bin ? { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` } : {}),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  // Generous, because a loaded machine starts bun slowly, and loud, because a
  // silent SIGKILL reads as a wrong exit code with empty stderr.
  let killed = false;
  const deadline = setTimeout(() => { killed = true; proc.kill("SIGKILL"); }, RUN_CLI_DEADLINE_MS);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(deadline);
  return { stdout, stderr: killed ? `${stderr}\nrunCli: killed after ${RUN_CLI_DEADLINE_MS} ms` : stderr, code };
}

describe("proxy CLI flags", () => {
  test("proxy options follow the command's leading value options", () => {
    const cases: [string, string[]][] = [
      ["exec", ["--cwd", "/tmp", "--timeout", "5", "--script", "-", "--interp", "bash"]],
      ["exec", ["--cwd=/tmp", "--timeout=5"]],
      ["spawn", ["--label", "batch one", "--cwd", "/tmp"]],
      ["jobs", ["--lines", "2"]],
      ["jobs", ["--include", "READY", "--exclude", "noise"]],
      ["service", ["--unit", "fixture", "--type", "winservice"]],
      ["reboot", ["--timeout", "10"]],
      ["job", ["--timeout", "5"]],
      ["edit", ["--old", "before", "--new", ""]],
      ["ps", ["--sort", "cpu", "-n", "2"]],
      ["screenshot", ["--out", "/tmp/shot.png"]],
      ["webcam", ["--device", "Camera", "--out", "/tmp/photo.png", "--fps", "24", "--width", "640", "--for", "5", "--vo", "kitty"]],
      ["computer", ["--settle", "0"]],
      ["wait", ["--http", "https://example.invalid", "--status", "200"]],
    ];
    for (const [command, options] of cases) {
      const env: Record<string, string | undefined> = {};
      const payload = ["local", "curl", "--proxy", "payload"];
      expect(applyProxyFlags([...options, "--proxy", "vpn", ...payload], env, command))
        .toEqual([...options, ...payload]);
      expect(env).toEqual({ FLEET_PROXY_OVERRIDE: "vpn" });
    }
  });

  test("no-proxy follows value options and preserves equals-form literal values", () => {
    const env: Record<string, string | undefined> = { FLEET_PROXY: "vpn", FLEET_PROXY_OVERRIDE: "vpn" };
    expect(applyProxyFlags(["--cwd=--proxy", "--timeout", "5", "--no-proxy", "local"], env, "exec"))
      .toEqual(["--cwd=--proxy", "--timeout", "5", "local"]);
    expect(env).toEqual({ FLEET_NO_PROXY: "1" });
  });

  test("proxy scanning preserves separators, selectors, unknown options and missing values", () => {
    const cases: [string, string[]][] = [
      ["exec", ["--cwd", "/tmp", "--", "local", "--proxy", "payload"]],
      ["exec", ["--cwd", "/tmp", "local", "--proxy", "payload"]],
      ["exec", ["--json", "local", "--proxy", "payload"]],
      ["exec", ["--unknown", "local", "--proxy", "payload"]],
      ["ls", ["--cwd", "local", "--proxy", "payload"]],
      ["exec", ["--cwd", "--proxy", "vpn", "local"]],
    ];
    for (const [command, args] of cases) {
      const env: Record<string, string | undefined> = {};
      expect(applyProxyFlags(args, env, command)).toEqual(args);
      expect(env).toEqual({});
    }
  });

  test("no-proxy rejects every equals-form value before environment mutation", () => {
    for (const value of ["false", "true", ""]) {
      const env = { FLEET_PROXY: "original", FLEET_PROXY_OVERRIDE: "original", FLEET_NO_PROXY: "0" };
      const before = { ...env };
      expect(() => applyProxyFlags(["--proxy", "replacement", `--no-proxy=${value}`, "local"], env, "exec"))
        .toThrow("--no-proxy does not take a value");
      expect(env).toEqual(before);
    }
  });

  test("exec applies proxy options after cwd, timeout and script values", async () => {
    const { root, bin, config } = fixture();
    const captured = join(root, "ssh-args");
    const script = join(root, "task.sh");
    writeFileSync(script, "printf ok\n");
    writeFileSync(config, JSON.stringify({
      hosts: { local: { ssh: "local", os: "mac" } },
      proxies: { vpn: { host: "proxy.invalid", port: 1080 } }, defaultProxy: "vpn",
    }));
    executable(join(bin, "ssh"), '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$FLEET_PROXY_TEST_ARGV"\nexec /bin/bash -s\n');
    const env = { FLEET_PROXY_TEST_ARGV: captured, FLEET_PROXY_OVERRIDE: "", FLEET_NO_PROXY: "", FLEET_PROXY: "" };
    try {
      const cases: [string[], boolean][] = [
        [["--cwd", root, "--proxy", "vpn", "local", "printf ok"], true],
        [["--timeout", "2", "--no-proxy", "local", "printf ok"], false],
        [["--script", script, "--proxy=vpn", "local"], true],
        [[`--cwd=${root}`, "--no-proxy", "local", "printf ok"], false],
      ];
      for (const [args, proxied] of cases) {
        const result = await runCli(["exec", "--raw", ...args], config, bin, env);
        expect(result, args.join(" ")).toEqual({ code: 0, stdout: "ok", stderr: "" });
        expect((await Bun.file(captured).text()).includes("ProxyCommand=")).toBe(proxied);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("invalid proxy booleans and unknown command flags fail before SSH", async () => {
    const { root, bin, config } = fixture();
    const marker = join(root, "ssh-called");
    executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
    try {
      const cases = [
        ["--cwd", root, "--no-proxy=false", "local", "true"],
        ["--no-proxy=true", "local", "true"],
        ["--no-proxy=", "local", "true"],
        ["--unknown", "local", "--proxy", "vpn", "true"],
        ["--sort", "cpu", "--proxy", "vpn", "local", "true"],
        ["--cwd", "--no-proxy", "local", "true"],
      ];
      for (const args of cases) {
        const result = await runCli(["exec", ...args], config, bin);
        expect(result.code, args.join(" ")).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toMatch(/does not take a value|unknown option|requires a value/);
      }
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("machine-readable CLI output", () => {
  test("named pointer and keyboard controls and file batches work through the CLI", async () => {
    const fixture = await cuaFixture();
    const env = { CUA_FIXTURE_ROOT: fixture.root, TMPDIR: fixture.root };
    try {
      const commands = [
        ["drag", "Fixture", "120", "240", "300", "400", "--space", "screen", "--duration", "50"],
        ["right-click", "Fixture", "10", "20"], ["double-click", "Fixture", "10", "20"],
        ["scroll", "Fixture", "down", "2", "--by", "page"],
        ["hotkey", "Fixture", "ctrl", "a"],
      ];
      for (const args of commands) {
        const result = await runCli(["cu", "local", ...args, "--settle", "0", "--json"], fixture.config, fixture.bin, env);
        expect(result.code, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout).result.ok).toBe(true);
      }
      const events = await fixture.read("events");
      expect(events.map((e: any) => e.tool)).toEqual(["drag", "right_click", "double_click", "scroll", "hotkey"]);
      expect(events[0].payload).toMatchObject({ from_x: 10, from_y: 20, to_x: 100, to_y: 100, duration_ms: 50 });
      expect(events[3].payload).toMatchObject({ direction: "down", amount: 2, by: "page" });
      expect(events[4].payload.keys).toEqual(["ctrl", "a"]);
      const batchFile = join(fixture.root, "batch.json");
      writeFileSync(batchFile, JSON.stringify([{ tool: "type_text", args: { text: "fixture text" } }, { tool: "press_key", args: { key: "Tab" } }]));
      const batch = await runCli(["cu", "local", "batch", "Fixture", "--file", batchFile, "--settle", "0", "--json"], fixture.config, fixture.bin, env);
      expect(batch.code, batch.stderr).toBe(0);
      expect(JSON.parse(batch.stdout).actions.map((a: any) => a.status)).toEqual(["completed", "completed"]);
      const raw = await runCli(["cu", "local", "drag", '{"pid":42,"window_id":7,"from_x":1,"from_y":2,"to_x":3,"to_y":4}'], fixture.config, fixture.bin, env);
      expect(raw.code, raw.stderr).toBe(0);
      expect(raw.stdout).toContain("reply drag");
      expect((await fixture.read("events")).at(-1).payload.to_x).toBe(3);
    } finally { await fixture.cleanup(); }
  }, 15_000);

  test("exec and spawn accept a separator after the selector and preserve remote flags", async () => {
    const { root, bin, config } = fixture();
    writeFileSync(config, JSON.stringify({ hosts: { local: { ssh: "local", os: "mac" } } }));
    executable(join(bin, "ssh"), "#!/bin/sh\nexec /bin/bash -s\n");
    try {
      const result = await runCli(["exec", "--raw", "local", "--", "printf", "'%s\\n'", "--json"], config, bin);
      expect(result).toEqual({ code: 0, stdout: "--json\n", stderr: "" });
      const nested = await runCli(["exec", "--raw", "local", "--", "printf '%s\\n' --help --"], config, bin);
      expect(nested).toEqual({ code: 0, stdout: "--help\n--\n", stderr: "" });
      const spawned = await runCli(["spawn", "--json", "local", "--", "printf", "'%s\\n'", "--json"], config, bin, { HOME: root });
      expect(spawned.code, spawned.stderr).toBe(0);
      const [{ id }] = JSON.parse(spawned.stdout);
      const waited = await runCli(["jobs", "wait", `local:${id}`, "--timeout", "5", "--json"], config, bin, { HOME: root });
      expect(waited.code, waited.stderr).toBe(0);
      expect(await Bun.file(join(root, ".fleet/jobs", id, "out")).text()).toBe("--json\n");
      for (const command of ["exec", "spawn"]) {
        const empty = await runCli([command, "local", "--"], config, bin);
        expect(empty.code).toBe(1);
        expect(empty.stderr).toContain("usage:");
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("exec delivers $_, nested quotes and newlines exactly as fleet received them", async () => {
    const { root, bin, config } = fixture();
    writeFileSync(config, JSON.stringify({ hosts: { local: { ssh: "local", os: "mac" } } }));
    executable(join(bin, "ssh"), "#!/bin/sh\nexec /bin/bash -s\n");
    try {
      // One argv word, as a quoted heredoc or single quotes hand it to fleet.
      const program = `printf '%s|' '{$_.Name}' "say \\"hi\\" '$HOME'"\nprintf '%s\\n' 'line two'`;
      const r = await runCli(["exec", "--raw", "local", program], config, bin, { HOME: "/h" });
      expect(r).toEqual({ code: 0, stdout: `{$_.Name}|say "hi" '/h'|line two\n`, stderr: "" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("raw cu click JSON remains a driver passthrough", async () => {
    const { root, bin, config } = fixture();
    executable(join(bin, "ssh"), "#!/bin/sh\ncat\n");
    try {
      const args = '{"pid":42,"window_id":7,"x":12,"y":34}';
      const result = await runCli(["cu", "local", "click", args], config, bin);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain(args);
      expect(result.stdout).not.toContain("list_apps");
      expect(result.stdout).not.toContain("__FLEET_HASH__");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("help works without config and never starts SSH", async () => {
    const { root, bin } = fixture();
    try {
      const marker = join(root, "ssh-called");
      executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
      for (const args of [["--help"], ["exec", "--help"], ["spawn", "--help"], ["jobs", "--help"],
        ["jobs", "wait", "--help"], ["tools", "sync", "--help"], ["help", "jobs", "tail"], ["help", "cu", "batch"]]) {
        const r = await runCli(args, join(root, "absent-config"), bin);
        expect(r.code, r.stderr).toBe(0);
        expect(r.stdout).toContain("fleet");
        expect(r.stderr).toBe("");
      }
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("help colours only on request and keeps the plain text", () => {
    const strip = (s: string) => s.replace(/\x1b\[[\d;]*m/g, "");
    for (const args of [[], ["jobs", "--help"], ["help", "cu"], ["help", "proxy"], ["help", "tools", "sync"]]) {
      const plain = helpText(args)!;
      expect(plain).not.toContain("\x1b[");
      const painted = helpText(args, true)!;
      expect(painted).toContain("\x1b[");
      expect(strip(painted)).toBe(plain);
    }
  });

  test("checked batch help gives one example of each step", () => {
    const text = helpText(["help", "cu", "batch"]);
    expect(text).toContain('"element":{"label":"Save"');
    expect(text).toContain('"tool":"verify_state"');
    expect(text).toContain("Only satisfied checks advance");
    expect(helpText(["help", "cu"])).toContain("On Windows, use --label instead of a saved element token");
  });

  test("help overview lists every command once under a heading", () => {
    const names = overviewGroups().flatMap(([, n]) => n);
    expect(new Set(names).size).toBe(names.length);
    expect(overviewGroups().some(([title]) => title === "Other")).toBe(false);
    const text = helpText([])!;
    for (const name of names) expect(text).toContain(`  fleet ${name}`);
  });

  test("cu install rejects --ref without --sha256 (and the reverse) before host routing", async () => {
    const { root, bin, config } = fixture();
    try {
      const marker = join(root, "ssh-called");
      executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
      for (const [args, message] of [
        [["cu", "local", "install", "--ref", "cua-driver-rs-v0.38.0"], "--ref and --sha256 go together"],
        [["cu", "local", "install", "--sha256", "a".repeat(64)], "--ref and --sha256 go together"],
        [["cu", "local", "install", "--ref", "main", "--sha256", "nothex"], "--sha256 must be 64 hex digits"],
      ] as const) {
        const r = await runCli([...args], config, bin);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain(message);
      }
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("exec payload help remains a remote argument", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), "#!/bin/sh\ncat\n");
      const r = await runCli(["exec", "--raw", "local", "demo", "--help"], config, bin);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("demo --help");
      expect(r.stdout).not.toContain("Usage:");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("--help or -h after a command's own arguments prints that command's help without config or SSH", async () => {
    const { root, bin } = fixture();
    try {
      const marker = join(root, "ssh-called");
      executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
      const shotHelp = await runCli(["help", "shot"], join(root, "absent-config"), bin);
      expect(shotHelp.code, shotHelp.stderr).toBe(0);
      for (const args of [["shot", "--help"], ["shot", "main", "--help"], ["shot", "main", "-h"],
        ["shot", "main", "--json", "--help"], ["screenshot", "main", "--out", "x.png", "--help"]]) {
        const r = await runCli(args, join(root, "absent-config"), bin);
        expect(r, args.join(" ")).toEqual(shotHelp);
      }
      const batch = await runCli(["cu", "main", "batch", "win", "--help"], join(root, "absent-config"), bin);
      expect(batch).toEqual(await runCli(["help", "cu", "batch"], join(root, "absent-config"), bin));
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("leading option values are not selectors or cu verbs", () => {
    for (const args of [["exec", "--script", "s.sh", "--interp", "bash", "--help"], ["exec", "--script", "-", "-h"],
      ["exec", "--proxy", "local", "--timeout", "10", "--help"], ["spawn", "--label", "build", "--cwd", "/tmp", "-h"],
      ["watch", "-n", "2", "--until", "done", "--help"], ["edit", "h:/f", "--old", "--new", "--help"],
      ["cu", "main", "click", "--label", "batch", "--help"], ["cu", "main", "type", "win", "batch", "--help"],
      ["cu", "--out", "batch", "main", "windows", "--help"], ["cu", "batch", "windows", "--help"]]) {
      expect(helpText(args), args.join(" ")).toBe(helpText(["help", args[0]!]));
    }
    for (const args of [["cu", "batch", "--help"], ["computer", "--proxy", "local", "main", "--out", "x.png", "batch", "-h"]]) {
      expect(helpText(args), args.join(" ")).toBe(helpText(["help", "cu", "batch"]));
    }
  });

  test("help flags inside a payload or an option value are not help requests", () => {
    expect(helpText(["exec", "--json", "--help"])).toBe(helpText(["help", "exec"]));
    for (const args of [["exec", "main", "--", "foo", "--help"], ["exec", "main", "foo", "-h"], ["spawn", "main", "foo", "--help"],
      ["exec", "--script", "s.sh", "--json", "main", "-h"], ["exec", "--script=-", "main", "--help"],
      ["watch", "-n", "2", "main", "foo", "--help"], ["spawn", "--label=build", "main", "--help"],
      ["shot", "main", "--", "--help"], ["shot", "main", "--out", "-h"], ["exec", "--script", "-h", "main"],
      ["edit", "h:/f", "--old", "--help", "--new", "x"], ["edit", "h:/f", "--old", "-h", "--new", "--help"],
      ["write", "h:/f", "--content", "--help"], ["unknown", "--help"], ["__proxy-connect", "--help"]]) {
      expect(helpText(args), args.join(" ")).toBeUndefined();
    }
  });

  test("raw command and script failures pass the remote status and expose stderr without contaminating stdout", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nprintf 'partial  \\n'\nprintf 'permission denied\\n' >&2\nexit 7\n");
      const script = join(root, "task.sh");
      writeFileSync(script, "true\n");
      for (const args of [["exec", "--raw", "local", "ignored"], ["exec", "--raw", "--script", script, "local"]]) {
        const r = await runCli(args, config, bin);
        expect(r.code).toBe(7);
        expect(r.stdout).toBe("partial  \n");
        expect(r.stderr).toBe("permission denied\n");
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("jobs list and tail aliases produce JSON", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nprintf 'sample\\texited\\t7\\t123\\t100\\techo demo\\n'\n");
      const list = await runCli(["jobs", "list", "local", "--json"], config, bin);
      expect(list.code, list.stderr).toBe(0);
      expect(JSON.parse(list.stdout)[0]).toMatchObject({ host: "local", id: "sample", code: 7 });
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nprintf 'last line\\n'\n");
      for (const ref of [["local:sample"], ["local", "sample"]]) {
        const tail = await runCli(["jobs", "tail", ...ref, "--lines", "1", "--json"], config, bin);
        expect(tail.code, tail.stderr).toBe(0);
        expect(JSON.parse(tail.stdout)).toEqual({ host: "local", output: "last line\n" });
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("jobs log --tail N reads only the last N lines; plain log reads the whole spool", async () => {
    const { root, bin, config } = fixture();
    try {
      const sent = join(root, "script");
      executable(join(bin, "ssh"), `#!/bin/sh\ncat >'${sent}'\nprintf 'last line\\n'\n`);
      for (const flag of ["--tail", "-n", "--lines"]) {
        const r = await runCli(["jobs", "log", "local:sample", flag, "2", "--json"], config, bin);
        expect(r.code, r.stderr).toBe(0);
        expect(JSON.parse(r.stdout)).toEqual({ host: "local", output: "last line\n" });
        expect(readFileSync(sent, "utf8")).toContain(`tail -n 2 "$d/out"`);
      }
      const whole = await runCli(["job", "log", "local:sample"], config, bin);
      expect(whole.code, whole.stderr).toBe(0);
      expect(readFileSync(sent, "utf8")).toContain(`cat "$d/out"`);
      const bad = await runCli(["jobs", "log", "local:sample", "--tail", "0"], config, bin);
      expect(bad.code).toBe(1);
      expect(bad.stderr).toContain("-n needs an integer");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("run with a host first points at exec and never contacts the host", async () => {
    const { root, bin, config } = fixture();
    try {
      const marker = join(root, "ssh-called");
      executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
      const cases: [string[], string][] = [
        [["run", "local", "tasklist", "/v"], "fleet exec local -- tasklist /v"],
        [["run", "local", "ls", "-la"], "fleet exec local -- ls -la"],
        [["run", "local"], "fleet exec local -- <cmd…>"],
        [["run", "local", "./job.sh"], "fleet exec --script ./job.sh local"],
      ];
      for (const [args, hint] of cases) {
        const r = await runCli(args, config, bin);
        expect(r.code, args.join(" ")).toBe(1);
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain("'local' is a host");
        expect(r.stderr).toContain(hint);
        if (!hint.includes("--script")) expect(r.stderr, args.join(" ")).not.toContain("--script");
      }
      const unknown = await runCli(["run", "nightly"], config, bin);
      expect(unknown.stderr).toContain("unknown recipe 'nightly'");
      expect(unknown.stderr).not.toContain("is a host");
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("ps accepts -i and --ignore-case because FILTER already ignores case", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nexit 1\n");
      for (const flag of ["-i", "--ignore-case"]) {
        const r = await runCli(["ps", "local", flag, "crack", "--json"], config, bin);
        expect(r.stderr).not.toContain("unknown option");
        expect(JSON.parse(r.stdout)[0]).toMatchObject({ host: "local", ok: false });
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("ps truncates long command lines by default and shows full command lines with --full and --cmdline", async () => {
    const { root, bin, config } = fixture();
    try {
      const longCmd = "powershell.exe -NoProfile -NonInteractive -EncodedCommand " + "A".repeat(80) + "_UNIQUE_TAIL_MARKER";
      const out = [
        "__FLEET_PS__chain| 999",
        "__FLEET_PS__ps",
        "  4242     1  1.5  4096    05:00 alice    powershell",
        "__FLEET_PS__args",
        `  4242 ${longCmd}`,
        "__FLEET_PS__end",
      ].join("\n");
      executable(join(bin, "ssh"), `#!/bin/sh\ncat >/dev/null\nprintf '%s\n' '${out}'\n`);

      const def = await runCli(["ps", "local", "powershell"], config, bin);
      expect(def.code, def.stderr).toBe(0);
      expect(def.stdout).toContain(longCmd.slice(0, 90));
      expect(def.stdout).not.toContain("_UNIQUE_TAIL_MARKER");

      for (const flag of ["--full", "--cmdline"]) {
        const full = await runCli(["ps", "local", "powershell", flag], config, bin);
        expect(full.code, full.stderr).toBe(0);
        expect(full.stdout).toContain(longCmd);
      }

      const psHelp = helpText(["help", "ps"], false)!;
      expect(psHelp).toContain("--full");
      expect(psHelp).toContain("--cmdline");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("read --raw prints exact unnumbered bytes, respects --lines, and rejects --json", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), "#!/bin/sh\nexec /bin/bash -s\n");
      const crlfPath = join(root, "launcher.ps1");
      const crlfBody = "alpha\r\nbeta\r\ngamma";
      writeFileSync(crlfPath, crlfBody);

      const numbered = await runCli(["read", `local:${crlfPath}`], config, bin);
      expect(numbered.code, numbered.stderr).toBe(0);
      expect(numbered.stdout).toContain("anchor ");
      expect(numbered.stdout).toContain("1\talpha\n2\tbeta\n3\tgamma");

      const raw = await runCli(["read", "--raw", `local:${crlfPath}`], config, bin);
      expect(raw.code, raw.stderr).toBe(0);
      expect(raw.stdout).toBe(crlfBody);

      const slice = await runCli(["read", `local:${crlfPath}`, "--raw", "--lines", "2-3"], config, bin);
      expect(slice.code, slice.stderr).toBe(0);
      expect(slice.stdout).toBe("beta\r\ngamma");

      const openSlice = await runCli(["read", "--raw", "--lines", "2-", `local:${crlfPath}`], config, bin);
      expect(openSlice.code, openSlice.stderr).toBe(0);
      expect(openSlice.stdout).toBe("beta\r\ngamma");

      const single = await runCli(["read", "--raw", "--lines", "1", `local:${crlfPath}`], config, bin);
      expect(single.code, single.stderr).toBe(0);
      expect(single.stdout).toBe("alpha\r\n");

      const emptyPath = join(root, "empty.txt");
      writeFileSync(emptyPath, "");
      const empty = await runCli(["read", "--raw", `local:${emptyPath}`], config, bin);
      expect(empty.code, empty.stderr).toBe(0);
      expect(empty.stdout).toBe("");

      const longPath = join(root, "long.txt");
      const longBody = Buffer.from("\uFEFF" + "multibyte 🌏 with mixed endings\r\nbare LF\n".repeat(2500));
      writeFileSync(longPath, longBody);
      const longRaw = Bun.spawnSync(["bash", "-o", "pipefail", "-c", 'bun "$1" read --raw "$2" | cat', "fleet-test", cli, `local:${longPath}`], {
        env: { ...process.env, FLEET_CONFIG: config, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, FORCE_COLOR: "1" },
        timeout: RUN_CLI_DEADLINE_MS,
      });
      expect(longRaw.exitCode, longRaw.stderr.toString()).toBe(0);
      expect(longRaw.stdout.equals(longBody)).toBe(true);

      const clash = await runCli(["read", "--raw", "--json", `local:${crlfPath}`], config, bin);
      expect(clash.code).toBe(1);
      expect(JSON.parse(clash.stdout)).toEqual({ ok: false, error: "choose either --raw or --json" });

      const readHelp = helpText(["help", "read"], false)!;
      expect(readHelp).toContain("--raw");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("invalid job and tool options fail before SSH", async () => {
    const { root, bin, config } = fixture();
    try {
      const marker = join(root, "ssh-called");
      executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
      const cases = [
        ["jobs", "tail", "local:sample", "--line", "1"],
        ["jobs", "tail", "local:sample", "--lines"],
        ["jobs", "tail", "local:sample", "--lines", "1", "-n", "2"],
        ["jobs", "tail", "local:sample", "--follow", "--json"],
        ["jobs", "wait", "local:sample", "--timeout"],
        ["jobs", "wait", "local:sample", "--timeout", "--json"],
        ["jobs", "wait", "local:sample", "--timeout", "NaN"],
        ["jobs", "wait", "local:sample", "--timeout", "0.5"],
        ["jobs", "log", "local:sample", "extra"],
        ["jobs", "list", "local", "extra"],
        ["jobs", "kill", "local:sample", "--all"],
        ["tools", "status", "--typo"],
        ["tools", "sync", "--max-parallel"],
        ["exec", "--raw", "--json", "local", "true"],
        ["exec", "--timeout", "0.1", "local", "true"],
      ];
      for (const args of cases) {
        const r = await runCli(args, config, bin);
        expect(r.code, args.join(" ")).toBe(1);
        if (fleetJsonCommand(args[0], args.slice(1))) expect(JSON.parse(r.stdout).ok).toBe(false);
        else { expect(r.stderr).not.toBe(""); expect(r.stdout).toBe(""); }
      }
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  const invalidNonPassthroughCases = [
        ["edit", "local:/fixture", "--old", "before", "--new"],
        ["edit", "local:/fixture", "--old", "before", "--new", "after", "--dryrun"],
        ["edit", "local:/fixture", "--new", "after", "--old"],
        ["edit", "local:/fixture", "extra", "--old", "before"],
        ["deploy", "local", "--no-restartt"],
        ["deploy", "local", "--restart"],
        ["deploy", "local", "--no-restart", "extra"],
        ["restart", "local", "demo", "--dry-run"],
        ["reboot", "local", "--yes", "--dry-run"],
        ["bios", "local", "--yes", "extra"],
        ["switch", "local", "--to", "linux", "--yes", "--nowait"],
        ["switch", "local", "--to", "linux", "--yes", "--timeout"],
        ["switch", "local", "--to", "linux", "--yes", "--timeout", "0.5"],
        ["switch", "local", "--to", "linux", "--yes", "extra"],
        ["wait", "local", "--timout", "1"],
        ["wait", "local", "--timeout", "1", "--timeout", "2"],
        ["wait", "local", "--timeout", "0.5"],
        ["wait", "local", "--port", "0"],
        ["wait", "local", "--port", "65536"],
        ["wait", "local", "extra"],
        ["shot", "local", "--out"],
        ["shot", "local", "--grid-step", "0.5"],
        ["shot", "local", "--noopen"],
        ["screenshot", "local", "extra"],
        ["cu", "local", "shot-window", "1", "--out"],
        ["cp", "local:/fixture", "./fixture", "--recusive"],
        ["logs", "local", "demo", "-n"],
        ["logs", "local", "demo", "extra"],
        ["svc", "demo", "local", "--jso"],
        ["ls", "--json", "extra"],
        ["dt", "extra"],
        ["gpu", "--jso"],
        ["disk", "local", "extra"],
        ["ports", "local", "--jso"],
        ["ports", "local", "22", "extra"],
        ["ports", "local", " "],
        ["ports"],
        ["du", "local:/tmp", "extra"],
        ["du", "local:/tmp", "-n", "0"],
        ["du", "local:/tmp", "-n", "1.5"],
        ["du", "local:/tmp", "-n"],
        ["du", "local:/tmp", "--timeout", "0.5"],
        ["du", "local:/tmp", "--jso"],
        ["du", "/tmp"],
        ["du"],
        ["status", "local", "--jso"],
        ["top", "local", "extra"],
        ["boot", "local", "--jso"],
        ["browse", "local", "--url", "http://fixture.invalid"],
        ["doctor", "local", "extra"],
        ["ssh", "local", "extra"],
        ["run", "fixture", "extra"],
        ["completion", "bash", "extra"],
      ];
  test.each(invalidNonPassthroughCases.map((args) => ({ args })))(
    "invalid non-passthrough options fail before SSH or copying: %j", async ({ args }) => {
      const { root, bin, config } = fixture();
      try {
        const marker = join(root, "remote-called");
        for (const command of ["ssh", "scp"])
          executable(join(bin, command), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
        const result = await runCli(args, config, bin);
        expect(result.code, args.join(" ")).toBe(1);
        if (args[0] === "edit" && args.includes("--json")) expect(JSON.parse(result.stdout).ok).toBe(false);
        else { expect(result.stderr, args.join(" ")).not.toBe(""); expect(result.stdout, args.join(" ")).toBe(""); }
        expect(await Bun.file(marker).exists()).toBe(false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    },
  );

  test("ps truncates long command lines by default and shows full command lines with --full and --cmdline", async () => {
    const { root, bin, config } = fixture();
    try {
      const longCmd = "powershell.exe -NoProfile -NonInteractive -EncodedCommand " + "A".repeat(80) + "_UNIQUE_TAIL_MARKER";
      const out = [
        "__FLEET_PS__chain| 999",
        "__FLEET_PS__ps",
        "  4242     1  1.5  4096    05:00 alice    powershell",
        "__FLEET_PS__args",
        `  4242 ${longCmd}`,
        "__FLEET_PS__end",
      ].join("\n");
      executable(join(bin, "ssh"), `#!/bin/sh\ncat >/dev/null\nprintf '%s\n' '${out}'\n`);

      const def = await runCli(["ps", "local", "powershell"], config, bin);
      expect(def.code, def.stderr).toBe(0);
      expect(def.stdout).toContain(longCmd.slice(0, 90));
      expect(def.stdout).not.toContain("_UNIQUE_TAIL_MARKER");

      for (const flag of ["--full", "--cmdline"]) {
        const full = await runCli(["ps", "local", "powershell", flag], config, bin);
        expect(full.code, full.stderr).toBe(0);
        expect(full.stdout).toContain(longCmd);
      }

      const psHelp = helpText(["help", "ps"], false)!;
      expect(psHelp).toContain("--full");
      expect(psHelp).toContain("--cmdline");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("run with a local script path points at exec --script", async () => {
    const { root, config } = fixture();
    try {
      const script = join(root, "job.sh");
      writeFileSync(script, "echo hi\n");
      const result = await runCli(["run", script], config);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("unknown recipe");
      expect(result.stderr).toContain(`fleet exec --script ${script} <host>`);
      const missing = await runCli(["run", "nope"], config);
      expect(missing.stderr).not.toContain("exec --script");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("du lists the largest children as one JSON value and as text", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), "#!/bin/sh\nexec /bin/bash -s\n");
      const dir = join(root, "tree");
      mkdirSync(join(dir, "big"), { recursive: true });
      writeFileSync(join(dir, "big", "blob"), Buffer.alloc(512 * 1024, 1));
      writeFileSync(join(dir, "mid"), Buffer.alloc(128 * 1024, 1));
      writeFileSync(join(dir, "tiny"), "x");
      const json = await runCli(["du", `local:${dir}`, "-n", "2", "--json"], config, bin);
      expect(json.code, json.stderr).toBe(0);
      const [r] = JSON.parse(json.stdout);
      expect(r).toMatchObject({ host: "local", ok: true, path: dir, count: 3, measured: 3, complete: true, partial: false,
        rest: { count: 1 } });
      expect(r.entries.map((e: { name: string }) => e.name)).toEqual(["big", "mid"]);
      expect(r.total_bytes).toBe(r.entries[0].bytes + r.entries[1].bytes + r.rest.bytes);
      const text = await runCli(["du", `local:${dir}`, "-n", "2"], config, bin);
      expect(text.code, text.stderr).toBe(0);
      const lines = text.stdout.trimEnd().split("\n");
      expect(lines[0]).toMatch(/^local .*tree {2}\S+ total · 3 entries$/);
      expect(lines[1]).toMatch(/^ +\d.*[KM] {2}big\/$/);
      expect(lines[2]).toMatch(/^ +\d.*K {2}mid$/);
      expect(lines[3]).toMatch(/^ +\S+ {2}\(1 more\)$/);
      const missing = await runCli(["du", `local:${join(root, "absent")}`, "--json"], config, bin);
      expect(missing.code).toBe(1);
      expect(JSON.parse(missing.stdout)[0]).toMatchObject({ ok: false, measured: 0 });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("edit distinguishes missing replacement values and preserves literal replacement bytes", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), "#!/bin/sh\nexec /bin/bash -s\n");
      const target = join(root, "target.txt");
      await Bun.write(target, "before\n");
      const missing = await runCli(["edit", `local:${target}`, "--old", "before", "--new"], config, bin);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain("--new requires a value");
      expect(await Bun.file(target).text()).toBe("before\n");
      const trailingOld = await runCli(["edit", `local:${target}`, "--new", "after", "--old"], config, bin);
      expect(trailingOld.code).toBe(1);
      expect(trailingOld.stderr).toContain("--old requires a value");
      expect(await Bun.file(target).text()).toBe("before\n");
      const cases: { before: string; args: string[]; after: string }[] = [
        { before: "before\n", args: ["--old", "before", "--new", "$&"], after: "$&\n" },
        { before: "before before\n", args: ["--all", "--old", "before", "--new", "$&"], after: "$& $&\n" },
        { before: "before\n", args: ["--old", "before"], after: "\n" },
        { before: "before\n", args: ["--old", "before", "--new", ""], after: "\n" },
        { before: "before\n", args: ["--old", "before", "--new="], after: "\n" },
        { before: "before\n", args: ["--old", "before", "--new=--json"], after: "--json\n" },
        { before: "--json\n", args: ["--old=--json", "--new", "after"], after: "after\n" },
        { before: "--foo\n", args: ["--old", "--foo", "--new", "bar"], after: "bar\n" },
        { before: "before\n", args: ["--old", "before", "--new", "--json"], after: "--json\n" },
        { before: "-x\n", args: ["--new", "-y", "--old", "-x"], after: "-y\n" },
      ];
      for (const { before, args, after } of cases) {
        await Bun.write(target, before);
        const result = await runCli(["edit", `local:${target}`, ...args, "--json"], config, bin);
        expect(result.code, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)[0].ok).toBe(true);
        expect(await Bun.file(target).text()).toBe(after);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("tools sync validates equals-form concurrency instead of dropping it", async () => {
    const { root, bin, config } = fixture();
    try {
      const marker = join(root, "ssh-called");
      executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
      writeFileSync(config, JSON.stringify({
        hosts: { local: { ssh: "local", os: "linux" } },
        tools: { demo: { root, hosts: "local" } },
      }));
      const result = await runCli(["tools", "sync", "demo", "local", "--max-parallel=2", "--json"], config, bin);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).ok).toBe(false);
      const missingSelector = await runCli(["tools", "sync", "--all", "--json"], config, bin);
      expect(missingSelector.code).toBe(1);
      expect(JSON.parse(missingSelector.stdout).ok).toBe(false);
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Windows image commands fail when SSH succeeds without producing an artifact", async () => {
    const { root, bin, config } = fixture();
    try {
      writeFileSync(config, JSON.stringify({
        hosts: { local: { ssh: "local", os: "windows", winShell: "powershell" } },
      }));
      // shot-window resolves the target first, so the stub answers the snapshot
      // round trip and then produces no capture — the case the assertion is about.
      const snapshot = '{"apps":[{"name":"Demo","pid":1,"active":true}]}\\n__FLEET_SEP__\\n'
        + '{"windows":[{"window_id":7,"pid":1,"title":"Demo","app_name":"demo.exe",'
        + '"bounds":{"x":0,"y":0,"width":800,"height":600},"is_on_screen":true,'
        + '"minimized":false,"z_index":3}]}\\n__FLEET_SEP__\\n{"max_image_dimension":1568}\\n';
      // Windows programs travel base64-encoded inside fleet's wrapper; the stub
      // decodes them the way pwsh does before deciding what to answer.
      executable(join(bin, "ssh"),
        "#!/bin/sh\nraw=$(cat)\n"
        + "b64=$(printf '%s' \"$raw\" | sed -n \"s/.*FromBase64String('\\([^']*\\)').*/\\1/p\" | head -n 1)\n"
        + "script=$(printf '%s' \"$b64\" | base64 -d 2>/dev/null)\n"
        + "case \"$script\" in\n"
        + `  *list_apps*) printf '${snapshot}' ;;\n`
        + "  *) printf 'driver completed without output\\n' ;;\nesac\n");
      const copied = join(root, "scp-called");
      executable(join(bin, "scp"), `#!/bin/sh\ntouch '${copied}'\nexit 0\n`);
      const image = join(root, "capture.png");
      for (const args of [["shot-window", "1"], ["get_window_state", '{"pid":1,"window_id":1}']]) {
        const result = await runCli(["cu", "local", ...args, "--out", image, "--no-open"], config, bin);
        expect(result.code, result.stdout).toBe(1);
        expect(result.stderr).toContain("produced no requested");
        expect(await Bun.file(image).exists()).toBe(false);
      }
      expect(await Bun.file(copied).exists()).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("tools status fails for missing and unreachable installations", async () => {
    const { root, bin, config } = fixture();
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
      writeFileSync(config, JSON.stringify({ hosts: { local: { ssh: "local", os: "linux" } }, tools: { demo: { root, hosts: "local" } } }));
      for (const [script, state] of [
        ["#!/bin/sh\ncat >/dev/null\nexit 0\n", "missing"],
        ["#!/bin/sh\ncat >/dev/null\necho unavailable >&2\nexit 255\n", "unreachable"],
      ]) {
        executable(join(bin, "ssh"), script!);
        const r = await runCli(["tools", "status", "demo", "local", "--json"], config, bin);
        expect(r.code, r.stderr).toBe(1);
        expect(JSON.parse(r.stdout)[0].state).toBe(state);
      }
      const list = await runCli(["tools", "list", "--json"], config, bin);
      expect(list.code, list.stderr).toBe(0);
      expect(JSON.parse(list.stdout)[0].name).toBe("demo");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("jobs wait bounds a real SSH subprocess that ignores SIGTERM", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), `#!${process.execPath}\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`);
      const start = Date.now();
      const r = await runCli(["jobs", "wait", "local:sample", "--timeout", "1", "--json"], config, bin);
      expect(r.code, r.stderr).toBe(124);
      expect(JSON.parse(r.stdout).outcome).toBe("timeout");
      // A 1 s wait that ignored its bound would run into runCli's deadline; this
      // only needs to prove it stopped well short of that, even on a busy machine.
      expect(Date.now() - start).toBeLessThan(10_000);
      expect(r.stdout).not.toContain("\u001b[");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("an explicit zero exec timeout overrides the environment default", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), `#!${process.execPath}\nawait Bun.sleep(150);\nconsole.log('done');\n`);
      const env = { FLEET_EXEC_TIMEOUT: "0.05" };
      const capped = await runCli(["exec", "--raw", "local", "ignored"], config, bin, env);
      expect(capped.code).toBe(124);
      expect(capped.stderr).toContain("timed out");
      const uncapped = await runCli(["exec", "--timeout", "0", "--raw", "local", "ignored"], config, bin, env);
      expect(uncapped.code, uncapped.stderr).toBe(0);
      expect(uncapped.stdout).toBe("done\n");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("a timed-out exec keeps the output that arrived and says it timed out", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), `#!${process.execPath}\nconsole.log('partial line');\nconsole.error('warn so far');\nsetInterval(() => {}, 1000);\n`);
      const json = await runCli(["exec", "--timeout", "1", "--json", "local", "ignored"], config, bin);
      expect(json.code, json.stderr).toBe(1);
      const [r] = JSON.parse(json.stdout);
      expect(r).toMatchObject({ ok: false, code: 124, timedOut: true, stdout: "partial line\n" });
      expect(r.stderr).toContain("warn so far");
      expect(r.stderr).toContain("timed out after 1s");
      const plain = await runCli(["exec", "--timeout", "1", "local", "ignored"], config, bin);
      expect(plain.code).toBe(1);
      expect(plain.stdout).toContain("partial line");
      expect(plain.stdout + plain.stderr).toContain("timed out after 1s");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 20_000);

  test("interrupting the CLI observer leaves a detached job available for a new wait", async () => {
    const { root, bin, config } = fixture();
    let observer: ReturnType<typeof Bun.spawn> | undefined;
    let id: string | undefined;
    try {
      writeFileSync(config, JSON.stringify({ hosts: { local: { ssh: "local", os: "mac" } } }));
      executable(join(bin, "ssh"), `#!/bin/sh\nexport HOME='${root}'\nscript=$(cat)\ncase "$script" in *'echo DEAD'*) touch "$HOME/polled";; esac\nprintf '%s' "$script" | /bin/bash -s\n`);
      const launched = await runCli(["spawn", "--json", "local",
        'for i in {1..100}; do [ -f "$HOME/release" ] && break; sleep 0.05; done; printf done; exit 7'], config, bin);
      expect(launched.code, launched.stderr).toBe(0);
      id = JSON.parse(launched.stdout)[0].id;
      observer = Bun.spawn([process.execPath, cli, "jobs", "wait", `local:${id}`, "--timeout", "10", "--json"], {
        env: { ...process.env, FLEET_CONFIG: config, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
        stdin: "ignore", stdout: "ignore", stderr: "ignore",
      });
      for (let i = 0; i < 100 && !await Bun.file(join(root, "polled")).exists(); i++) await Bun.sleep(10);
      expect(await Bun.file(join(root, "polled")).exists()).toBe(true);
      observer.kill("SIGINT");
      await observer.exited;
      expect(await Bun.file(join(root, ".fleet", "jobs", id!, "exit")).exists()).toBe(false);
      writeFileSync(join(root, "release"), "");
      const resumed = await runCli(["jobs", "wait", `local:${id}`, "--timeout", "4", "--json"], config, bin);
      expect(resumed.code, resumed.stderr).toBe(7);
      expect(JSON.parse(resumed.stdout)).toMatchObject({ outcome: "exited", code: 7 });
    } finally {
      observer?.kill("SIGKILL");
      if (observer) await observer.exited;
      writeFileSync(join(root, "release"), "");
      if (id) for (let i = 0; i < 100 && !Bun.file(join(root, ".fleet", "jobs", id, "exit")).size; i++) await Bun.sleep(10);
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("exec --raw preserves trailing spaces and newlines exactly", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nprintf 'a  \\n\\n'\n");
      const result = await runCli(["exec", "--raw", "local", "ignored"], config, bin);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toBe("a  \n\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("exec --raw flushes output larger than the process pipe buffer", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\ndd if=/dev/zero bs=1000000 count=1 2>/dev/null | tr '\\000' x\n");
      const result = await runCli(["exec", "--raw", "local", "ignored"], config, bin);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout.length).toBe(1_000_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("exec rejects --interp without --script", async () => {
    const { root, config } = fixture();
    try {
      const result = await runCli(["exec", "--interp", "bash", "local", "echo ok"], config);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("--interp requires --script");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Fleet flags written right after the selector still apply", async () => {
    const { root, bin, config } = fixture();
    try {
      const program = join(root, "program");
      executable(join(bin, "ssh"), `#!/bin/sh\ncat > '${program}'\nexit 0\n`);
      const r = await runCli(["exec", "local", "--cwd", "/srv/app", "--timeout", "30", "echo ok"], config, bin);
      expect(r.code, r.stderr).toBe(0);
      const sent = await Bun.file(program).text();
      expect(sent).toContain("/srv/app");
      expect(sent).toContain("echo ok");
      expect(sent).not.toContain("--timeout");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a flag given before and after the selector, or at the end of the command, is refused", async () => {
    const { root, bin, config } = fixture();
    try {
      const marker = join(root, "ssh-called");
      executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
      const twice = await runCli(["exec", "--cwd", "/a", "local", "--cwd", "/b", "pwd"], config, bin);
      expect(twice.code).toBe(1);
      expect(twice.stderr).toContain("duplicate option: --cwd");
      const trailing = await runCli(["spawn", "local", "echo", "ok", "--cwd", "/tmp"], config, bin);
      expect(trailing.code).toBe(1);
      expect(trailing.stderr).toContain("must come BEFORE the host selector");
      const execTrailing = await runCli(["exec", "local", "make", "--cwd", "/tmp"], config, bin);
      expect(execTrailing.code).toBe(1);
      expect(execTrailing.stderr).toContain("'--cwd' must come BEFORE the host selector");
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("--script passes the tokens after the selector to the script", async () => {
    const { root, bin, config } = fixture();
    try {
      const program = join(root, "program");
      executable(join(bin, "ssh"), `#!/bin/sh\ncat > '${program}'\nexit 0\n`);
      const script = join(root, "s.sh");
      writeFileSync(script, 'printf "[%s]" "$@"\n');
      const r = await runCli(["exec", "--script", script, "local", "one", "two words"], config, bin);
      expect(r.code, r.stderr).toBe(0);
      expect(await Bun.file(program).text()).toContain("set -- 'one' 'two words'");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a --cwd the local shell expanded to this machine's home is sent relative to home", async () => {
    const { root, bin, config } = fixture();
    try {
      const program = join(root, "program");
      executable(join(bin, "ssh"), `#!/bin/sh\ncat > '${program}'\nexit 0\n`);
      const r = await runCli(["exec", "--cwd", join(root, "proj"), "local", "pwd"], config, bin, { HOME: root });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain("sending it as ~/proj");
      const sent = await Bun.file(program).text();
      expect(sent).not.toContain(join(root, "proj"));
      expect(sent).toContain("proj");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("push and pull are cp, and script points at exec --script", async () => {
    const { root, config } = fixture();
    try {
      for (const verb of ["push", "pull"]) {
        const r = await runCli([verb, "only-one-arg"], config);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain("usage: fleet cp");
      }
      const s = await runCli(["script", "local", "x.sh"], config);
      expect(s.code).toBe(1);
      expect(s.stderr).toContain("fleet exec --script");
      const h = await runCli(["pull", "--help"], config);
      expect(h.code, h.stderr).toBe(0);
      expect(h.stdout).toContain("push and pull are aliases of cp");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a PowerShell or wsl bash -c wrapper on a Windows host gets a note", async () => {
    const { root, bin, config } = fixture();
    try {
      writeFileSync(config, JSON.stringify({ hosts: { win: { ssh: "win", os: "windows", winShell: "pwsh" } } }));
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nexit 0\n");
      const env = { FLEET_WIN_SESSION: "0" };
      const ps = await runCli(["exec", "win", 'powershell -NoProfile -Command "$x = 1"'], config, bin, env);
      expect(ps.stderr).toContain("already runs PowerShell");
      const wsl = await runCli(["exec", "win", 'wsl bash -lc "echo $HOME"'], config, bin, env);
      expect(wsl.stderr).toContain("fleet exec --wsl");
      const plain = await runCli(["exec", "win", "Get-Date"], config, bin, env);
      expect(plain.stderr).not.toContain("note:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("tools status rejects an unknown tool when a selector follows it", async () => {
    const { root, config } = fixture();
    try {
      writeFileSync(config, JSON.stringify({
        hosts: { local: { ssh: "local", os: "linux" } },
        tools: { demo: { root } },
      }));
      const result = await runCli(["tools", "status", "deja", "local"], config);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("unknown tool 'deja'");
      expect(result.stderr).toContain("demo");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("tools status reads a lone word as a tool, else a selector, and refuses ambiguity", async () => {
    const { root, bin, config } = fixture();
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
      writeFileSync(config, JSON.stringify({
        hosts: { local: { ssh: "local", os: "linux" }, both: { ssh: "both", os: "linux" } },
        tools: { demo: { root, hosts: "local" }, both: { root, hosts: "local" } },
      }));
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nexit 0\n");
      const asTool = await runCli(["tools", "status", "demo", "--json"], config, bin);
      expect(asTool.code, asTool.stderr).toBe(1);
      expect(JSON.parse(asTool.stdout).map((r: { tool: string; host: string }) => `${r.tool}@${r.host}`)).toEqual(["demo@local"]);
      const asSelector = await runCli(["tools", "status", "local", "--json"], config, bin);
      expect(asSelector.code, asSelector.stderr).toBe(1);
      expect(JSON.parse(asSelector.stdout).map((r: { tool: string }) => r.tool)).toEqual(["demo", "both"]);
      const ambiguous = await runCli(["tools", "status", "both"], config, bin);
      expect(ambiguous.code).toBe(1);
      expect(ambiguous.stderr).toContain("names both a tool and a host");
      const hostOnly = await runCli(["tools", "status", "both,", "--json"], config, bin);
      expect(JSON.parse(hostOnly.stdout).map((r: { host: string }) => r.host)).toEqual(["both", "both"]);
      const neither = await runCli(["tools", "status", "deja"], config, bin);
      expect(neither.code).toBe(1);
      expect(neither.stderr).toContain("'deja' is neither a tool (tools: demo, both)");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("wait --json keeps progress off stdout", async () => {
    const { root, config } = fixture();
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    try {
      const result = await runCli([
        "wait", "probe", "--http", `http://127.0.0.1:${server.port}`,
        "--timeout", "1", "--interval", "1", "--json",
      ], config);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).ok).toBe(true);
      expect(result.stdout).not.toContain("◎");
      expect(result.stdout).not.toContain("\u001b[");
    } finally {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([false, true])("jobs wait renders an unconfirmed launch (json=%j)", async (json) => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nprintf 'STARTING:180\\n'\n");
      const result = await runCli(["jobs", "wait", "local:startup-job", ...(json ? ["--json"] : [])], config, bin);
      expect(result.code, result.stderr).toBe(1);
      expect(result.stdout).toContain("launch never recorded a PID");
      expect(result.stdout).toContain("scheduler might still start it");
      if (json) expect(JSON.parse(result.stdout)).toMatchObject({ outcome: "launch-unconfirmed", code: null });
      else expect(result.stdout).toContain("launch-unconfirmed");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 15_000);

  test("jobs wait --json keeps terminal clearing off stdout", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nprintf 'EXIT:0\\n'\n");
      const result = await runCli(["jobs", "wait", "local:done-job", "--json"], config, bin);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ outcome: "exited", code: 0 });
      expect(result.stdout).not.toContain("\u001b[");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("deploy --json emits one JSON value", async () => {
    const { root, bin, config } = fixture();
    try {
      executable(join(bin, "scp"), "#!/bin/sh\nexit 0\n");
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nprintf 'deployed\\n'\n");
      const result = await runCli(["deploy", "local", "--no-restart", "--json"], config, bin);
      expect(result.code, result.stderr).toBe(0);
      const parsed = JSON.parse(result.stdout) as Array<{ ok: boolean }>;
      expect(parsed).toHaveLength(1);
      expect(parsed[0]?.ok).toBe(true);
      expect(result.stdout).not.toContain("◎");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("svc --json exits nonzero when a service is down", async () => {
    const { root, bin, config } = fixture();
    try {
      writeFileSync(config, JSON.stringify({
        hosts: {
          local: {
            ssh: "local", os: "linux",
            services: { demo: { type: "systemd", name: "demo" } },
          },
        },
      }));
      executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nprintf inactive\n");
      const result = await runCli(["svc", "demo", "local", "--json"], config, bin);
      expect(result.code, result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)[0]).toMatchObject({ service: "demo", up: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("wait rejects conflicting conditions and status without HTTP", async () => {
    const { root, config } = fixture();
    try {
      const conflict = await runCli(["wait", "local", "--http", "http://example.test", "--port", "80"], config);
      expect(conflict.code).toBe(1);
      expect(conflict.stderr).toContain("accepts one condition");
      const orphanStatus = await runCli(["wait", "local", "--status", "204"], config);
      expect(orphanStatus.code).toBe(1);
      expect(orphanStatus.stderr).toContain("--status requires --http");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("completion data cannot execute config-key command substitutions", async () => {
  const root = mkdtempSync(join(tmpdir(), "fleet-completion-"));
  try {
    const marker = join(root, "executed");
    const cfg = {
      hosts: {
        [`host$(touch ${marker})`]: { name: "unsafe", ssh: "safe", os: "linux" },
      },
    } as FleetConfig;
    const script = completionScript(cfg, "bash")
      + "\nCOMP_WORDS=(fleet exec); COMP_CWORD=2; _fleet >/dev/null\n";
    const proc = Bun.spawn(["bash", "-s"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin.write(script);
    proc.stdin.end();
    const [stderr, code] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, stderr).toBe(0);
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("trailingFleetFlag", () => {
  const bools = ["--json", "--wsl", "--raw"];
  const valued = ["--cwd", "--timeout"];
  test("catches a fleet flag written after the command", () => {
    expect(trailingFleetFlag(["echo x", "--json"], bools, valued)).toBe("--json");
    expect(trailingFleetFlag(["echo", "hi", "--timeout", "5"], bools, valued)).toBe("--timeout");
    expect(trailingFleetFlag(["echo", "hi", "--cwd"], bools, valued)).toBe("--cwd");
  });
  test("leaves a quoted command and remote flags alone", () => {
    expect(trailingFleetFlag(["gh pr list --json number"], bools, valued)).toBeUndefined();
    expect(trailingFleetFlag(["gh", "pr", "list", "--json", "number"], bools, valued)).toBeUndefined();
    expect(trailingFleetFlag(["--json"], bools, valued)).toBeUndefined();
    expect(trailingFleetFlag(["curl", "--retry", "3"], bools, valued)).toBeUndefined();
  });
});

describe("keepsArgvBoundaries", () => {
  test("a later word the local shell quoted keeps its boundary", () => {
    expect(keepsArgvBoundaries(["bash", "-c", "mkdir -p x && echo one; echo two"])).toBe(true);
    expect(keepsArgvBoundaries(["grep", "", "file"])).toBe(true);
  });
  test("one command line, or plain words, is still joined", () => {
    expect(keepsArgvBoundaries(["cd /srv && make"])).toBe(false);
    expect(keepsArgvBoundaries(["cd /srv &&", "make all"])).toBe(false);
    expect(keepsArgvBoundaries(["echo", "hello", "world"])).toBe(false);
  });
});

test("jobs tail validates filters before routing and emits one JSON value", async () => {
  const { root, bin, config } = fixture();
  try {
    executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nprintf 'selected\\n'\n");
    for (const ref of [["local:sample"], ["local", "sample"]]) {
      const r = await runCli(["jobs", "tail", "--include", "READY", ...ref, "--exclude", "skip", "-n", "2", "--json"], config, bin);
      expect(r.code, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ host: "local", output: "selected\n" });
    }
    for (const args of [["--include"], ["--include", "READY", "--follow"], ["--exclude", "skip", "--follow"]]) {
      const r = await runCli(["jobs", "tail", "unknown:sample", ...args], config, bin);
      expect(r.code).toBe(1);
      expect(r.stderr).not.toContain("unknown host");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a job address printed by jobs list opens the same job in jobs log; a malformed one is refused", async () => {
  const { root, bin, config } = fixture();
  try {
    const home = join(root, "home");
    const spool = join(home, ".fleet", "jobs", "addr-job");
    mkdirSync(spool, { recursive: true });
    writeFileSync(join(spool, "cmd"), "echo fixture");
    writeFileSync(join(spool, "out"), "fixture output\n");
    writeFileSync(join(spool, "exit"), "0\n");
    executable(join(bin, "ssh"), `#!/bin/sh\nHOME='${home}' exec bash\n`);
    const list = await runCli(["jobs", "list", "local", "--json"], config, bin);
    expect(list.code, list.stderr).toBe(0);
    const [row] = JSON.parse(list.stdout);
    expect(row).toMatchObject({ host: "local", id: "addr-job", address: "fleet://local/job/addr-job" });
    const text = await runCli(["jobs", "list", "local"], config, bin);
    expect(text.stdout).toContain(row.address);
    const byAddress = await runCli(["jobs", "log", row.address, "--json"], config, bin);
    const byRef = await runCli(["jobs", "log", "local:addr-job", "--json"], config, bin);
    expect(byAddress.code, byAddress.stderr).toBe(0);
    expect(JSON.parse(byAddress.stdout)).toEqual(JSON.parse(byRef.stdout));
    expect(JSON.parse(byAddress.stdout).output).toBe("fixture output\n");
    for (const bad of ["fleet://local/jobs/addr-job", "fleet://local/job/Addr", "fleet:///job/addr-job", "fleet://local/job/addr-job#x"]) {
      const r = await runCli(["jobs", "log", bad], config, bin);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("usage: fleet://<host>/job/<id>");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("exec argv preserves bash -c as one argument", async () => {
  const { root, bin, config } = fixture();
  try {
    executable(join(bin, "ssh"), "#!/bin/sh\nexec bash\n");
    const r = await runCli(["exec", "--argv", "--raw", "local", "--", "bash", "-c", "printf '%s|%s' \"$1\" \"$2\"", "ignored", "two words", ""], config, bin);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("two words|");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("exec argv does not consume payload help json proxy or timeout flags", async () => {
  const { root, bin, config } = fixture();
  try {
    executable(join(bin, "ssh"), "#!/bin/sh\nexec bash\n");
    const args = ["--help", "--json", "--proxy", "payload", "--timeout", "7"];
    const r = await runCli(["exec", "--argv", "--raw", "local", "--", "printf", "%s\\n", ...args], config, bin);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe(args.join("\n") + "\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("argv conflicts with script and interp before stdin or routing", async () => {
  const { root, config } = fixture();
  try {
    for (const mode of [["--script", "-"], ["--interp", "bash"]]) {
      const r = await runCli(["exec", "--argv", ...mode, "unknown", "--", "true"], config);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("--argv cannot");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("service json retains host status and raw logs preserve stdout", async () => {
  const { root, bin, config } = fixture();
  try {
    executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nprintf 'partial  '\nprintf 'fixture failure\\n' >&2\nexit 7\n");
    for (const verb of ["restart", "logs", "svc"]) {
      const r = await runCli([verb, "local", "--unit", "fixture.service", "--type", "systemd", "--json"], config, bin);
      expect(r.code).toBe(1);
      const rows = JSON.parse(r.stdout);
      expect(rows[0].host).toBe("local");
      if (verb !== "svc") expect(rows[0].result).toMatchObject({ ok: false, code: 7, stdout: "partial  " });
      else expect(rows[0].up).toBe(false);
    }
    const raw = await runCli(["logs", "local", "--unit", "fixture.service", "--type", "systemd", "--raw"], config, bin);
    expect(raw.stdout).toBe("partial  ");
    expect(raw.stderr).toBe("fixture failure\n");
    for (const args of [["--raw", "--json"], ["alias"], ["--type", "bogus"]]) {
      const r = await runCli(["logs", "unknown", "--unit", "fixture", "--type", "systemd", ...args], config, bin);
      expect(r.code).toBe(1);
      expect(r.stderr).not.toContain("unknown host");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("logs follow streams one host without a pty and validates before routing", async () => {
  const { root, bin, config } = fixture();
  try {
    const argv = join(root, "argv");
    executable(join(bin, "ssh"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argv}'\nprintf 'line one\\n'\nexit 0\n`);
    const r = await runCli(["logs", "local", "--unit", "fixture.service", "--type", "systemd", "-f", "-n", "5"], config, bin);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("line one\n");
    const sent = readFileSync(argv, "utf8");
    expect(sent).toContain("-T\n");
    expect(sent).toContain("journalctl -u '\\''fixture.service'\\'' -n 5 -f --no-pager");
    for (const args of [["-f", "--json"], ["--follow", "--json"], ["-f", "--follow"]]) {
      const bad = await runCli(["logs", "unknown", "--unit", "fixture", "--type", "systemd", ...args], config, bin);
      expect(bad.code).toBe(1);
      expect(bad.stderr + bad.stdout).not.toContain("unknown host");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("reboot wait validates timeout and confirmation before mutation", async () => {
  const { root, bin, config } = fixture();
  try {
    const marker = join(root, "calls");
    executable(join(bin, "ssh"), `#!/bin/sh\nprintf x >> '${marker}'\ncat >/dev/null\nprintf 'ok\\n'\nexit 0\n`);
    for (const flags of [["--wait"], ["--yes", "--wait", "--timeout"], ["--yes", "--wait", "--timeout", "1.5"], ["--yes", "--timeout", "1"]]) {
      const r = await runCli(["reboot", "local", ...flags], config, bin);
      expect(r.code).toBe(1);
      expect(await Bun.file(marker).exists()).toBe(false);
    }
    const timeout = await runCli(["reboot", "local", "--yes", "--wait", "--timeout", "1"], config, bin);
    expect(timeout.code).toBe(1);
    expect(timeout.stdout).toContain("waiting-down");
    expect(timeout.stdout).not.toContain("rebooting");
    expect(timeout.stdout).not.toContain("ready");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("json failures cover missing config unknown selector invalid option and incompatible options", async () => {
  const { root, bin, config } = fixture();
  try {
    const marker = join(root, "ssh-called");
    executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
    const cases = [
      { args: ["exec", "--json", "unknown", "secret-command"], config: join(root, "missing") },
      { args: ["exec", "--json", "unknown", "secret-command"], config },
      { args: ["exec", "--json", "--unknown", "secret-value"], config },
      { args: ["exec", "--json", "--raw", "local", "secret-command"], config },
      { args: ["spawn", "--json", "unknown", "secret-command"], config },
      { args: ["jobs", "tail", "unknown:sample", "--json", "--lines", "1.5"], config },
      { args: ["cp", "--json"], config },
      { args: ["edit", "--json", "local:/fixture", "--old", "secret-value"], config: join(root, "missing") },
      { args: ["tools", "sync", "--json", "--unknown"], config },
      { args: ["exec", "--proxy", "fixture-proxy", "--json", "unknown", "secret-command"], config: join(root, "missing") },
    ];
    for (const c of cases) {
      const r = await runCli(c.args, c.config, bin, { FORCE_COLOR: "1" });
      expect(r.code).toBe(1);
      const value = JSON.parse(r.stdout);
      expect(value).toMatchObject({ ok: false, command: c.args[0] });
      expect(typeof value.error.code).toBe("string");
      expect(typeof value.error.message).toBe("string");
      expect(r.stdout + r.stderr).not.toMatch(/secret-command|secret-value|\x1b/);
    }
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("payload json does not enable Fleet error envelopes", async () => {
  const { root } = fixture();
  try {
    const cases = [
      ["exec", "unknown", "--", "program", "--json"],
      ["exec", "unknown", "program", "--json"],
      ["exec", "unknown", "--proxy", "payload", "--json"],
      ["exec", "unknown", "program --json"],
      ["exec", "--script", "script.sh", "unknown", "--", "--json"],
      ["exec", "--script=--json", "unknown"],
      ["exec", "--argv", "unknown", "--", "program", "--json"],
      ["exec", "--proxy", "fixture", "unknown", "--", "program", "--json"],
      ["spawn", "unknown", "program", "--json"],
      ["edit", "--new=--json", "unknown:/file"],
      ["exec", "--cwd=--json", "unknown", "true"],
    ];
    for (const args of cases) {
      const r = await runCli(args, join(root, "missing"));
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).not.toBe("");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("json host failures preserve existing result arrays and exit statuses", async () => {
  const { root, bin, config } = fixture();
  try {
    executable(join(bin, "ssh"), "#!/bin/sh\ncat >/dev/null\nprintf 'partial\\n'\nprintf 'failed\\n' >&2\nexit 7\n");
    const r = await runCli(["exec", "--json", "local", "true"], config, bin);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual([{ host: "local", ok: false, code: 7, stdout: "partial\n", stderr: "failed" }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

describe("webcam CLI", () => {
  test("JSON ownership preserves values and reports incompatible stream options", async () => {
    expect(fleetJsonCommand("webcam", ["camera", "--stream", "--json"])).toBe("webcam");
    expect(fleetJsonCommand("webcam", ["--device=--json", "camera"])).toBeUndefined();
    expect(fleetJsonCommand("webcam", ["--out", "--json", "camera"])).toBe("webcam");
    const { root, bin, config } = fixture();
    try {
      for (const args of [
        ["--stream", "--json"], ["stream", "--json"], ["live", "--json"],
        ["--list", "--stream", "--json"], ["--list", "--device", "Camera", "--json"],
        ["--fps", "24", "--json"], ["--stream", "--fps", "--json"], ["--unknown", "--json"],
      ]) {
        const r = await runCli(["webcam", "local", ...args], config, bin);
        expect(r.code, args.join(" ")).toBe(1);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, command: "webcam", error: { code: "INVALID_ARGUMENT" } });
        expect(r.stderr).toBe("");
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("invalid webcam values fail before configured route probing", async () => {
    const { root, bin, config } = fixture();
    try {
      const marker = join(root, "ssh-called");
      executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
      writeFileSync(config, JSON.stringify({ hosts: { camera: { ssh: "fake-camera", os: "linux" } }, groups: { route: ["camera"] } }));
      for (const args of [
        ["--stream", "--window", "--fps", "0"], ["--stream", "--window", "--fps", "61"],
        ["--stream", "--window", "--fps", "1.5"], ["--stream", "--window", "--width", "4294967296"],
        ["--stream", "--window", "--for", "0.5"], ["--stream", "--window", "--for", "2147484"],
        ["--stream", "--vo", "invalid"], ["--out", "photo.jpg"],
      ]) {
        const r = await runCli(["webcam", "route", ...args], config, bin);
        expect(r.code, args.join(" ")).toBe(1);
        expect(r.stderr).not.toContain("ssh");
      }
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("stream and live positional aliases work on either side of a host", async () => {
    const { root, bin, config } = fixture();
    try {
      writeFileSync(config, JSON.stringify({ hosts: { camera: { ssh: "fake-camera", os: "linux" } } }));
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
      const escaped = [...png].map(byte => `\\${byte.toString(8).padStart(3, "0")}`).join("");
      executable(join(bin, "ssh"), `#!/bin/sh\nprintf '${escaped}'\n`);
      for (const verb of ["stream", "live"]) {
        for (const positionals of [[verb, "camera"], ["camera", verb]]) {
          const r = await runCli(["webcam", ...positionals, "--device", "/dev/video0", "--vo", "kitty"], config, bin);
          expect(r.code, r.stderr).toBe(0);
          expect(r.stdout).toContain("a=T,f=100");
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("feature gates in the CLI", () => {
  test("disabled commands exit 1 without starting ssh, with one JSON value under --json", async () => {
    const { root, bin, config } = fixture();
    try {
      writeFileSync(config, JSON.stringify({ hosts: { box: { ssh: "fake-box", os: "linux", disable: ["exec", "cu", "shot"] } } }));
      const marker = join(root, "ssh-called");
      executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
      for (const [args, feature] of [
        [["exec", "box", "true"], "exec"], [["cu", "box", "get_screen_size"], "cu"],
        [["ssh", "box"], "exec"], [["shot", "box", "--list"], "shot"],
      ] as const) {
        const r = await runCli([...args], config, bin);
        expect(r.code, args.join(" ")).toBe(1);
        expect(r.stderr).toContain(`${feature} is disabled on box`);
      }
      const json = await runCli(["exec", "--json", "box", "true"], config, bin);
      expect(json.code).toBe(1);
      expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, command: "exec", error: { code: "FEATURE_DISABLED" } });
      expect(() => readFileSync(marker)).toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("cu task refuses a host whose ai follows a disabled shot, before any ssh", async () => {
    const { root, bin, config } = fixture();
    try {
      writeFileSync(config, JSON.stringify({ hosts: { box: { ssh: "fake-box", os: "linux", disable: ["shot"] } } }));
      const marker = join(root, "ssh-called");
      executable(join(bin, "ssh"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
      const r = await runCli(["cu", "box", "task", "Notes", "write hi", "--verify", "hi is shown"], config, bin);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("ai is disabled on box by the fleet config, which refuses shot there");
      expect(() => readFileSync(marker)).toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
