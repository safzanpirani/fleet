import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { parseRemoteScreens, remoteSessionScript, serveRemoteWeb, type RemoteWeb } from "../src/remote.ts";
import { webcamPowerShellSubmission } from "../src/webcam.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

/** A unix socket standing in for the ssh forward: it greets like an RFB
 *  server, then echoes what it receives with a prefix. */
async function fakeTunnel(): Promise<{ path: string; disconnect: () => void }> {
  const dir = await mkdtemp(join(tmpdir(), "fleet-remote-"));
  const path = join(dir, "vnc.sock");
  const listener = Bun.listen({
    unix: path,
    socket: {
      open(s) { s.write("RFB 003.008\n"); },
      data(s, d) { s.write(Buffer.concat([Buffer.from("echo:"), d])); },
    },
  });
  cleanups.push(async () => { listener.stop(true); await rm(dir, { recursive: true, force: true }); });
  return { path, disconnect: () => listener.stop(true) };
}

function serve(socketPath: string): RemoteWeb {
  const web = serveRemoteWeb({ socketPath, host: "box", kind: "x11vnc", token: "t0ken" });
  cleanups.push(() => web.stop());
  return web;
}

function connect(url: string, headers: Record<string, string> = {}): Promise<{ ws: WebSocket; opened: boolean }> {
  const ws = new WebSocket(url, { headers } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  const done = Promise.withResolvers<{ ws: WebSocket; opened: boolean }>();
  ws.onopen = () => done.resolve({ ws, opened: true });
  ws.onerror = () => done.resolve({ ws, opened: false });
  ws.onclose = () => done.resolve({ ws, opened: false });
  return done.promise;
}

function nextMessage(ws: WebSocket): Promise<string> {
  const got = Promise.withResolvers<string>();
  ws.onmessage = (e) => got.resolve(Buffer.from(e.data as ArrayBuffer).toString());
  return got.promise;
}

test("every path outside the session token is a 404, and the page never leaks into another path", async () => {
  const web = serve((await fakeTunnel()).path);
  const origin = new URL(web.url).origin;
  expect((await fetch(`${origin}/`)).status).toBe(404);
  expect((await fetch(`${origin}/t0kem/`)).status).toBe(404);
  expect((await fetch(`${origin}/t0ken/../t0ken/x`)).status).toBe(404);
  const page = await fetch(web.url);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect((await fetch(`${origin}/t0ken/client.js`)).status).toBe(200);
});

test("a WebSocket from another origin is refused before anything reaches the tunnel", async () => {
  const web = serve((await fakeTunnel()).path);
  const wsUrl = web.url.replace(/^http/, "ws") + "ws";
  const foreign = await connect(wsUrl, { Origin: "http://evil.example" });
  expect(foreign.opened).toBe(false);
  const own = await connect(wsUrl, { Origin: new URL(web.url).origin });
  expect(own.opened).toBe(true);
  own.ws.close();
});

test("the bridge carries bytes both ways between the browser and the tunnel socket", async () => {
  const web = serve((await fakeTunnel()).path);
  const { ws, opened } = await connect(web.url.replace(/^http/, "ws") + "ws");
  expect(opened).toBe(true);
  expect(await nextMessage(ws)).toBe("RFB 003.008\n");
  const reply = nextMessage(ws);
  ws.send(new TextEncoder().encode("RFB 003.008\n"));
  expect(await reply).toBe("echo:RFB 003.008\n");
  ws.close();
});

test("a tunnel that refuses the connection closes the browser's WebSocket", async () => {
  const web = serve(join(tmpdir(), `fleet-remote-missing-${process.pid}.sock`));
  const { ws, opened } = await connect(web.url.replace(/^http/, "ws") + "ws");
  expect(opened).toBe(true);
  const closed = Promise.withResolvers<number>();
  ws.onclose = (e) => closed.resolve(e.code);
  expect(await closed.promise).toBe(1011);
});

test("losing an established tunnel disconnects the browser", async () => {
  const tunnel = await fakeTunnel();
  const web = serve(tunnel.path);
  const { ws, opened } = await connect(web.url.replace(/^http/, "ws") + "ws");
  expect(opened).toBe(true);
  expect(await nextMessage(ws)).toBe("RFB 003.008\n");
  const closed = Promise.withResolvers<void>();
  ws.onclose = () => closed.resolve();
  tunnel.disconnect();
  await closed.promise;
  expect(ws.readyState).toBe(WebSocket.CLOSED);
});

test("Windows session owns the host-global lock before touching TightVNC and through cleanup", () => {
  const { cmd } = remoteSessionScript("windows", { hostName: "fixture", nonce: "0".repeat(32), password: "fixture1" });
  expect(cmd).toContain("'Global\\Fleet.Remote.TightVNC'");
  expect(cmd).toContain("$lock.WaitOne($waitMs)");
  expect(cmd).toMatch(/\$fleetArmed\.Wait\(2000\)[\s\S]+?\$fleetLock=Enter-FleetVncLock/);
  expect(cmd).toMatch(/\$fleetLock=Enter-FleetVncLock[\s\S]+?\$fleetOwnVnc=\$true[\s\S]+?Start-Service \$fleetSvc/);
  expect(cmd).toMatch(/if\(\$fleetOwnVnc\)\{[\s\S]+?Stop-Service \$fleetSvc[\s\S]+?Clear-FleetVncPassword[\s\S]+?\$fleetLock\.ReleaseMutex\(\)/);
  expect(cmd).toContain("TightVNC service stopped during the remote session");
  expect(cmd).toContain("TightVNC stopped listening on 127.0.0.1:5900");
});

const powershell = Bun.which("pwsh") ?? Bun.which("powershell");
test.skipIf(!powershell)("a disconnect before READY releases a blocked Windows startup owner's mutex", async () => {
  const { cmd } = remoteSessionScript("windows", { hostName: "fixture", nonce: "0".repeat(32), password: "fixture1" });
  const name = "Global\\Fleet.Remote.TightVNC";
  const at = "  $fleetOwnVnc=$true";
  expect(cmd).toContain(at);
  // The actual watcher and mutex run in child PowerShell processes. Replace the
  // SSH ancestor lookup and return before SCM, task or registry writes.
  const prelude = `function Get-CimInstance($ClassName,$Filter){
  if($ClassName -eq 'Win32_Process'){
    if($env:FLEET_TEST_MODE -eq 'no-sshd'){ return }
    if($Filter -eq "ProcessId=$PID"){ return @{ParentProcessId=${process.pid}} }
    return @{Name='sshd.exe'}
  }
  return @{PathName='"' + (Get-Process -Id $PID).Path + '"'}
}
function Get-Service { return @{Status='Stopped'} }
`;
  const body = cmd.replace(name, `${name}.${crypto.randomUUID()}`).replace(at, `
  if($env:FLEET_TEST_MODE -eq 'hang'){
    [Console]::Out.WriteLine('fixture-held'); [Console]::Out.Flush()
    [Threading.Thread]::Sleep(12000)
  }
  [Console]::Out.WriteLine('fixture-recovered')
  return
${at}`);
  const sub = webcamPowerShellSubmission(prelude + body);
  function launch(mode: string) {
    const child = Bun.spawn([powershell!, "-NoProfile", "-NonInteractive", ...sub.args], {
      env: { ...process.env, FLEET_TEST_MODE: mode }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      timeout: 9_000, killSignal: "SIGKILL",
    });
    child.stdin.write(sub.stdin);
    child.stdin.flush();
    cleanups.push(async () => { if (child.exitCode === null) child.kill("SIGKILL"); await child.exited; });
    return child;
  }
  const refused = launch("no-sshd");
  const [reason, refusedCode] = await Promise.all([new Response(refused.stderr).text(), refused.exited]);
  expect(refusedCode).toBe(1);
  expect(reason).toContain("Could not arm the TightVNC disconnect watcher");

  const owner = launch("hang");
  const ownerError = new Response(owner.stderr).text();
  const reader = owner.stdout.getReader();
  try {
    let output = "";
    while (!output.includes("fixture-held")) {
      const next = await reader.read();
      if (next.done) throw new Error(`fixture never acquired the mutex: ${await ownerError}`);
      output += new TextDecoder().decode(next.value);
    }
    expect(output).not.toContain("FLEET-REMOTE-READY");
    owner.stdin.end();
    expect(await owner.exited, await ownerError).toBe(1);
  } finally { await reader.cancel(); }

  const recovery = launch("recover");
  const [out, err, code] = await Promise.all([new Response(recovery.stdout).text(), new Response(recovery.stderr).text(), recovery.exited]);
  expect(code, err).toBe(0);
  expect(out).toContain("fixture-recovered");
}, 12_000);

for (const stage of ["discovery", "tunnel"]) test.skipIf(process.platform === "win32")(`losing the Fleet controller kills Windows SSH during ${stage}, before READY`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "fleet-vnc-owner-"));
  const config = join(dir, "fleet.json"), socket = join(dir, "test.sock");
  const entered = Promise.withResolvers<{ stage: string; pid: number }>();
  const sshClosed = Promise.withResolvers<void>();
  const launches: string[] = [];
  let disconnected = false;
  const listener = Bun.listen({ unix: socket, socket: {
    data(_sock, chunk) {
      const [actual, pid] = chunk.toString().split(":");
      launches.push(actual!);
      entered.resolve({ stage: actual!, pid: Number(pid) });
    },
    close() { disconnected = true; sshClosed.resolve(); },
  } });
  cleanups.push(async () => { listener.stop(true); await rm(dir, { recursive: true, force: true }); });
  const winShell = stage === "tunnel" ? "powershell" : undefined;
  await writeFile(config, JSON.stringify({ hosts: { win: { ssh: "win", os: "windows", winShell } } }), { mode: 0o600 });
  await writeFile(join(dir, "ssh"), `#!${process.execPath}
const tunnel=process.argv.includes("-L");
if(tunnel) await Bun.stdin.stream().getReader().read(); // Never report READY.
await Bun.connect({unix:process.env.FLEET_TEST_SOCKET,socket:{open(s){s.write((tunnel ? "tunnel" : "discovery") + ":" + process.pid);},data(){}}});
await new Promise(() => {});
`, { mode: 0o755 });
  const cli = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "remote", "win", "--no-open"], {
    env: { ...process.env, HOME: dir, FLEET_CONFIG: config, FLEET_WIN_SHELL: "", FLEET_TEST_SOCKET: socket, PATH: dir + delimiter + process.env.PATH },
    stdout: "ignore", stderr: "pipe",
  });
  const err = new Response(cli.stderr).text();
  cleanups.push(async () => { if (cli.exitCode === null) cli.kill("SIGKILL"); await cli.exited; });
  const ssh = await Promise.race([entered.promise, cli.exited.then(async () => { throw new Error(await err); })]);
  try {
    cli.kill("SIGKILL");
    await cli.exited;
    // Bound this real child-process check; the socket close is the success signal.
    const timedOut = new Promise<"still running">((resolve) => {
      setTimeout(() => resolve("still running"), 2500).unref();
    });
    expect(await Promise.race([sshClosed.promise.then(() => "closed"), timedOut])).toBe("closed");
    await err;
    expect(ssh.stage).toBe(stage);
    expect(launches).toEqual([stage]);
  } finally { if (!disconnected) { try { process.kill(ssh.pid, "SIGKILL"); } catch {} } }
});

