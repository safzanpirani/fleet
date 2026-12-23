import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setActiveConfig, type FleetConfig, type Host } from "../src/config.ts";
import { exec, scp, scpPull } from "../src/ssh.ts";

const lan: Host = { name: "lanbox", ssh: "lanbox", os: "windows", winShell: "powershell" };
const ts: Host = { name: "tsbox", ssh: "tsbox", os: "windows", winShell: "powershell" };
const config: FleetConfig = {
  hosts: { lanbox: lan, tsbox: ts },
  machines: { box: { boots: { windows: { host: "tsbox", lan: "lanbox" } } } },
} as FleetConfig;

const encode = (s: string) => new TextEncoder().encode(s);

/** A fake ssh per destination: `lan` fails as scripted, `tsbox` runs the program. */
function fakeSsh(lanFailure: "no-route" | "after-start") {
  const calls: string[] = [];
  const spawn = spyOn(Bun, "spawn").mockImplementation((...args: unknown[]) => {
    const argv = args[0] as string[];
    const options = args[1] as { stdin?: Uint8Array };
    const dest = argv.includes("tsbox") ? "tsbox" : "lanbox";
    calls.push(dest);
    const script = new TextDecoder().decode(options.stdin);
    const done = /__FLEET_DONE_[0-9a-f]+__/.exec(script)![0];
    const start = done.replace("_DONE_", "_START_");
    let out = "", err = "", code = 0;
    if (dest === "tsbox") {
      out = "BOX\n";
      err = `\n${start}\n\n${done}0\n`;
    } else if (lanFailure === "no-route") {
      err = "ssh: connect to host desktop.local port 22: Operation timed out\n";
      code = 255;
    } else {
      err = `\n${start}\nssh_dispatch_run_fatal: Connection to fe80::1%en0 port 22: Operation timed out\n`;
      code = 255;
    }
    const stream = (text: string) => new ReadableStream<Uint8Array>({
      start(c) { if (text) c.enqueue(encode(text)); c.close(); },
    });
    return { stdout: stream(out), stderr: stream(err), exited: Promise.resolve(code), exitCode: code, kill() {} } as unknown as ReturnType<typeof Bun.spawn>;
  });
  return { calls, spawn };
}

describe("LAN route with a Tailscale twin", () => {
  afterEach(() => setActiveConfig(null));

  test("a command that never started on the LAN runs over Tailscale and says so", async () => {
    setActiveConfig(config);
    const { calls, spawn } = fakeSsh("no-route");
    try {
      const result = await exec(lan, "hostname", "auto", { timeoutMs: 0 });
      expect(calls).toEqual(["lanbox", "tsbox"]);
      expect(result).toMatchObject({ host: "lanbox", ok: true, code: 0, stdout: "BOX\n" });
      expect(result.stderr).toBe(
        "fleet: lanbox: LAN route failed (ssh: connect to host desktop.local port 22: Operation timed out); ran on tsbox over Tailscale");
    } finally {
      spawn.mockRestore();
    }
  });

  test("a command that started on the LAN is never run a second time", async () => {
    setActiveConfig(config);
    const { calls, spawn } = fakeSsh("after-start");
    try {
      const result = await exec(lan, "hostname", "auto", { timeoutMs: 0 });
      expect(calls).toEqual(["lanbox"]);
      expect(result.ok).toBe(false);
      expect(result.notStarted).toBeUndefined();
    } finally {
      spawn.mockRestore();
    }
  });

  test("a host with no twin reports the LAN failure unchanged", async () => {
    setActiveConfig({ hosts: { lanbox: lan } } as FleetConfig);
    const { calls, spawn } = fakeSsh("no-route");
    try {
      const result = await exec(lan, "hostname", "auto", { timeoutMs: 0 });
      expect(calls).toEqual(["lanbox"]);
      expect(result).toMatchObject({ ok: false, code: 255, notStarted: true });
    } finally {
      spawn.mockRestore();
    }
  });
});

/** A scripted child per destination, for scp, rsync and ssh alike. */
function fakeChildren(answer: (dest: "lanbox" | "tsbox", argv: string[]) => { out?: string; err?: string; code: number }) {
  const calls: { dest: string; argv: string[] }[] = [];
  const spawn = spyOn(Bun, "spawn").mockImplementation((...args: unknown[]) => {
    const argv = args[0] as string[];
    const dest = argv.some((a) => a === "tsbox" || a.startsWith("tsbox:")) ? "tsbox" : "lanbox";
    calls.push({ dest, argv });
    const { out = "", err = "", code } = answer(dest, argv);
    return { stdout: new Response(out).body, stderr: new Response(err).body, exited: Promise.resolve(code), exitCode: code, kill() {} } as unknown as ReturnType<typeof Bun.spawn>;
  });
  return { calls, spawn };
}
const deadLan = "ssh_dispatch_run_fatal: Connection to fe80::1%en0 port 22: Operation timed out\nscp: Connection closed\n";

