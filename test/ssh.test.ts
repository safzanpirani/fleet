import { test, expect, describe, spyOn } from "bun:test";
import { bashEsc, bashPathAssignment, buildArgs, exec, execStream, localOperand, scp, scpPull, scpRemotePath, sshDiagnose } from "../src/ssh.ts";
import type { Host } from "../src/config.ts";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const linux: Host = { name: "vps", ssh: "vps", os: "linux" };
const win: Host = { name: "winbox", ssh: "winbox", os: "windows" };

const decodeUtf16le = (b64: string) => Buffer.from(b64, "base64").toString("utf16le");
// pull the value passed to a flag in an argv array
const valAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1]!;

// The whole point of fleet: nasty characters must NEVER appear unescaped on the
// ssh command line — they ride inside a base64 blob (windows) or stdin (linux).
const NASTY = `echo "a & b | c"; rm -rf $HOME && printf '%q\\n' 'x'`;

describe("buildArgs — linux (bash over stdin)", () => {
  test("command goes to stdin, not the argv", () => {
    const { args, stdin } = buildArgs(linux, NASTY, "bash");
    expect(args[0]).toBe("ssh");
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("ConnectTimeout=15");
    expect(args.slice(-3)).toEqual(["vps", "bash", "-ls"]);
    expect(args.join(" ")).not.toContain("rm -rf");          // nothing leaks onto the command line
    expect(new TextDecoder().decode(stdin!)).toBe(NASTY + "\n");
  });

  test("ssh argv enables connection multiplexing by default", () => {
    const { args } = buildArgs(linux, "true", "bash");
    expect(args).toContain("ControlMaster=auto");
    expect(args.some((a) => a.startsWith("ControlPath="))).toBe(true);
    expect(args).toContain("ControlPersist=60s");
    // control options come before the host/command, never replacing them
    expect(args.slice(-2)).toEqual(["bash", "-ls"]);
  });

  test("fresh exec disables mux but keeps configured forwards", () => {
    const { args } = buildArgs(linux, "true", "bash", "powershell", undefined, true);
    expect(args).toContain("ControlPath=none");
    expect(args).not.toContain("ClearAllForwardings=yes");
  });

  test("FLEET_NO_SSH_MUX=1 disables multiplexing", async () => {
    const snippet = `
      import { buildArgs } from "${import.meta.dir}/../src/ssh.ts";
      const { args } = buildArgs({ name: "h", ssh: "h", os: "linux" }, "true", "bash");
      console.log(JSON.stringify(args.filter(a => a.startsWith("Control"))));
    `;
    const proc = Bun.spawn(["bun", "-e", snippet], {
      env: { ...process.env, FLEET_NO_SSH_MUX: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const out = (await new Response(proc.stdout).text()).trim();
    await proc.exited;
    expect(JSON.parse(out)).toEqual(["ControlMaster=no", "ControlPath=none"]);
  });

  test("--cwd prepends a fail-fast cd, still only via stdin", () => {
    const { args, stdin } = buildArgs(linux, "ls", "bash", "powershell", "/srv/app");
    const script = new TextDecoder().decode(stdin!);
    expect(script).toContain("fleet_cwd='/srv/app'");
    expect(script).toContain('cd -- "$fleet_cwd"');
    expect(script).toContain("exit 127");                     // missing dir fails fast
    expect(script.endsWith("ls\n")).toBe(true);
    expect(args.join(" ")).not.toContain("/srv/app");
  });

  test("--cwd expands a leading home shorthand after safe assignment", () => {
    const built = buildArgs(linux, "pwd", "auto", "powershell", "~/app");
    const script = new TextDecoder().decode(built.stdin!);
    expect(script).toContain(`fleet_cwd='~/app'`);
    expect(script).toContain('fleet_cwd="$HOME/${fleet_cwd#\\~/}"');
    expect(script).toContain('cd -- "$fleet_cwd"');
  });

  test("single quotes in cwd are escaped", () => {
    const { stdin } = buildArgs(linux, "ls", "bash", "powershell", "/srv/o'brien");
    expect(new TextDecoder().decode(stdin!)).toContain(`fleet_cwd='/srv/o'\\''brien'`);
  });
});

describe("bashPathAssignment", () => {
  test("expands only a leading tilde and preserves quoted path bytes", () => {
    const script = bashPathAssignment("p", "~/a b/'c");
    expect(script).toContain(`p='~/a b/'\\''c'`);
    expect(script).toContain('p="$HOME/${p#\\~/}"');
  });

  test("the generated shell expands home shorthand", async () => {
    const proc = Bun.spawn(["bash"], {
      env: { ...process.env, HOME: "/tmp/fleet-home" },
      stdin: new TextEncoder().encode(bashPathAssignment("p", "~/app") + '\nprintf "%s\\n" "$p"\n'),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, stderr).toBe(0);
    expect(stdout).toBe("/tmp/fleet-home/app\n");
  });
});

describe("buildArgs — windows (program over stdin)", () => {
  test("native PowerShell command stays out of argv", () => {
    const { args, stdin } = buildArgs(win, NASTY, "powershell");
    expect(args.slice(-2)).toEqual(["-Command", "-"]);
    expect(args).toContain("-NonInteractive");
    expect(args.join(" ")).not.toContain("rm -rf");
    expect(new TextDecoder().decode(stdin!)).toBe(NASTY + "\n\n");
  });

  test("terminates final PowerShell multiline statements with an empty line", () => {
    for (const command of [
      "Write-Output @'\nhello\n'@",
      "if ($true) {\n  Write-Output 'done'\n}",
    ]) {
      const { args, stdin } = buildArgs(win, command, "powershell");
      expect(new TextDecoder().decode(stdin!)).toBe(command + "\n\n");
      expect(args.join(" ")).not.toContain(command);
    }
  });

  test("large scripts and secrets stay entirely in stdin", () => {
    const secret = "SECRET_SENTINEL_" + "x".repeat(40_000);
    const { args, stdin } = buildArgs(win, `Write-Output '${secret}'`, "powershell");
    expect(args.join(" ")).not.toContain("SECRET_SENTINEL");
    expect(new TextDecoder().decode(stdin!)).toContain(secret);
  });

  test("uses the chosen winBin", () =>
    expect(buildArgs(win, "x", "powershell", "pwsh").args).toContain("pwsh"));

  test("a configured pwsh host executes without Windows PowerShell discovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-ssh-test-"));
    try {
      const fakeSsh = join(dir, "ssh");
      writeFileSync(fakeSsh, `#!/bin/sh
case "$*" in
  *powershell*) exit 127 ;;
  *pwsh*) printf ok; exit 0 ;;
  *) exit 2 ;;
esac
`);
      chmodSync(fakeSsh, 0o755);
      const snippet = `
        import { exec } from "${import.meta.dir}/../src/ssh.ts";
        const result = await exec(
          { name: "win", ssh: "win", os: "windows", winShell: "pwsh" },
          "Write-Output ok",
        );
        console.log(JSON.stringify(result));
        process.exit(result.ok ? 0 : 1);
      `;
      const proc = Bun.spawn(["bun", "-e", snippet], {
        env: { ...process.env, PATH: dir + delimiter + (process.env.PATH ?? "") },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, stderr).toBe(0);
      expect(JSON.parse(stdout).stdout).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--cwd wraps with Set-Location -LiteralPath, quotes doubled", () => {
    const built = buildArgs(win, "dir", "powershell", "powershell", `C:\\o'brien`);
    const script = new TextDecoder().decode(built.stdin!);
    expect(script).toContain(`Set-Location -LiteralPath 'C:\\o''brien' -ErrorAction Stop`);
    expect(script).toContain("dir");
  });
});

describe("buildArgs — wsl (bash inside windows)", () => {
  test("keeps only a fixed WSL wrapper in argv and sends bash over stdin", () => {
    const built = buildArgs(win, "uname -a", "wsl");
    const inner = decodeUtf16le(valAfter(built.args, "-EncodedCommand"));
    expect(inner).toContain("wsl -d 'Ubuntu' -- bash -s");
    expect(built.args.join(" ")).not.toContain("uname -a");
    expect(new TextDecoder().decode(built.stdin!)).toBe("uname -a\n");
  });

  test("wslRoot runs the fixed wrapper as root, script still over stdin", () => {
    const built = buildArgs(win, "apt-get update", "wsl", "powershell", undefined, false, true);
    const inner = decodeUtf16le(valAfter(built.args, "-EncodedCommand"));
    expect(inner).toContain("wsl -d 'Ubuntu' -u root -- bash -s");
    expect(built.args.join(" ")).not.toContain("apt-get");
    expect(new TextDecoder().decode(built.stdin!)).toBe("apt-get update\n");
  });

  test("honors a custom wsl distro", () =>
    expect(decodeUtf16le(valAfter(buildArgs({ ...win, wsl: "Debian" }, "x", "wsl").args, "-EncodedCommand")))
      .toContain("wsl -d 'Debian'"));

  test("a hostile distro name is quoted for PowerShell", () =>
    expect(decodeUtf16le(valAfter(buildArgs({ ...win, wsl: "U'b; rm -rf /" }, "x", "wsl").args, "-EncodedCommand")))
      .toContain(`wsl -d 'U''b; rm -rf /'`));
});

describe("Windows scp paths", () => {
  test("normalizes only the remote side of Windows copies", () => {
    expect(scpRemotePath(linux, String.raw`dir\literal`)).toBe(String.raw`dir\literal`);
    expect(scpRemotePath(linux, "/C:/x")).toBe("/C:/x");
  });

  test("a drive path in either slash form becomes the absolute SFTP form", () => {
    expect(scpRemotePath(win, "D:\\Downloads\\clip.mp4")).toBe("/D:/Downloads/clip.mp4");
    expect(scpRemotePath(win, "C:/Windows/win.ini")).toBe("/C:/Windows/win.ini");
    expect(scpRemotePath(win, "c:\\")).toBe("/c:/");
    expect(scpRemotePath(win, "D:")).toBe("/D:");
    expect(scpRemotePath(win, "D:\\Some Dir\\")).toBe("/D:/Some Dir/");
  });

  test("home-relative, relative and already-absolute Windows paths keep their meaning", () => {
    expect(scpRemotePath(win, "~\\dir\\a.txt")).toBe("~/dir/a.txt");
    expect(scpRemotePath(win, "out\\a.txt")).toBe("out/a.txt");
    expect(scpRemotePath(win, "/C:/Users/me/a.txt")).toBe("/C:/Users/me/a.txt");
    expect(scpRemotePath(win, "C:a.txt")).toBe("C:a.txt");
  });
});

describe("copier operands", () => {
  /** Run one copy with Bun.spawn stubbed and return the copier's argv. */
  async function copierArgv(run: () => Promise<unknown>): Promise<string[]> {
    const done = Bun.spawn(["true"], { stdout: "pipe", stderr: "pipe" });
    await done.exited;
    const spawn = spyOn(Bun, "spawn").mockReturnValue(done);
    try {
      await run();
      return spawn.mock.calls[0]![0] as string[];
    } finally { spawn.mockRestore(); }
  }
  const afterDashes = (argv: string[]) => argv.slice(argv.indexOf("--") + 1);
  const beforeDashes = (argv: string[]) => argv.slice(0, argv.indexOf("--"));

  test("a leading-dash local source is an operand after --, never an scp option", async () => {
    const argv = await copierArgv(() => scp(linux, ["-S./payload", "a:b", "/abs/-x"], "/tmp/dst"));
    expect(argv[0]).toBe("scp");
    expect(argv).toContain("--");
    expect(beforeDashes(argv).some((a) => a.includes("payload"))).toBe(false);
    expect(afterDashes(argv)).toEqual(["./-S./payload", "./a:b", "/abs/-x", "vps:/tmp/dst"]);
  });

  test("a pull's local destination and recursive flag stay on their sides of --", async () => {
    const argv = await copierArgv(() => scpPull(linux, "/var/log/x", "-oProxyCommand=evil", true));
    expect(beforeDashes(argv)).toContain("-r");
    expect(afterDashes(argv)).toEqual(["vps:/var/log/x", "./-oProxyCommand=evil"]);
  });

  test("rsync gets the same separator", async () => {
    const argv = await copierArgv(() => scp(linux, "-e./payload", "dst", false, { resume: true }));
    expect(argv[0]).toBe("rsync");
    expect(beforeDashes(argv).some((a) => a.includes("payload"))).toBe(false);
    // openrsync quotes the remote path for the remote shell; GNU rsync does not.
    expect(afterDashes(argv)).toEqual(["./-e./payload", expect.stringMatching(/^vps:'?dst'?$/)]);
  });

  test("absolute and Windows drive paths are left alone", () => {
    expect(localOperand("/a:b")).toBe("/a:b");
    expect(localOperand("plain/file")).toBe("plain/file");
    expect(localOperand("C:\\Users\\me\\f", "win32")).toBe("C:\\Users\\me\\f");
    expect(localOperand("C:\\Users\\me\\f", "darwin")).toBe("./C:\\Users\\me\\f");
    expect(localOperand("-x", "win32")).toBe("./-x");
  });
});

test("streamed commands retain their arguments through the remote shell", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-stream-"));
  const log = join(dir, "job's output");
  writeFileSync(log, "first\nlast line\n");
  // SSH joins remote argv into one shell command; replay that boundary locally.
  const completed = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
  await completed.exited;
  const spawn = spyOn(Bun, "spawn").mockReturnValue(completed);
  let remoteCommand = "";
  try {
    await execStream(linux, `tail -n 1 '${bashEsc(log)}'`);
    const argv = spawn.mock.calls[0]![0] as string[];
    remoteCommand = argv.slice(argv.indexOf(linux.ssh) + 1).join(" ");
  } finally { spawn.mockRestore(); }
  try {
    const replay = Bun.spawn(["sh", "-c", remoteCommand], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(replay.stdout).text(), new Response(replay.stderr).text(), replay.exited,
    ]);
    expect(code, stderr).toBe(0);
    expect(stdout).toBe("last line\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Windows streamed commands bypass multiplexing for the encoded argv", async () => {
  const completed = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
  await completed.exited;
  const spawn = spyOn(Bun, "spawn").mockReturnValue(completed);
  const script = `#${"x".repeat(8_000)}\nWrite-Output ok`;
  try {
    expect(await execStream(win, script)).toBe(0);
    const argv = spawn.mock.calls[0]![0] as string[];
    expect(argv).toContain("ControlMaster=no");
    expect(argv).toContain("ControlPath=none");
    expect(argv).not.toContain("ControlMaster=auto");
    expect(argv).not.toContain("ClearAllForwardings=yes");
    expect(decodeUtf16le(valAfter(argv, "-EncodedCommand"))).toBe(script);
  } finally { spawn.mockRestore(); }
});

describe("stripClixml", () => {
  const { stripClixml } = require("../src/ssh.ts");
  const blob = `#< CLIXML
<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN><MS><I64 N="SourceId">1</I64><PR N="Record"><AV>Preparing modules for first use.</AV><AI>0</AI><Nil /><PI>-1</PI><PC>-1</PC><T>Completed</T><SR>-1</SR><SD> </SD></PR></MS></Obj><S S="Error">boom : oops_x000D__x000A_</S><S S="Error">    + CategoryInfo &lt;none&gt;_x000D__x000A_</S></Objs>`;
  test("decodes Error stream, drops progress records", () => {
    const out = stripClixml(blob);
    expect(out).toContain("boom : oops");
    expect(out).toContain("<none>");
    expect(out).not.toContain("CLIXML");
    expect(out).not.toContain("Preparing modules");
  });
  test("decodes complete errors even if the last envelope is truncated", () => {
    const progress = '#< CLIXML\r\n<Objs><S S="progress">loading</S></Objs>';
    const truncated = '#< CLIXML\r\n<Objs><S S="Error">service access denied</S><Obj S="progress"';
    expect(stripClixml(progress + truncated)).toBe("service access denied");
  });
  test("preserves SSH diagnostics after a truncated CLIXML envelope", () => {
    const truncated = '#< CLIXML\r\n<Objs><S S="Error">service access denied</S><Obj S="progress"\r\n';
    const ssh = 'ssh: connection reset by peer\r\nConnection closed by UNKNOWN port 65535\r\n';
    expect(stripClixml(truncated + ssh)).toBe("service access denied\nssh: connection reset by peer\nConnection closed by UNKNOWN port 65535");
  });
  test("passes non-CLIXML stderr through untouched", () => {
    expect(stripClixml("plain error text")).toBe("plain error text");
  });
});

describe("probe deadline cleanup", () => {
  test("doctor bounds a hung SSH process and pipe inherited after SSH exits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-doctor-deadline-"));
    const childPidFile = join(dir, "child-pid");
    const readyFile = join(dir, "ready");
    try {
      for (const inheritedPipe of [false, true]) {
        rmSync(readyFile, { force: true });
        const script = 'printf "diagnostic started\\n" >&2\n' + (inheritedPipe
          ? 'sleep 10 &\nprintf "%s" "$!" > "$FLEET_TEST_CHILD_PID"\nprintf ready > "$FLEET_TEST_READY"\nexit 0\n'
          : 'printf ready > "$FLEET_TEST_READY"\nexec sleep 10\n');
        const proc = Bun.spawn(["sh", "-c", script], {
          env: { ...process.env, FLEET_TEST_CHILD_PID: childPidFile, FLEET_TEST_READY: readyFile },
          stdout: "pipe", stderr: "pipe",
        });
        try {
          // Start the diagnostic deadline only after fixture output exists.
          // Otherwise a loaded machine can kill sh before its first printf.
          const readyDeadline = performance.now() + 2000;
          while (!await Bun.file(readyFile).exists() && performance.now() < readyDeadline) await Bun.sleep(5);
          expect(await Bun.file(readyFile).exists()).toBe(true);
          if (inheritedPipe) expect(await proc.exited).toBe(0);
          const spawn = spyOn(Bun, "spawn").mockReturnValue(proc);
          try {
            const started = performance.now();
            const result = await sshDiagnose(linux, 0.2);
            expect(result.ok).toBe(false);
            expect(result.stderr).toContain("diagnostic started");
            expect(result.stderr).toContain("SSH diagnosis timed out");
            expect(performance.now() - started).toBeLessThan(1500);
          } finally { spawn.mockRestore(); }
          if (inheritedPipe) {
            // It returned by cancelling inherited pipes, not by waiting for EOF.
            const childPid = Number(await Bun.file(childPidFile).text());
            expect(() => process.kill(childPid, 0)).not.toThrow();
          }
        } finally {
          proc.kill("SIGKILL");
          await proc.exited;
        }
      }
    } finally {
      if (await Bun.file(childPidFile).exists()) {
        const pid = Number(await Bun.file(childPidFile).text());
        try { process.kill(pid, "SIGKILL"); } catch { /* fixture already ended */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);

  test("a successful fast probe clears its long timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-probe-test-"));
    try {
      const fakeSsh = join(dir, "ssh");
      writeFileSync(fakeSsh, "#!/bin/sh\nprintf ok\n");
      chmodSync(fakeSsh, 0o755);
      const snippet = `
        import { probe } from "${import.meta.dir}/../src/ssh.ts";
        const start = performance.now();
        const ok = await probe({ name: "h", ssh: "h", os: "linux" }, 1500);
        console.log(JSON.stringify({ ok, elapsed: performance.now() - start }));
      `;
      const started = performance.now();
      const proc = Bun.spawn(["bun", "-e", snippet], {
        env: { ...process.env, PATH: dir + delimiter + (process.env.PATH ?? "") },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, stderr).toBe(0);
      expect(JSON.parse(stdout).ok).toBe(true);
      expect(performance.now() - started).toBeLessThan(1000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a capped probe lets fleet exit while a mux master still holds the ssh pipe", async () => {
    // A ControlMaster keeps a killed mux client's stdout until the remote
    // command ends. On a stalled master that is minutes, and an uncancelled
    // read kept `fleet boot --entries` alive long after it had finished.
    const dir = mkdtempSync(join(tmpdir(), "fleet-probe-linger-"));
    const holderPid = join(dir, "holder-pid");
    try {
      const fakeSsh = join(dir, "ssh");
      writeFileSync(fakeSsh, `#!/bin/sh\nsleep 20 &\nprintf "%s" "$!" > "${holderPid}"\nexec sleep 20\n`);
      chmodSync(fakeSsh, 0o755);
      const script = join(dir, "probe.ts"), out = join(dir, "out");
      writeFileSync(script, `
        import { probe } from "${import.meta.dir}/../src/ssh.ts";
        console.log(await probe({ name: "h", ssh: "h", os: "linux" }, 300));
      `);
      // Piped like `fleet boot winbox --entries | tail`, where the stall showed.
      const started = performance.now();
      const proc = Bun.spawn(["sh", "-c", `"${process.execPath}" "${script}" | cat > "${out}"`], {
        env: { ...process.env, PATH: dir + delimiter + (process.env.PATH ?? "") },
        stdout: "ignore", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL",
      });
      const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(code, stderr).toBe(0);
      expect((await Bun.file(out).text()).trim()).toBe("false");
      expect(performance.now() - started).toBeLessThan(5000);
    } finally {
      if (await Bun.file(holderPid).exists()) {
        try { process.kill(Number(await Bun.file(holderPid).text()), "SIGKILL"); } catch { /* already ended */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("a failed ssh process cannot claim reachability by printing 'not ok'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-probe-fail-"));
    try {
      const fakeSsh = join(dir, "ssh");
      writeFileSync(fakeSsh, "#!/bin/sh\nprintf 'not ok\\n'\nexit 255\n");
      chmodSync(fakeSsh, 0o755);
      const snippet = `
        import { probe } from "${import.meta.dir}/../src/ssh.ts";
        console.log(await probe({ name: "h", ssh: "h", os: "linux" }, 1000));
      `;
      const proc = Bun.spawn(["bun", "-e", snippet], {
        env: { ...process.env, PATH: dir + delimiter + (process.env.PATH ?? "") },
        stdout: "pipe", stderr: "pipe",
      });
      const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      expect(code).toBe(0);
      expect(stdout.trim()).toBe("false");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exec timeout includes Windows shell discovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-win-deadline-"));
    try {
      const fakeSsh = join(dir, "ssh");
      writeFileSync(fakeSsh, "#!/bin/sh\nexec sleep 2\n");
      chmodSync(fakeSsh, 0o755);
      const snippet = `
        import { exec } from "${import.meta.dir}/../src/ssh.ts";
        const result = await exec(
          { name: "win", ssh: "win", os: "windows" },
          "Write-Output late",
          "auto",
          { timeoutMs: 60 },
        );
        console.log(JSON.stringify(result));
      `;
      const started = performance.now();
      const proc = Bun.spawn(["bun", "-e", snippet], {
        env: { ...process.env, PATH: dir + delimiter + (process.env.PATH ?? "") },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, stderr).toBe(0);
      expect(JSON.parse(stdout).code).toBe(124);
      expect(performance.now() - started).toBeLessThan(1000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("shell discovery cancels inherited stdout and retries after a transient timeout", async () => {
    const host: Host = { name: "discovery", ssh: `discovery-${crypto.randomUUID()}`, os: "windows" };
    const forced = process.env.FLEET_WIN_SHELL;
    delete process.env.FLEET_WIN_SHELL;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    let closed = false;
    const retained = new ReadableStream<Uint8Array>({
      start(c) { controller = c; c.enqueue(new TextEncoder().encode("pwsh")); },
      cancel() { cancelled = true; },
    });
    const close = () => {
      if (!cancelled && !closed) { closed = true; controller!.close(); }
    };
    // The finite fixture also lets the old unbounded implementation fail promptly.
    const release = setTimeout(close, 1500);
    const completed = (stdout: string) => ({
      stdout: new Response(stdout).body!, stderr: new Response("").body!,
      exited: Promise.resolve(0), exitCode: 0, kill() {},
    });
    let discoveries = 0;
    const executions: string[][] = [];
    const spawn = spyOn(Bun, "spawn").mockImplementation((...args: unknown[]) => {
      const argv = args[0] as string[];
      if (argv.includes("-EncodedCommand")) {
        discoveries++;
        const proc = completed("pwsh");
        if (discoveries === 1) proc.stdout = retained;
        return proc as unknown as ReturnType<typeof Bun.spawn>;
      }
      executions.push(argv);
      return completed("body\n") as unknown as ReturnType<typeof Bun.spawn>;
    });
    try {
      const started = performance.now();
      const first = await exec(host, "Write-Output body", "auto", { timeoutMs: 120, fresh: true });
      expect(first.code).toBe(124);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(cancelled).toBe(true);
      expect(executions).toHaveLength(0);

      const second = await exec(host, "Write-Output body", "auto", { timeoutMs: 1000, fresh: true });
      expect(second.ok).toBe(true);
      expect(second.stdout).toBe("body\n");
      expect(discoveries).toBe(2);
      expect(executions[0]).toContain("pwsh");
      await exec(host, "Write-Output body", "auto", { timeoutMs: 1000, fresh: true });
      expect(discoveries).toBe(2);
    } finally {
      spawn.mockRestore();
      clearTimeout(release);
      close();
      if (forced === undefined) delete process.env.FLEET_WIN_SHELL;
      else process.env.FLEET_WIN_SHELL = forced;
    }
  });
});

describe("ssh children see the environment as fleet left it", () => {
  // Bun.spawn hands a child the environment fleet started with. argvRef sets
  // an inline proxy URL's password in process.env later, for the ProxyCommand
  // ssh runs, so a spawn without env: sshEnv() leaves that command without it.
  test("an inline proxy password reaches the ssh exec spawns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-ssh-env-"));
    try {
      const fakeSsh = join(dir, "ssh");
      writeFileSync(fakeSsh, `#!/bin/sh\nenv | grep '^FLEET_PROXY_PW_' | cut -d= -f2\n`);
      chmodSync(fakeSsh, 0o755);
      const snippet = `
        import { exec } from "${import.meta.dir}/../src/ssh.ts";
        process.env.FLEET_PROXY_OVERRIDE = "socks5h://alice:s3cr%40t@127.0.0.1:1";
        const host = { name: "h", ssh: "h", os: "linux" };
        const run = await exec(host, "true");
        console.log(JSON.stringify({ exec: run.stdout.trim() }));
      `;
      // Earlier tests in this process may leave their own FLEET_PROXY_* values behind.
      const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("FLEET_PROXY")));
      const proc = Bun.spawn(["bun", "-e", snippet], {
        env: { ...inherited, PATH: dir + delimiter + (process.env.PATH ?? ""), FLEET_NO_SSH_MUX: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
      ]);
      expect(code, stderr).toBe(0);
      const out = JSON.parse(stdout);
      expect(out.exec).toBe("s3cr@t");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Win32-OpenSSH's sshd exports its fd-type table to the login session. An
  // ssh.exe below that login applies the stale table to its own stdio pipes
  // and hangs, so fleet run inside an ssh login to Windows hung on every call.
  test("ssh children never inherit an sshd session's POSIX fd state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-ssh-fdstate-"));
    try {
      const fakeSsh = join(dir, "ssh");
      writeFileSync(fakeSsh, `#!/bin/sh\nenv | grep -c '_POSIX_FD_STATE=' || true\nprintf '%s\\n' "$FLEET_TEST_KEEP"\n`);
      chmodSync(fakeSsh, 0o755);
      const snippet = `
        import { exec } from "${import.meta.dir}/../src/ssh.ts";
        const run = await exec({ name: "h", ssh: "h", os: "linux" }, "true");
        console.log(JSON.stringify(run.stdout.trim().split("\\n")));
      `;
      const proc = Bun.spawn(["bun", "-e", snippet], {
        env: { ...process.env, PATH: dir + delimiter + (process.env.PATH ?? ""), FLEET_NO_SSH_MUX: "1",
          c28fc6f98a2c44abbbd89d6a3037d0d9_POSIX_FD_STATE: "AAAAAAICAgA=", FLEET_TEST_KEEP: "kept" },
        stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
      ]);
      expect(code, stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual(["0", "kept"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
