import { describe, expect, test } from "bun:test";
import {
  briefDescribe, compactCuOutput, cuAct, cuBlockerNote, cuCaptureSize, cuDescribe, cuGridCaption,
  CUA_INSTALLER, CUA_INSTALLER_FILES, cuInstall, cuLooksModal, cuRecordStart, cuRecordStop, cuResolvePoint, cuResolveTargetFrom,
  cuRun, cuTools, parseCuWindows,
} from "../src/core.ts";
import type { CuSnapshot, CuWindowInfo } from "../src/core.ts";
import type { FleetConfig, Host } from "../src/config.ts";
import type { ExecResult } from "../src/ssh.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const host = (name: string, os: Host["os"]): Host => ({ name, ssh: name, os });

const cfg: FleetConfig = {
  hosts: {
    lin: host("lin", "linux"),
    win: host("win", "windows"),
    mac: host("mac", "mac"),
  },
  groups: { desks: ["lin", "win"] },
};

describe("cuInstall", () => {
  test("installs on every host a selector resolves to, not just the first", async () => {
    const seen: string[] = [];
    const actions = await cuInstall(cfg, "all", {
      exec: async (target) => {
        seen.push(target.name);
        return { host: target.name, ok: true, code: 0, stdout: "installed", stderr: "" };
      },
    });

    expect(seen.sort()).toEqual(["lin", "mac", "win"]);
    expect(actions.map((a) => a.host).sort()).toEqual(["lin", "mac", "win"]);
  });

  test("a group selector provisions the whole group", async () => {
    const actions = await cuInstall(cfg, "@desks", {
      exec: async (target) => ({ host: target.name, ok: true, code: 0, stdout: "", stderr: "" }),
    });
    expect(actions.map((a) => a.host).sort()).toEqual(["lin", "win"]);
  });

  test("each host gets its own OS's installer and shell", async () => {
    const byHost = new Map<string, { cmd: string; shell: string }>();
    await cuInstall(cfg, "lin,win", {
      exec: async (target, cmd, shell) => {
        byHost.set(target.name, { cmd, shell: shell ?? "auto" });
        return { host: target.name, ok: true, code: 0, stdout: "", stderr: "" };
      },
    });

    expect(byHost.get("win")!.shell).toBe("powershell");
    expect(byHost.get("win")!.cmd).toContain("install.ps1");
    expect(byHost.get("lin")!.shell).toBe("bash");
    expect(byHost.get("lin")!.cmd).toContain("install.sh");
  });

  test("Linux restarts its user service; Windows kicks its autostart task", async () => {
    const cmds = new Map<string, string>();
    await cuInstall(cfg, "all", {
      exec: async (target, cmd) => {
        cmds.set(target.name, cmd);
        return { host: target.name, ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    expect(cmds.get("lin")).toContain("systemctl --user restart cua-driver.service");
    expect(cmds.get("lin")).not.toContain("autostart kick");
    expect(cmds.get("win")).toContain("autostart kick");
  });

  /** Run a generated POSIX install script with stubbed curl and systemctl.
   *  The stub serves `installSh` as install.sh and empty helpers; HOME is a
   *  throwaway directory so the systemd unit and drop-in land there. */
  interface PosixInstallRun { code: number; stdout: string; stderr: string; ranInstaller: boolean }
  async function runPosixInstall(command: string, opts: { download?: number; installSh: string; restart?: number }): Promise<PosixInstallRun> {
    const home = await mkdtemp(join(tmpdir(), "fleet-cu-install-"));
    try {
      const script = `curl() { [ ${opts.download ?? 0} = 0 ] || return ${opts.download ?? 0}; `
        + `while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; *) url="$1"; shift;; esac; done; `
        + `case "$url" in */install.sh) printf '%s\\n' '${opts.installSh.replace(/'/g, "'\\''")}' > "$out";; *) : > "$out";; esac; }\n`
        + `systemctl() { printf 'RESTART:%s\\n' "$*"; return ${opts.restart ?? 0}; }\n`
        + command;
      const proc = Bun.spawn(["/bin/bash", "-s"], {
        stdin: new TextEncoder().encode(script), stdout: "pipe", stderr: "pipe",
        env: { ...process.env, HOME: home, FLEET_TEST_HOME: home },
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
      ]);
      return { code, stdout, stderr, ranInstaller: await Bun.file(join(home, "installer-ran")).exists() };
    } finally { await rm(home, { recursive: true, force: true }); }
  }
  /** The digest the stub's five files produce: install.sh's text, then empties. */
  const stubDigest = (installSh: string) => new Bun.CryptoHasher("sha256").update(`${installSh}\n`).digest("hex");

  test.each([
    { download: 22, install: 0, restart: 0, expected: 22 },
    { download: 0, install: 7, restart: 0, expected: 7 },
    { download: 0, install: 0, restart: 9, expected: 9 },
    { download: 0, install: 0, restart: 0, expected: 0 },
  ])("Linux install preserves download/install/restart failures: %j", async (scenario) => {
    const installSh = `exit ${scenario.install}`;
    const [action] = await cuInstall(cfg, "lin", {
      ref: "fixture-ref", sha256: stubDigest(installSh),
      exec: async (target, command) => {
        const run = await runPosixInstall(command, { download: scenario.download, installSh, restart: scenario.restart });
        return { host: target.name, code: run.code, ok: run.code === 0, stdout: run.stdout, stderr: run.stderr };
      },
    });
    expect(action!.result.code).toBe(scenario.expected);
    if (scenario.download || scenario.install) expect(action!.result.stdout).not.toContain("RESTART");
    else expect(action!.result.stdout).toContain("RESTART:--user restart cua-driver.service");
  });

  test("a wrong installer sha256 refuses before anything runs", async () => {
    // Runs only as a file beside its verified helpers, as upstream's install.sh
    // must to take _install-rust.sh from disk instead of from cua.ai.
    const installSh = '[ -f "$(dirname "${BASH_SOURCE[0]}")/_install-rust.sh" ] && touch "$FLEET_TEST_HOME/installer-ran"';
    for (const [sha256, runs] of [["0".repeat(64), false], [stubDigest(installSh), true]] as const) {
      let outcome: PosixInstallRun | undefined;
      const [action] = await cuInstall(cfg, "lin", {
        ref: "fixture-ref", sha256,
        exec: async (target, command) => {
          outcome = await runPosixInstall(command, { installSh });
          return { host: target.name, code: outcome.code, ok: outcome.code === 0, stdout: outcome.stdout, stderr: outcome.stderr };
        },
      });
      expect(outcome?.ranInstaller).toBe(runs);
      if (runs) {
        expect(action!.result.code, action!.result.stderr).toBe(0);
        expect(action!.result.stdout).toContain(`installer source trycua/cua@fixture-ref verified; installing cua-driver release ${CUA_INSTALLER.driverVersion}`);
        continue;
      }
      expect(action!.result.code).toBe(1);
      expect(action!.result.stderr).toContain(`has sha256 ${stubDigest(installSh)}, expected ${"0".repeat(64)}; refusing to run it`);
      expect(action!.result.stdout).not.toContain("RESTART");
    }
  });

  test("the default pin fetches every script from one commit and pins the driver release", async () => {
    const cmds = new Map<string, string>();
    const actions = await cuInstall(cfg, "all", {
      exec: async (target, cmd) => {
        cmds.set(target.name, cmd);
        return { host: target.name, ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    expect(actions.every((a) => a.installer.ref === CUA_INSTALLER.ref)).toBe(true);
    expect(CUA_INSTALLER.ref).toMatch(/^[0-9a-f]{40}$/);
    const base = `https://raw.githubusercontent.com/trycua/cua/${CUA_INSTALLER.ref}/libs/cua-driver/scripts`;
    for (const cmd of cmds.values()) {
      expect(cmd).toContain(base);
      expect(cmd).not.toContain("/main/");
      expect(cmd).toContain(CUA_INSTALLER.sha256);
      expect(cmd).toContain(CUA_INSTALLER.driverVersion);
      expect(cmd).toContain("installer source trycua/cua@");
      expect(cmd).toContain(`installing cua-driver release ${CUA_INSTALLER.driverVersion}`);
    }
    expect(cmds.get("lin")).toContain(`CUA_DRIVER_RS_VERSION=${CUA_INSTALLER.driverVersion} /bin/bash "$fleet_cua_dir/install.sh"`);
    const win = cmds.get("win")!;
    for (const file of CUA_INSTALLER_FILES) expect(win).toContain(`'${file}'`);
    // The digest is compared before the installer starts, and a mismatch throws.
    const check = win.indexOf(`if ($fleetCuaGot -ne '${CUA_INSTALLER.sha256}') { throw`);
    expect(check).toBeGreaterThan(win.indexOf("Get-FileHash -InputStream"));
    expect(check).toBeLessThan(win.indexOf("-File (Join-Path $fleetCuaDir 'install.ps1')"));
    expect(win.indexOf(`$env:CUA_DRIVER_RS_VERSION='${CUA_INSTALLER.driverVersion}'`)).toBeLessThan(win.indexOf("-File (Join-Path"));
    expect(win).not.toContain("iex");
  });

  test("--ref and --sha256 come as a pair of valid values", async () => {
    const exec = async () => { throw new Error("must not run"); };
    await expect(cuInstall(cfg, "lin", { exec, ref: "cua-driver-rs-v0.38.0" })).rejects.toThrow(/--ref and --sha256 go together/);
    await expect(cuInstall(cfg, "lin", { exec, sha256: "a".repeat(64) })).rejects.toThrow(/--ref and --sha256 go together/);
    await expect(cuInstall(cfg, "lin", { exec, ref: "x; rm -rf ~", sha256: "a".repeat(64) })).rejects.toThrow(/--ref must be/);
    await expect(cuInstall(cfg, "lin", { exec, ref: "main", sha256: "abc" })).rejects.toThrow(/--sha256 must be 64 hex/);
  });

  test("one host failing does not hide the others' results", async () => {
    const actions = await cuInstall(cfg, "all", {
      exec: async (target) => ({
        host: target.name,
        ok: target.name !== "win",
        code: target.name === "win" ? 1 : 0,
        stdout: "",
        stderr: target.name === "win" ? "installer failed" : "",
      }),
    });

    expect(actions.filter((a) => a.result.ok).map((a) => a.host).sort()).toEqual(["lin", "mac"]);
    expect(actions.find((a) => a.host === "win")!.result.stderr).toContain("installer failed");
  });
});

const cuResponse = (stdout: string) => ({
  host: "lin",
  result: { host: "lin", ok: true, code: 0, stdout, stderr: "" },
});

describe("cua-driver 0.22 conveniences", () => {
  test("Windows image calls fail when PowerShell cannot invoke cua-driver", async () => {
    let script = "";
    const response = await cuRun(cfg, "win", ["get_desktop_state"], "shot.png", {
      exec: async (target, command) => {
        script = command;
        return { host: target.name, ok: false, code: 1, stdout: "", stderr: "not recognized" };
      },
    });
    expect(script).toContain("$driverSucceeded = $?");
    expect(script).toContain("if (-not $driverSucceeded)");
    expect(response.result.ok).toBe(false);
    expect(response.result.stderr).toContain("not recognized");
  });

  test("tools uses list-tools and filters lines case-insensitively", async () => {
    const seen: string[][] = [];
    const response = await cuTools(cfg, "lin", "BROWSER", {
      run: async (_cfg, _sel, args) => {
        seen.push(args);
        return cuResponse("click: desktop click\nbrowser_click: CDP click\nbrowser_type: CDP type");
      },
    });

    expect(seen).toEqual([["list-tools"]]);
    expect(response.result.stdout).toBe("browser_click: CDP click\nbrowser_type: CDP type");
  });

  test("describe forwards the exact tool name", async () => {
    const seen: string[][] = [];
    await cuDescribe(cfg, "lin", "get_desktop_state", {
      run: async (_cfg, _sel, args) => {
        seen.push(args);
        return cuResponse("input_schema: {}");
      },
    });
    expect(seen).toEqual([["describe", "get_desktop_state"]]);
  });

  test("record start uses the persistent recording API and returns driver state", async () => {
    const seen: string[][] = [];
    const response = await cuRecordStart(cfg, "lin", "~/captures/run-1", {
      run: async (_cfg, _sel, args) => {
        seen.push(args);
        return args[0] === "recording"
          ? cuResponse("Recording started")
          : cuResponse(JSON.stringify({ enabled: true, output_dir: "~/captures/run-1" }));
      },
    });

    expect(seen).toEqual([
      ["recording", "start", "~/captures/run-1"],
      ["get_recording_state"],
    ]);
    expect(response.state?.enabled).toBe(true);
  });

  test("record stop snapshots state, stops, and pulls through Fleet's pull path", async () => {
    const calls: string[] = [];
    const response = await cuRecordStop(cfg, "lin", "/tmp/local-rec", {
      run: async (_cfg, _sel, args) => {
        calls.push(args[0] ?? "");
        return cuResponse(JSON.stringify(args[0] === "get_recording_state"
          ? { enabled: true, output_dir: "~/.fleet/recordings/run-1" }
          : { enabled: false, output_dir: null, last_video_path: "~/.fleet/recordings/run-1/recording.mp4" }));
      },
      makeDir: async (path) => { calls.push(`mkdir:${path}`); },
      pull: async (_cfg, sel, remote, local, recursive) => {
        calls.push(`pull:${sel}:${remote}:${local}:${recursive}`);
        return { host: "lin", ok: true, code: 0, stdout: "", stderr: "" };
      },
      listLocalFiles: async () => ["/tmp/local-rec/recording.mp4"],
    });

    expect(calls).toEqual([
      "get_recording_state",
      "stop_recording",
      "mkdir:/tmp/local-rec",
      "pull:lin:~/.fleet/recordings/run-1/.:/tmp/local-rec:true",
    ]);
    expect(response.localPaths).toEqual(["/tmp/local-rec/recording.mp4"]);
  });
});

describe("cuInstall on a host that has never had cua", () => {
  test("Linux writes the systemd unit before restarting it", async () => {
    const cmds = new Map<string, string>();
    await cuInstall(cfg, "lin", {
      exec: async (target, cmd) => {
        cmds.set(target.name, cmd);
        return { host: target.name, ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    const cmd = cmds.get("lin")!;

    // cua-driver's own `autostart enable` is Windows-only, and nothing else in
    // the install path creates this unit, so a first install used to end in
    // "Unit cua-driver.service not found".
    expect(cmd).toContain(".config/systemd/user/cua-driver.service");
    expect(cmd).toContain("systemctl --user daemon-reload");
    expect(cmd).toContain("systemctl --user enable cua-driver.service");
    expect(cmd).toContain("systemctl --user restart cua-driver.service");

    // Written only when absent, so a host with a customised unit keeps it.
    expect(cmd).toContain('if [ ! -f "$unit" ]');

    // The socket has to be the one the client dials, and the daemon drives the
    // desktop rather than the SSH login's environment.
    expect(cmd).toContain(".cache/cua-driver/cua-driver.sock");
    expect(cmd).toContain("Environment=DISPLAY=:0");
  });
});

// ── targeting, blockers, coordinate space, verified effect ──────────────────

const windowFixture = (over: Partial<CuWindowInfo> = {}): CuWindowInfo => ({
  window_id: 7, pid: 100, title: "Playnite", app_name: "Playnite.DesktopApp.exe",
  x: 0, y: 0, width: 1700, height: 1125, on_screen: true, minimized: false, z_index: 18,
  ...over,
});
const snapshotFixture = (over: Partial<CuSnapshot> = {}): CuSnapshot => ({
  apps: [{ name: "Playnite", pid: 100, active: true }],
  windows: [windowFixture()],
  maxImageDimension: 1568,
  result: { host: "win", ok: true, code: 0, stdout: "", stderr: "" },
  ...over,
});

describe("target resolution", () => {
  test("both reported window shapes parse identically", () => {
    const nested = parseCuWindows({ windows: [{
      window_id: 7, pid: 100, title: "T", app_name: "a.exe", z_index: 3,
      bounds: { x: 1, y: 2, width: 30, height: 40 }, is_on_screen: true, minimized: false,
    }] });
    const flat = parseCuWindows({ _legacy_windows: [{
      window_id: 7, pid: 100, title: "T", x: 1, y: 2, width: 30, height: 40,
      is_on_screen: true, minimized: false,
    }] });
    expect(nested[0]!.x).toBe(1);
    expect(nested[0]!.width).toBe(30);
    expect(flat[0]!.height).toBe(40);
    expect(flat[0]!.window_id).toBe(7);
  });

  test.each([
    ["100", "pid"],
    ["Playnite.DesktopApp.exe", "process"],
    ["Playnite.DesktopApp", "process"],
    ["playnite", "process"],
    ["Playnite", "process"],
  ])("%s resolves to the same pid (matched on %s)", (query, matched) => {
    // `windows Playnite.DesktopApp` used to return nothing while `apps` listed
    // the very same process as "Playnite": each subcommand searched one list.
    const t = cuResolveTargetFrom(snapshotFixture(), query);
    expect(t.pid).toBe(100);
    expect(t.matched).toBe(matched as any);
  });

  test("a window title resolves a process whose names do not match", () => {
    const snap = snapshotFixture({
      apps: [{ name: "Code", pid: 200 }],
      windows: [windowFixture({ pid: 200, app_name: "Code.exe", title: "core.ts — fleet" })],
    });
    const t = cuResolveTargetFrom(snap, "fleet");
    expect(t.pid).toBe(200);
    expect(t.matched).toBe("title");
  });

  test("installed apps that are not running (pid 0) cannot shadow a live window title", () => {
    // Windows list_apps reports every installed app, the ones not running with
    // pid 0. Keyed by pid they merged into one entry, so "Settings" matched it by
    // name and failed as "Search (pid 0) has no top-level windows".
    const snap = snapshotFixture({
      apps: [{ name: "Search", pid: 0 }, { name: "Settings", pid: 0 }, { name: "ApplicationFrameHost", pid: 300 }],
      windows: [windowFixture({ pid: 300, window_id: 30, app_name: "ApplicationFrameHost.exe", title: "Settings" })],
    });
    const t = cuResolveTargetFrom(snap, "Settings");
    expect(t.pid).toBe(300);
    expect(t.window.window_id).toBe(30);
    expect(() => cuResolveTargetFrom(snap, "Search")).toThrow(/no app, process, or window title matching "Search"/);
  });

  test("a window_id from `windows` targets that window, bare or as w<id>", () => {
    // `windows` prints window_id in the first column; agents passed it where a
    // pid was expected and got "134428 (pid 134428) has no top-level windows".
    const modal = windowFixture({ window_id: 9, title: "Save As", width: 420, height: 200, z_index: 22 });
    const snap = snapshotFixture({ windows: [windowFixture(), modal] });
    for (const query of ["9", "w9", "W9"]) {
      const t = cuResolveTargetFrom(snap, query);
      expect(t.pid).toBe(100);
      expect(t.window.window_id).toBe(9);
      expect(t.matched).toBe("window");
    }
    // A live pid still wins over a window with the same number.
    const clash = snapshotFixture({ windows: [windowFixture(), windowFixture({ window_id: 100, pid: 200, title: "Other" })] });
    expect(cuResolveTargetFrom(clash, "100").pid).toBe(100);
    expect(cuResolveTargetFrom(clash, "w100").pid).toBe(200);
    expect(() => cuResolveTargetFrom(snap, "w55")).toThrow(/no window w55 on screen/);
    expect(() => cuResolveTargetFrom(snap, "55")).toThrow(/no window has id 55/);
  });

  test("exact and partial dialog titles select that window instead of its larger parent", () => {
    const modal = windowFixture({ window_id: 9, title: "Save As", width: 420, height: 200, z_index: 22 });
    const snap = snapshotFixture({ windows: [windowFixture(), modal] });
    for (const query of ["Save As", "save as", "Save"])
      expect(cuResolveTargetFrom(snap, query).window.window_id).toBe(9);
    expect(cuResolveTargetFrom(snap, "Playnite").window.window_id).toBe(7);
    expect(() => cuResolveTargetFrom(snap, "  ")).toThrow("required");
  });

  test("an unmatched query names what is on screen instead of failing blankly", () => {
    expect(() => cuResolveTargetFrom(snapshotFixture(), "nothing-here"))
      .toThrow(/no app, process, or window title matching "nothing-here".*Playnite/s);
  });

  test("the biggest window is targeted, not the frontmost", () => {
    // The frontmost window of a blocked app IS the modal. cua-driver picks the
    // frontmost when window_id is omitted, which anchors window-local
    // coordinates to the dialog's frame and lands the click somewhere else.
    const modal = windowFixture({
      window_id: 9, title: "Playnite is running with elevated privileges",
      x: 600, y: 400, width: 420, height: 200, z_index: 22,
    });
    const t = cuResolveTargetFrom(snapshotFixture({ windows: [windowFixture(), modal] }), "Playnite");
    expect(t.window.window_id).toBe(7);
    expect(t.blockers.map((w) => w.window_id)).toEqual([9]);
    expect(cuLooksModal(t.window, modal)).toBe(true);
    expect(cuBlockerNote(t)).toContain("elevated privileges");
    expect(cuBlockerNote(t)).toContain("modal");
  });

  test("a second window in front but not over the target is not a modal", () => {
    // Same app, another monitor, frontmost. It is above the target, so it is
    // reported — but calling it a modal would be wrong: it covers nothing.
    const other = windowFixture({
      window_id: 9, title: "Second", z_index: 22, x: 2000, width: 1600, height: 1000,
    });
    const t = cuResolveTargetFrom(snapshotFixture({ windows: [windowFixture(), other] }), "Playnite");
    expect(cuLooksModal(t.window, other)).toBe(false);
    expect(cuBlockerNote(t)).not.toContain("modal");
  });

  test("windows below the target are siblings, not blockers", () => {
    const below = windowFixture({ window_id: 9, title: "Behind", z_index: 4 });
    const t = cuResolveTargetFrom(snapshotFixture({ windows: [windowFixture(), below] }), "Playnite");
    expect(t.siblings.map((w) => w.window_id)).toEqual([9]);
    expect(t.blockers).toEqual([]);
    expect(cuBlockerNote(t)).toBeUndefined();
  });
});

describe("coordinate space", () => {
  test("the predicted click space matches the driver's downscale", () => {
    // 1700x1125 capped at 1568 is what the live driver returns as 1568x1037.
    expect(cuCaptureSize({ width: 1700, height: 1125 }, 1568)).toEqual({
      width: 1568, height: 1037, scale: 1568 / 1700,
    });
    expect(cuCaptureSize({ width: 800, height: 600 }, 1568).scale).toBe(1);
  });

  test("window-space points pass through and screen-space points convert", () => {
    const t = cuResolveTargetFrom(snapshotFixture({
      windows: [windowFixture({ x: 306, y: 223 })],
    }), "Playnite");
    expect(cuResolvePoint(t, 166, 447, "window")).toEqual({ x: 166, y: 447 });
    expect(cuResolvePoint(t, 400, 300, "screen")).toEqual({ x: 87, y: 71 });
  });

  test("a point outside the window is refused, not delivered to whatever is there", () => {
    const t = cuResolveTargetFrom(snapshotFixture(), "Playnite");
    expect(() => cuResolvePoint(t, 1600, 20, "window"))
      .toThrow(/outside Playnite w7 — its click space is 0\.\.1567 x 0\.\.1036/);
    expect(() => cuResolvePoint(t, -1, 10, "window")).toThrow(/outside/);
    expect(() => cuResolvePoint(t, 5000, 5000, "screen")).toThrow(/--space window/);
  });

  test("the caption states the frame the numbers are in", () => {
    const caption = cuGridCaption(cuResolveTargetFrom(snapshotFixture(), "Playnite"));
    expect(caption).toContain("window-local px");
    expect(caption).toContain("pid 100");
    expect(caption).toContain("window_id 7");
    expect(caption).toContain("origin = this window's top-left");
  });
});

describe("verified actions", () => {
  const cfgWin: FleetConfig = { hosts: { win: host("win", "windows"), lin: host("lin", "linux") } };
  const snapshot = async () => snapshotFixture();
  const hashes = (a: string, b: string, c?: string) => [
    `${"__FLEET_HASH__"}A|${a}`,
    "__FLEET_CAP__act|",
    '{"effect":"unverifiable"}',
    "__FLEET_END__",
    `${"__FLEET_HASH__"}B|${b}`,
    ...(c ? [`${"__FLEET_HASH__"}C|${c}`] : []),
  ].join("\n");

  test("window_id is always sent, because omitting it targets the frontmost window", async () => {
    let script = "";
    await cuAct(cfgWin, "win", "Playnite", "click", { x: 166, y: 447 }, {}, {
      snapshot,
      exec: async (target, command) => {
        script = command;
        return { host: target.name, ok: true, code: 0, stdout: hashes("aa", "aa"), stderr: "" };
      },
    });
    expect(script).toContain('"window_id":7');
    expect(script).toContain('"pid":100');
    expect(script).toContain('"x":166');
  });

  test.each([
    { before: "aa", after: "aa", settle: undefined, effect: "no_change" },
    { before: "aa", after: "bb", settle: "bb", effect: "changed" },
    { before: "aa", after: "bb", settle: "cc", effect: "indeterminate" },
    { before: "", after: "", settle: undefined, effect: "indeterminate" },
    { before: "aa", after: "bb", settle: undefined, effect: "indeterminate" },
  ])("before/after bitmap hashes report $effect", async (scenario) => {
    const r = await cuAct(cfgWin, "win", "Playnite", "click", { x: 1, y: 1 }, {}, {
      snapshot,
      exec: async (target) => ({
        host: target.name, ok: true, code: 0, stderr: "",
        stdout: hashes(scenario.before, scenario.after, scenario.settle),
      }),
    });
    expect(r.effect).toBe(scenario.effect as any);
    // cua-driver's own field is useless here — that is the whole point.
    expect(r.driverOutput).toContain("unverifiable");
  });

  test("a window that is gone after the input reports that it closed", async () => {
    let listings = 0;
    const act = (windows: CuWindowInfo[]) => cuAct(cfgWin, "win", "Playnite", "click", { x: 1, y: 1 }, {}, {
      snapshot: async () => (listings++ ? snapshotFixture({ windows }) : snapshotFixture()),
      exec: async (target) => ({ host: target.name, ok: true, code: 0, stderr: "", stdout: hashes("aa", "") }),
    });
    const closed = await act([]);
    expect(closed.effect).toBe("changed");
    expect(closed.reason).toBe("the window closed (w7 is no longer listed)");
    listings = 0;
    const still = await act([windowFixture()]);
    expect(still.effect).toBe("indeterminate");
    expect(still.reason).toContain("capture failed");
  });

  test("a still-repainting window is reported as indeterminate, not a false change", async () => {
    const r = await cuAct(cfgWin, "win", "Playnite", "click", { x: 1, y: 1 }, {}, {
      snapshot,
      exec: async (target) => ({
        host: target.name, ok: true, code: 0, stderr: "", stdout: hashes("aa", "bb", "cc"),
      }),
    });
    expect(r.reason).toContain("repainting");
  });

  test("the third capture is skipped when nothing moved", async () => {
    let script = "";
    await cuAct(cfgWin, "win", "Playnite", "click", { x: 1, y: 1 }, {}, {
      snapshot,
      exec: async (target, command) => {
        script = command;
        return { host: target.name, ok: true, code: 0, stdout: hashes("aa", "aa"), stderr: "" };
      },
    });
    // Two captures in the common case; the settle capture is guarded by the
    // before/after comparison so a no-op costs one fewer window grab.
    expect(script).toContain("if ($hA -ne $hB)");
  });

  test("Linux hashes with the tool its shell actually has", async () => {
    let script = "";
    await cuAct({ hosts: { lin: host("lin", "linux") } }, "lin", "Playnite", "click", {}, {}, {
      snapshot,
      exec: async (target, command) => {
        script = command;
        return { host: target.name, ok: true, code: 0, stdout: hashes("aa", "aa"), stderr: "" };
      },
    });
    expect(script).toContain("sha256sum");
    expect(script).toContain("shasum -a 256");
  });

  test("captures skip the accessibility walk entirely", async () => {
    let script = "";
    await cuAct(cfgWin, "win", "Playnite", "click", {}, {}, {
      snapshot,
      exec: async (target, command) => {
        script = command;
        return { host: target.name, ok: true, code: 0, stdout: hashes("aa", "aa"), stderr: "" };
      },
    });
    expect(script).toContain('"include_accessibility_tree":false');
  });
});

describe("output shaping", () => {
  const ok = (stdout: string): ExecResult => ({ host: "win", ok: true, code: 0, stdout, stderr: "" });

  test("an empty accessibility tree collapses to the diagnostic that matters", () => {
    const body = JSON.stringify({
      app_name: "Playnite.DesktopApp.exe", pid: 100, window_id: 7, window_title: "Playnite",
      degraded: true, degraded_reason: "ax_tree_empty", element_count: 0,
      window_bounds: { x: 0, y: 0, width: 1700, height: 1125 },
      screenshot_width: 1568, screenshot_height: 1037,
      tree_markdown: "x".repeat(200_000), elements: [],
    });
    const { result, suppressedBytes } = compactCuOutput(["get_window_state"], ok(body));
    expect(suppressedBytes).toBeGreaterThan(190_000);
    expect(result.stdout).toContain("ax_tree_empty");
    expect(result.stdout).toContain("window_id 7");
    expect(result.stdout).toContain("element_index / element_token are UNAVAILABLE");
    expect(result.stdout).not.toContain("xxxxxxxxxx");
  });

  test("a populated tree is left exactly as the driver returned it", () => {
    const body = JSON.stringify({ element_count: 412, elements: [{ element_index: 0 }] });
    const { result, suppressedBytes } = compactCuOutput(["get_window_state"], ok(body));
    expect(suppressedBytes).toBe(0);
    expect(result.stdout).toBe(body);
  });

  test("only get_window_state is reshaped, and only when it succeeded", () => {
    const body = JSON.stringify({ degraded: true, element_count: 0 });
    expect(compactCuOutput(["list_apps"], ok(body)).suppressedBytes).toBe(0);
    expect(compactCuOutput(["get_window_state"],
      { host: "win", ok: false, code: 1, stdout: body, stderr: "" }).suppressedBytes).toBe(0);
  });
});

describe("describe --brief", () => {
  const stdout = [
    "name: click",
    "",
    "description:",
    "Left-click against a target pid. **Prefer `element_index` over pixel coordinates** — it works on hidden windows.",
    "Reach for x, y only on canvas surfaces.",
    "",
    "input_schema:",
    JSON.stringify({
      required: ["pid"],
      properties: {
        pid: { type: "integer", description: "Target process ID for window scope. Omit with scope=desktop." },
        element_index: { type: "integer", description: "Element index from get_window_state." },
        button: { enum: ["left", "right"], description: "Mouse button. Default left." },
      },
    }, null, 2),
  ].join("\n");

  test("brief keeps the name, the summary, and the field list", () => {
    const brief = briefDescribe(stdout);
    expect(brief).toContain("name: click");
    expect(brief).toContain("fields (required: pid)");
    expect(brief).toContain("pid <integer>");
    expect(brief).toContain("button <left|right>");
    expect(brief.length).toBeLessThan(stdout.length);
  });

  test("element guidance is dropped when the probed window has no tree", () => {
    // The stock text pushes element_index hard; on an empty-UIA window that
    // advice cannot be followed at all, so printing it under a line saying the
    // opposite is worse than printing nothing.
    const brief = briefDescribe(stdout, { elementsAvailable: false });
    expect(brief).not.toContain("Prefer `element_index`");
    expect(brief).not.toContain("element_index <integer>");
    expect(brief).toContain("use pixel x,y");
    expect(briefDescribe(stdout, { elementsAvailable: true })).toContain("Prefer `element_index`");
  });
});

describe("act round trips", () => {
  const cfgWin: FleetConfig = { hosts: { win: host("win", "windows") } };
  const snapshot = async () => snapshotFixture();
  const reply = (image: boolean) => [
    "__FLEET_HASH__A|aa", "__FLEET_CAP__act|", "{}", "__FLEET_END__", "__FLEET_HASH__B|aa",
    ...(image ? ["__FLEET_B64__after", Buffer.from("png bytes").toString("base64"), "__FLEET_B64END__"] : []),
  ].join("\n");

  test.each([
    { pid: 999 }, { window_id: 999 }, { scope: "desktop" },
    { x: 99999, y: 0 }, { x: 1 }, { x: NaN, y: 0 }, { x: 0, y: Infinity },
    { x: "1", y: 2 },
  ])("generic action JSON cannot bypass target checks: %j", async (payload) => {
    let actions = 0;
    await expect(cuAct(cfgWin, "win", "Playnite", "click", payload, {}, {
      snapshot,
      exec: async () => { actions++; throw new Error("must not deliver input"); },
    })).rejects.toThrow();
    expect(actions).toBe(0);
  });

  test("requested after-images propagate missing-artifact and transfer failures", async () => {
    for (const remoteExists of [false, true]) {
      const result = await cuAct(cfgWin, "win", "Playnite", "click", {}, { imageOut: "after.png" }, {
        snapshot,
        exec: async (h) => ({ host: h.name, ok: true, code: 0, stderr: "", stdout: reply(remoteExists) }),
        deliver: async (_h, _remote, path) => ({ path,
          result: { host: "win", ok: false, code: 23, stdout: "", stderr: "transfer failed" } }),
      });
      expect(result.result.ok).toBe(false);
      expect(result.result.code).toBe(remoteExists ? 23 : 1);
      expect(result.localImage).toBeUndefined();
    }
  });

  test("real Bash preserves driver errors and refuses input without a before-capture", async () => {
    const root = await mkdtemp(join(tmpdir(), "fleet-cu-driver-"));
    const driver = join(root, "cua-driver");
    try {
      await writeFile(driver, `#!${process.execPath}\n`
        + `const payload = JSON.parse(await Bun.stdin.text());\n`
        + `if (process.argv[2] === 'get_window_state') {\n`
        + `  if (process.env.FAIL_CAPTURE === '1') process.exit(9);\n`
        + `  await Bun.write(payload.screenshot_out_file, 'unchanged bitmap bytes');\n`
        + `} else { console.log('action rejected'); process.exit(17); }\n`, { mode: 0o755 });
      for (const failCapture of [false, true]) {
        const result = await cuAct({ hosts: { lin: host("lin", "linux") } }, "lin", "Playnite", "click", {},
          { settleMs: 0 }, {
            snapshot,
            exec: async (h, script) => {
              const proc = Bun.spawn(["/bin/bash", "-s"], {
                env: { ...process.env, FAIL_CAPTURE: failCapture ? "1" : "0", TMPDIR: root },
                stdin: new TextEncoder().encode(script.replace(/^fcd=.*$/m, `fcd='${driver.replaceAll("'", "'\\''")}'`)),
                stdout: "pipe", stderr: "pipe",
              });
              const [code, stdout, stderr] = await Promise.all([
                proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
              ]);
              return { host: h.name, ok: code === 0, code, stdout, stderr };
            },
          });
        expect(result.result.ok).toBe(false);
        expect(result.result.code).toBe(failCapture ? 1 : 17);
        expect(result.driverOutput).toBe(failCapture ? "" : "action rejected");
        expect(result.effect).toBe(failCapture ? "indeterminate" : "no_change");
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test.each([
    { imageOut: undefined, keeps: false },
    { imageOut: "after.png", keeps: true },
  ])("the after-image comes back inline and is always deleted host-side (%j)", async (scenario) => {
    const scripts: string[] = [];
    await cuAct(cfgWin, "win", "Playnite", "click", {}, { imageOut: scenario.imageOut }, {
      snapshot,
      deliver: async (_h, _r, path) => ({ result: { host: "win", ok: false, code: 1, stdout: "", stderr: "x" }, path }),
      exec: async (target, command) => {
        scripts.push(command);
        return { host: target.name, ok: true, code: 0, stdout: reply(scenario.keeps), stderr: "" };
      },
    });
    // The image rides back in the same stdout and the script deletes it, so
    // neither case pays a second ssh round trip for a pull or a cleanup.
    expect(scripts[0]).toContain(scenario.keeps ? "__FLEET_B64__after" : "Remove-Item -LiteralPath $keep");
    expect(scripts[0]).toContain("Remove-Item -LiteralPath $keep");
    expect(scripts.length).toBe(1);
  });
});

describe("display names", () => {
  test("a process known only from list_windows keeps its own capitalization", () => {
    const snap = snapshotFixture({
      apps: [],
      windows: [windowFixture({ app_name: "Playnite.DesktopApp.exe" })],
    });
    expect(cuResolveTargetFrom(snap, "playnite").name).toBe("Playnite.DesktopApp");
    expect(() => cuResolveTargetFrom(snap, "absent")).toThrow(/Playnite\.DesktopApp/);
  });

  test("the app list's display name wins when both sources know the pid", () => {
    expect(cuResolveTargetFrom(snapshotFixture(), "Playnite.DesktopApp.exe").name).toBe("Playnite");
  });
});

describe("cua-driver start script (Linux)", () => {
  /** Run the script with its final exec swapped for a print of what it resolved. */
  async function resolve(env: Record<string, string>, runtime: string) {
    const { CUA_START_SH } = await import("../src/core.ts");
    const body = `fleet_session=wayland\n` + CUA_START_SH.replace(/^exec .*$/m,
      `echo "$WAYLAND_DISPLAY|\${HYPRLAND_INSTANCE_SIGNATURE:-}|$CUA_DRIVER_RS_ENABLE_WAYLAND"`);
    const r = Bun.spawnSync(["sh", "-c", body], { env: { PATH: process.env.PATH!, HOME: runtime, XDG_RUNTIME_DIR: runtime, ...env } });
    return { code: r.exitCode, out: r.stdout.toString().trim() };
  }

  test("session values come from the live runtime dir, not from install time", async () => {
    const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "fleet-rt-"));
    const server = Bun.listen({ unix: join(dir, "wayland-1"), socket: { data() {} } });
    try {
      mkdirSync(join(dir, "hypr", "livesig_1"), { recursive: true });
      // Stale values a previous boot left in the user manager.
      expect(await resolve({ WAYLAND_DISPLAY: "wayland-9", HYPRLAND_INSTANCE_SIGNATURE: "old_0" }, dir))
        .toEqual({ code: 0, out: "wayland-1|livesig_1|1" });
      server.stop(true);
      rmSync(join(dir, "wayland-1"), { force: true });
      // No compositor yet: fail so systemd retries instead of running blind.
      expect((await resolve({}, dir)).code).toBe(1);
    } finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }
  });

  test("the unit drop-in carries no session values", async () => {
    const { cuInstall } = await import("../src/core.ts");
    let sent = "";
    await cuInstall({ hosts: { l: { name: "l", ssh: "l", os: "linux" } } }, "l", {
      exec: async (h, cmd) => { sent = cmd; return { host: h.name, ok: true, code: 0, stdout: "", stderr: "" }; },
    });
    expect(sent).toContain("ExecStart=%h/.config/cua-driver/fleet-start.sh");
    expect(sent).not.toMatch(/Environment=(WAYLAND_DISPLAY|HYPRLAND_INSTANCE_SIGNATURE|XDG_RUNTIME_DIR)=/);
  });
});

describe("feature gates", () => {
  test("a host that disables cu refuses before anything reaches it", async () => {
    const gated: FleetConfig = { hosts: { ...cfg.hosts, lin: { ...host("lin", "linux"), disable: ["cu"] } } };
    let calls = 0;
    const exec = async (target: Host): Promise<ExecResult> => { calls++; return { host: target.name, ok: true, code: 0, stdout: "{}", stderr: "" }; };
    await expect(cuRun(gated, "lin", ["get_screen_size"], undefined, { exec })).rejects.toThrow(/cu is disabled on lin/);
    await expect(cuInstall(gated, "all", { exec })).rejects.toThrow(/cu is disabled on lin/);
    expect(calls).toBe(0);
    expect((await cuRun(gated, "win", ["get_screen_size"], undefined, { exec })).result.ok).toBe(true);
  });
});