describe("cp on a LAN route with a Tailscale twin", () => {
  afterEach(() => setActiveConfig(null));

  test("a push and a pull that never connected run once over Tailscale and say so", async () => {
    setActiveConfig(config);
    const { calls, spawn } = fakeChildren((dest) => dest === "tsbox" ? { code: 0 } : { err: deadLan, code: 255 });
    try {
      const note = "fleet: lanbox: LAN route failed (ssh_dispatch_run_fatal: Connection to fe80::1%en0 port 22: Operation timed out); ran on tsbox over Tailscale";
      expect(await scp(lan, "/tmp/a.elf", "C:\\ps5\\a.elf")).toMatchObject({ host: "lanbox", ok: true, code: 0, stderr: note });
      expect(await scpPull(lan, "C:\\ps5\\a.elf", "/tmp/")).toMatchObject({ host: "lanbox", ok: true, code: 0, stderr: note });
      expect(calls.map((c) => c.argv.slice(-2))).toEqual([
        ["/tmp/a.elf", "lanbox:/C:/ps5/a.elf"], ["/tmp/a.elf", "tsbox:/C:/ps5/a.elf"],
        ["lanbox:/C:/ps5/a.elf", "/tmp/"], ["tsbox:/C:/ps5/a.elf", "/tmp/"],
      ]);
      // The LAN try gives up in seconds; the twin keeps the normal patience.
      expect(calls.map((c) => c.argv.find((a) => a.startsWith("ConnectTimeout=")))).toEqual(
        ["ConnectTimeout=5", "ConnectTimeout=15", "ConnectTimeout=5", "ConnectTimeout=15"]);
    } finally {
      spawn.mockRestore();
    }
  });

  test("a resumable rsync copy takes the same second route", async () => {
    const posix = (h: Host): Host => ({ name: h.name, ssh: h.ssh, os: "linux" });
    const hosts = { lanbox: posix(lan), tsbox: posix(ts) };
    setActiveConfig({ ...config, hosts } as FleetConfig);
    const { calls, spawn } = fakeChildren((dest) => dest === "tsbox" ? { code: 0 }
      : { err: "ssh: connect to host lanbox port 22: No route to host\nrsync error: unexplained error (code 255)\n", code: 255 });
    try {
      expect(await scp(hosts.lanbox, "/tmp/big.iso", "/srv/", false, { resume: true })).toMatchObject({ host: "lanbox", ok: true });
      expect(calls.map((c) => [c.argv[0], c.dest])).toEqual([["rsync", "lanbox"], ["rsync", "tsbox"]]);
    } finally {
      spawn.mockRestore();
    }
  });

  test.each([
    ["a missing file", "scp: /C:/nope: No such file or directory\n", 1],
    ["a connection lost during the copy", "client_loop: send disconnect: Broken pipe\nscp: Connection closed\n", 255],
  ])("%s is reported, never copied again", async (_what, err, code) => {
    setActiveConfig(config);
    const { calls, spawn } = fakeChildren(() => ({ err, code }));
    try {
      const result = await scpPull(lan, "C:\\nope", "/tmp/");
      expect(calls.map((c) => c.dest)).toEqual(["lanbox"]);
      expect(result).toMatchObject({ ok: false, code, stderr: err.trimEnd() });
    } finally {
      spawn.mockRestore();
    }
  });

  test("two dead routes are both named", async () => {
    setActiveConfig(config);
    const { spawn } = fakeChildren((dest) => ({ err: `ssh: connect to host ${dest} port 22: Operation timed out\nscp: Connection closed\n`, code: 255 }));
    try {
      const result = await scp(lan, "/tmp/a", "C:\\a");
      expect(result).toMatchObject({ host: "lanbox", ok: false, code: 255 });
      expect(result.stderr).toStartWith("fleet: lanbox: LAN route failed (ssh: connect to host lanbox port 22: Operation timed out); tsbox over Tailscale failed too\n");
      expect(result.stderr).toContain("ssh: connect to host tsbox port 22");
    } finally {
      spawn.mockRestore();
    }
  });
});
