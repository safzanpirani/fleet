import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { lsHosts } from "../src/core.ts";
import type { FleetConfig, Host } from "../src/config.ts";
import type { probeDetail } from "../src/ssh.ts";

const host = (name: string, extra: Partial<Host> = {}): Host => ({ name, ssh: name, os: "linux", ...extra });

test("ls gives a recovered host the full SSH budget and checks health alongside SSH", async () => {
  const cfg: FleetConfig = { hosts: { box: host("box", { health: "http://box.invalid/h" }) } };
  const order: string[] = [];
  let recovered = false;
  const probe: typeof probeDetail = async (h, cap) => {
    order.push(`ssh:${h.name}`);
    return { up: recovered && (cap ?? 4_000) >= 2_000 };
  };
  const http = async () => { order.push("http:box"); return true; };
  const opts = { probe, http };
  const [first] = await lsHosts(cfg, undefined, opts);
  expect(order).toEqual(["http:box", "ssh:box"]);
  expect(first).toMatchObject({ up: false, httpUp: true });
  recovered = true;
  const [again] = await lsHosts(cfg, undefined, opts);
  expect(again?.up).toBe(true);
});

test("ls lists the features the config refuses on each host, and nothing for an unrestricted one", async () => {
  const probe: typeof probeDetail = async () => ({ up: true });
  const cfg: FleetConfig = {
    hosts: { open: host("open", { enable: ["webcam"] }), locked: host("locked", { disable: ["cu", "shot"] }) },
    disable: ["webcam"],
  };
  const rows = await lsHosts(cfg, undefined, { probe });
  expect(rows.find((r) => r.name === "open")).not.toHaveProperty("disabled");
  // ai follows shot and remote follows cu: refusing the first refuses the second.
  expect(rows.find((r) => r.name === "locked")?.disabled).toEqual(["webcam", "cu", "remote", "shot", "ai"]);
  expect(rows.find((r) => r.name === "locked")?.refused?.at(-1)).toEqual({ feature: "ai", source: "host disable shot" });
});

test.skipIf(process.platform === "win32")("ls requires fresh SSH even if a mux login still works", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-ls-ssh-"));
  try {
    writeFileSync(join(dir, "ssh"), `#!/bin/sh
case " $* " in
  *' ControlPath=none '*) exit 255 ;;
  *) printf 'ok\n' ;;
esac
`, { mode: 0o755 });
    const child = Bun.spawn([process.execPath, "-e", `
      import { lsHosts } from ${JSON.stringify(join(import.meta.dir, "../src/core.ts"))};
      import { probe } from ${JSON.stringify(join(import.meta.dir, "../src/ssh.ts"))};
      const host = { name: "win", ssh: "win", os: "windows" };
      const viaMux = await probe(host);
      const [row] = await lsHosts({ hosts: { win: host } });
      console.log(JSON.stringify({ viaMux, listedUp: row.up }));
    `], { env: { ...process.env, HOME: dir, FLEET_SSH_MUX: "config", FLEET_NO_SSH_MUX: "", PATH: dir + delimiter + process.env.PATH },
      stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    expect(JSON.parse(out)).toEqual({ viaMux: true, listedUp: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("Windows routes validate fresh SSH without forwarding before streaming once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-route-ssh-"));
  const log = join(dir, "calls");
  try {
    writeFileSync(join(dir, "ssh"), `#!/bin/sh
printf '%s\n' "$*" >> "$FLEET_TEST_LOG"
case " $* " in
  *' echo ok '* )
    case " $* " in
      *' ControlPath=none '* )
        case " $* " in *' ClearAllForwardings=yes '* ) ;; * ) exit 98 ;; esac
        case " $* " in *' lan '* ) exit 255 ;; esac ;;
    esac
    printf 'ok\n' ;;
  *' ts '* ) exit 7 ;;
  * ) exit 255 ;;
esac
`, { mode: 0o755 });
    const child = Bun.spawn([process.execPath, "-e", `
      import { routeSelector } from ${JSON.stringify(join(import.meta.dir, "../src/core.ts"))};
      import { execStream, probe } from ${JSON.stringify(join(import.meta.dir, "../src/ssh.ts"))};
      const cfg = { hosts: { lan: { name: "lan", ssh: "lan", os: "windows" }, ts: { name: "ts", ssh: "ts", os: "windows" } }, routes: { "main-win": { prefer: ["lan", "ts"] } } };
      console.log(JSON.stringify({ muxWorks: await probe(cfg.hosts.lan), code: await execStream(cfg.hosts[await routeSelector(cfg, "main-win")], "exit 7") }));
    `], { env: { ...process.env, HOME: dir, FLEET_TEST_LOG: log, FLEET_SSH_MUX: "config", FLEET_NO_SSH_MUX: "", PATH: dir + delimiter + process.env.PATH },
      stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    expect(JSON.parse(out)).toEqual({ muxWorks: true, code: 7 });
    const calls = (await Bun.file(log).text()).trim().split("\n");
    expect(calls.map((s) => s.includes(" echo ok") ? s.includes(" ts ") ? "probe ts" : "probe lan" : "dispatch")).toEqual(["probe lan", "probe lan", "probe ts", "dispatch"]);
    expect(calls.at(-1)).toContain("ts powershell");
    expect(calls.at(-1)).not.toContain("ClearAllForwardings=yes");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
