import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setActiveConfig, type FleetConfig, type Host } from "../src/config.ts";
import { exec } from "../src/ssh.ts";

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