test("a Windows layout is moved to the framebuffer's origin, including a screen left of the main one", () => {
  const line = `FLEET-REMOTE-MONITORS ${JSON.stringify({ x: -1920, y: -200, width: 4480, height: 1640, screens: [
    { name: "DISPLAY1", x: 0, y: 0, width: 2560, height: 1440, primary: true },
    { name: "DISPLAY2", x: -1920, y: -200, width: 1920, height: 1080, primary: false },
  ] })}`;
  expect(parseRemoteScreens(["noise", line])).toEqual({ width: 4480, height: 1640, monitors: [
    { name: "DISPLAY1", x: 1920, y: 200, width: 2560, height: 1440, primary: true },
    { name: "DISPLAY2", x: 0, y: 0, width: 1920, height: 1080, primary: false },
  ] });
  // Windows PowerShell unwraps a one-element list.
  const one = `FLEET-REMOTE-MONITORS {"x":0,"y":0,"width":1920,"height":1080,"screens":{"name":"DISPLAY1","x":0,"y":0,"width":1920,"height":1080,"primary":true}}`;
  expect(parseRemoteScreens([one])?.monitors).toHaveLength(1);
  expect(parseRemoteScreens(["FLEET-REMOTE-MONITORS {\"x\":0}"])).toBeUndefined();
  expect(parseRemoteScreens([
    "FLEET-REMOTE-XRANDR Monitors: 2",
    "FLEET-REMOTE-XRANDR  0: +*DP-1 2560/597x1440/336+0+0  DP-1",
    "FLEET-REMOTE-XRANDR  1: +HDMI-1 1920/510x1080/287+2560+360  HDMI-1",
  ])).toEqual({ width: 4480, height: 1440, monitors: [
    { name: "DP-1", x: 0, y: 0, width: 2560, height: 1440, primary: true },
    { name: "HDMI-1", x: 2560, y: 360, width: 1920, height: 1080, primary: false },
  ] });
});

test("listening on every interface lists the page at each network address, never loopback", async () => {
  const { path } = await fakeTunnel();
  const web = serveRemoteWeb({ socketPath: path, host: "box", kind: "x11vnc", token: "t0ken", listen: "0.0.0.0" });
  cleanups.push(() => web.stop());
  expect(new URL(web.url).hostname).toBe("127.0.0.1");
  for (const u of web.lanUrls) {
    expect(new URL(u).hostname).not.toMatch(/^127\./);
    expect(new URL(u).pathname).toBe("/t0ken/");
  }
  expect(serve(path).lanUrls).toEqual([]);
});

for (const { name, reason, ready } of [
  { name: "startup reason interleaved with CLIXML", reason: "TightVNC service 'tvnserver' is missing; run: fleet remote win install", ready: false },
  { name: "service loss after startup", reason: "TightVNC service stopped during the remote session", ready: true },
]) test.skipIf(process.platform === "win32")(`remote reports Windows ${name}`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "fleet-remote-error-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const conf = join(dir, "fleet.json");
  await writeFile(conf, JSON.stringify({ hosts: { win: { ssh: "win", os: "windows", winShell: "powershell" } } }), { mode: 0o600 });
  await writeFile(join(dir, "ssh"), `#!/bin/sh
IFS= read -r submission
${ready ? "printf 'FLEET-REMOTE-READY tightvnc\\n'; sleep .15" : ""}
printf '%s\r\n' '#< CLIXML' "$FLEET_TEST_REASON" '<Objs Version="1.1.0.1"><S S="progress">Preparing modules</S></Objs>' >&2
exit 1
`, { mode: 0o755 });
  const cli = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "remote", "win", "--no-open"], {
    env: { ...process.env, HOME: dir, FLEET_CONFIG: conf, FLEET_TEST_REASON: reason, PATH: dir + delimiter + process.env.PATH, NO_COLOR: "1" },
    stdout: "ignore", stderr: "pipe",
  });
  const [err, code] = await Promise.all([new Response(cli.stderr).text(), cli.exited]);
  expect(code).toBe(1);
  expect(err).toContain(`win: ${ready ? "the session ended: " : ""}${reason}`);
  expect(err).not.toContain("Preparing modules");
});
