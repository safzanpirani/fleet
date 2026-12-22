import { beforeAll, describe, expect, test } from "bun:test";
import {
  cuAct, cuBatch, cuElements, cuElementSupport, cuPickElement, cuReplyRefusal, cuRun, sameRole, cuReplyText, cuResolveTargetFrom, cuVerify,
  cuWinSession, parseCuElements, takeInlineImages,
} from "../src/core.ts";
import type { CuElement, CuSnapshot } from "../src/core.ts";
import type { FleetConfig, Host } from "../src/config.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const host = (name: string, os: Host["os"]): Host => ({ name, ssh: name, os });
const cfg: FleetConfig = { hosts: { win: host("win", "windows"), lin: host("lin", "linux") } };
const ok = { host: "win", ok: true, code: 0, stdout: "", stderr: "" };

const snapshot = async (): Promise<CuSnapshot> => ({
  apps: [{ pid: 42, name: "Character Map" }], maxImageDimension: 0, result: ok,
  windows: [{ pid: 42, window_id: 7, title: "Character Map", x: 100, y: 200, width: 400, height: 300,
    on_screen: true, minimized: false, z_index: 1 }],
});
const target = async () => cuResolveTargetFrom(await snapshot(), "Character Map");

const envelope = (result: unknown, id = 3) => JSON.stringify({ jsonrpc: "2.0", id, result });

// A 1x1 PNG, so delivery's artifact validation accepts it.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64");

const elementsReply = JSON.stringify({
  snapshot_id: "s0000000c", total_element_count: 5, element_count: 5,
  elements: [
    { element_index: 0, element_token: "s0000000c:0", role: "Edit", label: "Characters to copy :", value: "",
      actions: ["set_value"], frame: { x: 150, y: 400, w: 100, h: 20 } },
    { element_index: 1, element_token: "s0000000c:1", role: "Button", label: "Select", actions: ["invoke"],
      frame: { x: 300, y: 400, w: 60, h: 20 } },
    { element_index: 2, element_token: "s0000000c:2", role: "Button", label: "Copy", actions: ["invoke"],
      frame: { x: 380, y: 400, w: 60, h: 20 } },
    { element_index: 3, element_token: "s0000000c:3", role: "CheckBox", label: "Advanced view", actions: ["toggle"],
      frame: { x: 110, y: 450, w: 90, h: 20 } },
    { element_index: 4, element_token: "s0000000c:4", role: "Button", label: "Copy all", enabled: false, actions: [],
      frame: { x: 9000, y: 9000, w: 10, h: 10 } },
  ],
});

describe("session replies", () => {
  test("a JSON-RPC envelope becomes the structured payload the CLI would print", () => {
    const text = cuReplyText(envelope({ content: [{ type: "text", text: "✅ Found 1 window" }],
      structuredContent: { windows: [{ window_id: 7 }] } }));
    expect(JSON.parse(text)).toEqual({ windows: [{ window_id: 7 }] });
  });

  test("text-only replies, errors, and plain CLI output all normalize", () => {
    expect(cuReplyText(envelope({ content: [{ type: "text", text: "✅ done" }] }))).toBe("done");
    expect(cuReplyText(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad params" } })))
      .toBe("bad params");
    expect(cuReplyText('{"effect":"unverifiable"}')).toBe('{"effect":"unverifiable"}');
    expect(cuReplyText("not json at all")).toBe("not json at all");
  });

  test("a delivery the app dropped is a refusal even with exit 0", () => {
    expect(cuReplyRefusal('{"effect":"unverifiable","escalation":{"reason":"delivery_failed"}}'))
      .toContain("--foreground");
    expect(cuReplyRefusal('{"status":"refused","refusal":{"code":"menu_path_unavailable"}}')).toContain("refused");
    expect(cuReplyRefusal('{"effect":"unverifiable","route":"accessibility"}')).toBeUndefined();
    expect(cuReplyRefusal("plain text")).toBeUndefined();
  });

  test("foreground failure keeps the actual HWND message and does not advise another route", () => {
    const text = "foreground_unavailable: exact target HWND 0xb0818, actual foreground HWND 0x74087e; no input was sent";
    const legacy = envelope({ isError: true, content: [{ type: "text", text }] });
    expect(cuReplyRefusal(legacy)).toContain(`foreground_blocked: ${text}`);
    expect(cuReplyRefusal(legacy)).toContain("bring the exact target HWND");
    expect(cuReplyRefusal(legacy)).not.toContain("--foreground");
    const modern = envelope({ isError: true, structuredContent: { refusal: { code: "foreground_blocked", message: text } } });
    expect(cuReplyRefusal(modern)).toBe(cuReplyRefusal(legacy));
    expect(cuReplyRefusal(envelope({ isError: true, content: [{ type: "text", text: "driver refused without a code" }] })))
      .toContain("driver refused without a code");
  });

  test("roles match across Windows and macOS naming", () => {
    expect(sameRole("AXButton", "Button")).toBe(true);
    expect(sameRole("Button", "AXButton")).toBe(true);
    expect(sameRole("Axis", "is")).toBe(false);
    expect(sameRole("Edit", "Button")).toBe(false);
  });

  test("a bare lookup-failure code is a refusal; data that merely has a code field is not", () => {
    expect(cuReplyRefusal('{"code":"window_id_not_found","pid":1,"suggestion":"call list_windows"}'))
      .toContain("window_id_not_found");
    expect(cuReplyRefusal('{"code":"snapshot_id_required"}')).toContain("snapshot_id_required");
    expect(cuReplyRefusal('{"code":"en_US","name":"locale"}')).toBeUndefined();
    expect(cuReplyRefusal('{"windows":[],"code":"ok"}')).toBeUndefined();
  });

  test("raw cu calls exit 1 when the driver refused with exit 0", async () => {
    const cfg: FleetConfig = { hosts: { box: { name: "box", ssh: "box", os: "linux" } } };
    const reply = (stdout: string) => async () => ({ host: "box", ok: true, code: 0, stdout, stderr: "" });
    const refused = await cuRun(cfg, "box", ["set_value", "{}"], undefined,
      { exec: reply('{"status":"refused","refusal":{"code":"snapshot_id_required"}}') });
    expect(refused.result).toMatchObject({ ok: false, code: 1 });
    expect(refused.result.stderr).toContain("fleet: the driver refused the input (snapshot_id_required)");
    const fine = await cuRun(cfg, "box", ["list_windows"], undefined, { exec: reply('{"windows":[]}') });
    expect(fine.result.ok).toBe(true);
  });
});

describe("inline images", () => {
  test("framed base64 is lifted out and the rest of stdout is kept in order", () => {
    const b64 = PNG.toString("base64");
    const stdout = ["before", "__FLEET_B64__after", b64.slice(0, 20), b64.slice(20), "__FLEET_B64END__", "after"].join("\n");
    const { images, rest } = takeInlineImages(stdout);
    expect(Buffer.from(images.get("after")!).equals(PNG)).toBe(true);
    expect(rest).toBe("before\nafter");
  });

  test("a real Bash act returns its after-image in the same round trip and deletes it", async () => {
    const root = await mkdtemp(join(tmpdir(), "fleet-cu-inline-"));
    const png = join(root, "fixture.png");
    const driver = join(root, "cua-driver");
    try {
      await writeFile(png, PNG);
      await writeFile(driver, `#!${process.execPath}\n`
        + `const payload = JSON.parse(await Bun.stdin.text());\n`
        + `if (process.argv[2] === 'get_window_state') await Bun.write(payload.screenshot_out_file, Bun.file(${JSON.stringify(png)}));\n`
        + `else console.log('{"effect":"unverifiable"}');\n`, { mode: 0o755 });
      const calls: string[] = [];
      const out = join(root, "local", "after.png");
      const result = await cuAct(cfg, "lin", "Character Map", "click", { x: 1, y: 1 }, { settleMs: 0, imageOut: out }, {
        snapshot,
        exec: async (h, script) => {
          calls.push(script);
          const proc = Bun.spawn(["/bin/bash", "-s"], {
            env: { ...process.env, TMPDIR: root },
            stdin: new TextEncoder().encode(script.replace(/^fcd=.*$/m, `fcd='${driver}'`)),
            stdout: "pipe", stderr: "pipe",
          });
          const [code, stdout, stderr] = await Promise.all([
            proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
          return { host: h.name, ok: code === 0, code, stdout, stderr };
        },
      });
      expect(result.result.ok, result.result.stderr).toBe(true);
      expect(result.effect).toBe("no_change");
      expect(calls.length).toBe(1);
      expect((await readFile(out)).equals(PNG)).toBe(true);
      const leftovers = [...new Bun.Glob("fleet_cu_*").scanSync(root)];
      expect(leftovers).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("Windows session transport", () => {
  const reply = (actReply: string) => [
    "__FLEET_HASH__A|aa", "__FLEET_CAP__act|", actReply, "__FLEET_END__", "__FLEET_HASH__B|aa",
  ].join("\n");

  test("one mcp session carries the captures and the action, then closes", async () => {
    let script = "";
    const r = await cuAct(cfg, "win", "Character Map", "click", { x: 5, y: 5 }, {}, {
      snapshot,
      exec: async (h, command) => {
        script = command;
        return { ...ok, host: h.name, stdout: reply(envelope({ content: [{ type: "text", text: "clicked" }],
          structuredContent: { effect: "unverifiable", route: "accessibility" } })) };
      },
    });
    expect(script).toContain("mcp --socket \\\\.\\pipe\\cua-driver");
    expect(script).toContain(`Invoke-FleetCua 'click' '{"x":5,"y":5,"pid":42,"window_id":7}'`);
    expect(script.match(/Invoke-FleetCua 'get_window_state'/g)?.length).toBe(3);
    expect(script.lastIndexOf("Stop-FleetCua\n")).toBeGreaterThan(script.indexOf("$hC"));
    expect(JSON.parse(r.driverOutput)).toEqual({ effect: "unverifiable", route: "accessibility" });
    expect(r.result.ok).toBe(true);
  });

  test("a session reply that says delivery failed fails the action", async () => {
    const r = await cuAct(cfg, "win", "Character Map", "press_key", { key: "a" }, {}, {
      snapshot,
      exec: async (h) => ({ ...ok, host: h.name, stdout: reply(envelope({ content: [],
        structuredContent: { effect: "unverifiable", escalation: { reason: "delivery_failed", target: "foreground" } } })) }),
    });
    expect(r.result.ok).toBe(false);
    expect(r.refusal).toContain("delivery_failed");
    expect(r.result.stderr).toContain("--foreground");
  });

  test("a single action preserves structured uncertainty despite changed pixels", async () => {
    const r = await cuAct(cfg, "win", "Character Map", "press_key", { key: "a" }, {}, {
      snapshot,
      exec: async (h) => ({ ...ok, host: h.name, stdout: ["__FLEET_HASH__A|aa", "__FLEET_CAP__act|",
        envelope({ isError: true, content: [{ type: "text", text: '{"execution_state":"unknown"}' }],
          structuredContent: { effect: "changed" } }), "__FLEET_END__", "__FLEET_HASH__B|bb", "__FLEET_HASH__C|bb"].join("\n") }),
    });
    expect(r).toMatchObject({ unconfirmed: true, effect: "indeterminate", result: { ok: false } });
    expect(r.refusal).toBeUndefined();
    expect(r.result.stderr).toContain("inspect the window before issuing more input");
  });
});

// Runs the generated PowerShell (including Invoke-FleetCua); substitute only
// the driver transport. The opt-in Windows runner needs no desktop or driver.
const ps = Bun.which("pwsh");
const psMain = process.env.FLEET_CU_TEST_MAIN === "1";

// The generated script's driver-path prelude joins $env:LOCALAPPDATA, which
// pwsh on Linux and macOS leaves unset; give it the value Windows always has.
const windowsEnv = "if (-not $env:LOCALAPPDATA) { $env:LOCALAPPDATA = [IO.Path]::GetTempPath() }\n";

async function runPs(script: string) {
  const args = psMain ? ["fleet", "exec", "--raw", "main", script]
    : [ps!, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(windowsEnv + script, "utf16le").toString("base64")];
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", timeout: 12000, killSignal: "SIGKILL" });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, ok: code === 0, stdout, stderr };
}
const windowsTokenDriver = String.raw`
$env:TEMP = [IO.Path]::GetTempPath()
$script:fcuP = $true
$script:fcuCli = $false
$script:minted = ''
function Stop-FleetCua {}
function Send-FleetCua($method, $params) {
  $msg = $params | ConvertFrom-Json
  $args = $msg.arguments
  if ($method -ne 'tools/call' -or $args.pid -ne 42 -or $args.window_id -ne 7) { throw 'wrong target' }
  $script:fcuId++
  $state = @{}
  if ($msg.name -eq 'get_window_state') {
    $script:minted = ''
    if ($args.screenshot_out_file) {
      [IO.File]::WriteAllText($args.screenshot_out_file, 'unchanged pixels')
      [Console]::Error.WriteLine('bitmap')
    } else {
      $script:minted = 'this-connection:' + $script:fcuId
      [Console]::Error.WriteLine('tree')
      $state.elements = @(
        @{element_index=1; element_token=$script:minted + ':1'; label='Copy list'; role='Button'},
        @{element_index=2; element_token=$script:minted + ':2'; label='Copy'; role='Button'},
        @{element_index=3; element_token=$script:minted + ':3'; label='Copy'; role='Button'})
    }
  } elseif ($msg.name -eq 'verify_state') {
    [Console]::Error.WriteLine('check')
    $script:minted = ''
    $state.status = 'unsatisfied'
  } else {
    [Console]::Error.WriteLine($msg.name + ' ' + $args.element_token)
    if (-not $script:minted -or $args.element_token -cne ($script:minted + ':3')) { $state = @{refusal='stale_element_token'} }
    else { $state = @{route='accessibility'; effect='unverifiable'} }
  }
  $script:fcuResponse = [ordered]@{jsonrpc='2.0'; id=$script:fcuId; result=@{structuredContent=$state}}
  return $script:fcuResponse | ConvertTo-Json -Compress -Depth 8
}`;

test.skipIf(!ps && !psMain)("Windows label actions capture, mint a fresh token, deliver once, then capture", async () => {
  const run = async (nth?: number) => {
    const r = await cuAct(cfg, "win", "Character Map", "click", {}, { settleMs: 0, element: { label: "copy", role: "AXButton", nth } }, {
      snapshot,
      elements: async () => { throw new Error("must not mint a token in a separate call"); },
      exec: async (h, script) => ({ host: h.name, ...await runPs(script.replace(/^Start-FleetCua$/m, windowsTokenDriver)) }),
    });
    return r;
  };
  const picked = await run(2);
  expect(picked.result.stderr.trim().split(/\r?\n/)).toEqual(["bitmap", "tree", "click this-connection:2:3", "bitmap"]);
  expect(picked.result.ok).toBe(true);
  expect(picked.element?.index).toBe(3);
  expect(JSON.parse(picked.driverOutput)).toEqual({ route: "accessibility", effect: "unverifiable" });
  const ambiguous = await run();
  expect(ambiguous.result.stderr.trim().split(/\r?\n/)).toEqual(["bitmap", "tree", "bitmap"]);
  expect(ambiguous.result.ok).toBe(false);
  expect(ambiguous.refusal).toContain("2 elements match");
});

test.skipIf(!ps && !psMain)("Windows batch stops after a failed check and does not mint later tokens", async () => {
  const input = { tool: "click", element: { label: "Copy", role: "Button", nth: 2 } } as const;
  const r = await cuBatch(cfg, "win", "Character Map", [
    input, { tool: "verify_state", args: { expect: [{ window: { exists: true } }] } }, input,
  ], { settleMs: 0 }, {
    snapshot,
    exec: async (h, script) => ({ host: h.name, ...await runPs(script.replace(/^Start-FleetCua$/m, windowsTokenDriver)) }),
  });
  expect(r.result.ok).toBe(false);
  expect(r.result.stderr.trim().split(/\r?\n/)).toEqual(["bitmap", "tree", "click this-connection:2:3", "check", "bitmap"]);
  expect(r.actions.map((step) => step.status)).toEqual(["completed", "failed", "not_run"]);
  expect(JSON.parse(r.actions[1]!.driverOutput)).toEqual({ status: "unsatisfied" });
});

test.skipIf(!ps && !psMain)("Windows batch stops on an unknown acknowledgement", async () => {
  const input = { tool: "click", element: { label: "Copy", role: "Button", nth: 2 } } as const;
  const unknown = windowsTokenDriver.replace("effect='unverifiable'", "status='unknown'");
  const r = await cuBatch(cfg, "win", "Character Map", [input, input], { settleMs: 0 }, {
    snapshot,
    exec: async (h, script) => ({ host: h.name, ...await runPs(script.replace(/^Start-FleetCua$/m, unknown)) }),
  });
  expect(r.actions.map((step) => step.status)).toEqual(["unconfirmed", "not_run"]);
  expect(r.result.stderr).toContain("inspect the window");
  expect(r.result.stderr.match(/click this-connection/g)).toHaveLength(1);
});

test.skipIf(!ps && !psMain)("Windows MCP isError with unknown execution is unconfirmed", async () => {
  const input = { tool: "click", element: { label: "Copy", role: "Button", nth: 2 } } as const;
  const unknown = windowsTokenDriver.replace("effect='unverifiable'", "execution_state='unknown'")
    .replace("result=@{structuredContent=$state}", "result=@{structuredContent=$state; isError=($state.execution_state -eq 'unknown')}");
  const r = await cuBatch(cfg, "win", "Character Map", [input, input], { settleMs: 0 }, {
    snapshot,
    exec: async (h, script) => ({ host: h.name, ...await runPs(script.replace(/^Start-FleetCua$/m, unknown)) }),
  });
  expect(r.actions.map((step) => step.status)).toEqual(["unconfirmed", "not_run"]);
  expect(r.result.stderr).toContain("inspect the window");
  expect(r.result.stderr.match(/click this-connection/g)).toHaveLength(1);
});

test.each([-3_600_000, 3_600_000])("Windows admission uses the host clock sample (offset %i ms)", async (offset) => {
  const hostMs = Date.now() + offset;
  let cutoff: number | undefined;
  await cuAct(cfg, "win", "Character Map", "press_key", { key: "Tab" }, { settleMs: 0 }, {
    snapshot: async () => ({ ...await snapshot(), clock: { hostMs, receivedAt: performance.now() } }),
    exec: async (h, script) => {
      cutoff = Number(script.match(/(\d+)L - \[DateTimeOffset\]::UtcNow.ToUnixTimeMilliseconds/)?.[1]);
      return { ...ok, host: h.name };
    },
  });
  expect(cutoff).toBeGreaterThan(hostMs + 33_000);
  expect(cutoff).toBeLessThanOrEqual(hostMs + 34_000);
});

for (const unknown of [false, true]) {
  test.skipIf(!ps && !psMain)(`Windows region handles a reordered RPC error (unknown execution: ${unknown})`, async () => {
    const failure = JSON.stringify({ error: { code: -32603, message: "click error", data: unknown ? { execution_state: "unknown" } : {} },
      id: 99, jsonrpc: "2.0" });
    const fixture = String.raw`
$env:TEMP = [IO.Path]::GetTempPath()
$script:fcuP = $true; $script:fcuCli = $false
function Stop-FleetCua {}
function Send-FleetCua($method, $params) {
  $request = $params | ConvertFrom-Json
  $args = $request.arguments
  if ($args.pid -and ($args.pid -ne 42 -or $args.window_id -ne 7)) { throw 'wrong window' }
  if ($request.name -eq 'get_window_state') {
    if ($args.screenshot_out_file) { [IO.File]::WriteAllText($args.screenshot_out_file, 'pixels') }
    $state = @{capture_id='capture-1'; screenshot_width=400; screenshot_height=300}
  } elseif ($request.name -eq 'parse_visual_regions') {
    $state = @{regions=@(@{id='text-1'; kind='text'; text='Save'; confidence=0.9; bounds=@{x=10; y=20; width=40; height=20}})}
  } elseif ($request.name -eq 'click') {
    if ($args.capture_id -ne 'capture-1') { throw 'missing capture binding' }
    $reply = '${failure}'
    $script:fcuResponse = $reply | ConvertFrom-Json
    return $reply
  } else { throw 'unexpected request' }
  $script:fcuResponse = @{jsonrpc='2.0'; id=99; result=@{structuredContent=$state}}
  return $script:fcuResponse | ConvertTo-Json -Depth 12 -Compress
}`;
    let remoteCode: number | undefined;
    const r = await cuAct(cfg, "win", "Character Map", "click", {}, { settleMs: 0, region: { text: "Save" } }, {
      snapshot,
      exec: async (h, script) => {
        const result = await runPs(script.replace(/^Start-FleetCua$/m, fixture));
        remoteCode = result.code;
        return { host: h.name, ...result };
      },
    });
    expect(remoteCode).toBe(1);
    expect(r.result.ok).toBe(false);
    if (unknown) {
      expect(r.unconfirmed).toBe(true);
      expect(r.result.stderr).toContain("inspect the window");
    } else {
      expect(r.unconfirmed).toBeUndefined();
      expect(r.refusal).toContain("click error");
    }
  });
}

test("a pixel from an old image cannot target a new owner, scale, size or overlapping dialog", async () => {
  const original = await snapshot();
  const win = original.windows[0]!;
  const expectSize = { width: 400, height: 300, pid: 42, capture: { width: 400, height: 300 } };
  let dispatched = false;
  for (const change of [
    { windows: [{ ...win, pid: 43 }] },
    { maxImageDimension: 200 },
    { windows: [{ ...win, height: 250 }] },
    { windows: [win, { ...win, window_id: 8, z_index: 2 }] },
  ]) {
    await expect(cuAct(cfg, "win", "w7", "click", { x: 1, y: 2 }, { expectSize }, {
      snapshot: async () => ({ ...original, ...change }),
      exec: async () => { dispatched = true; return ok; },
    })).rejects.toThrow("No input sent");
  }
  expect(dispatched).toBe(false);
});

test("a pixel click accepts an image one pixel off the predicted capture size", async () => {
  const { stdout } = await cuAct(cfg, "win", "w7", "click", { x: 1, y: 2 }, { expectSize: { width: 400, height: 300, capture: { width: 399, height: 299 } } }, {
    snapshot, exec: async () => { throw new Error("dispatched"); },
  }).then(r => r.result, (e: Error) => ({ stdout: e.message }));
  expect(stdout).toBe("dispatched");
});

test("verified Windows actions reject old tokens before contacting the host", async () => {
  for (const [opts, payload] of [[{ element: { token: "old:3" } }, {}], [{}, { element_index: 3, snapshot_id: "old" }]] as const) {
    await expect(cuAct(cfg, "win", "Character Map", "click", payload, opts, {
      snapshot: async () => { throw new Error("must not contact the host"); },
    })).rejects.toThrow("use --label");
  }
});

test.skipIf(!ps && !psMain)("Windows MCP matches reordered envelopes and bounds silent replies without replay", async () => {
  const driver = String.raw`
while ($null -ne ($line = [Console]::ReadLine())) {
  $r = $line | ConvertFrom-Json
  if ($null -eq $r.id) { continue }
  [IO.File]::AppendAllText($env:FLEET_CU_RPC_FIXTURE, $r.method + ';')
  if (($env:FLEET_CU_RPC_MODE -eq 'init' -and $r.method -eq 'initialize') -or
      ($env:FLEET_CU_RPC_MODE -eq 'act' -and $r.method -eq 'tools/call')) {
    [void]([Threading.ManualResetEvent]::new($false).WaitOne())
  }
  [Console]::WriteLine('{"method":"notifications/message","jsonrpc":"2.0"}')
  [Console]::WriteLine(('{"jsonrpc":"2.0","id":"' + $r.id + '","error":{"message":"wrong string ID"}}'))
  if ($env:FLEET_CU_RPC_MODE -eq 'malformed' -and $r.method -eq 'tools/call') {
    [Console]::WriteLine((@{jsonrpc='2.0'; id=$r.id} | ConvertTo-Json -Compress)); break
  }
  [Console]::WriteLine(('{"result":{"structuredContent":{"status":"ok"}},"id":' + $r.id + ',"jsonrpc":"2.0"}'))
}`;
  const cmd = `-NoProfile -NonInteractive -EncodedCommand ${Buffer.from(driver, "utf16le").toString("base64")}`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$fcd = (Get-Process -Id $PID).Path',
    '$env:FLEET_CU_RPC_FIXTURE = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())',
    "try { foreach ($envMode in @('ok','init','act','malformed')) {",
    '  $env:FLEET_CU_RPC_MODE = $envMode',
    "  [IO.File]::WriteAllText($env:FLEET_CU_RPC_FIXTURE, '')",
    cuWinSession(1750).replace(/'mcp --socket [^']*'/, `'${cmd}'`),
    "  $reply = Invoke-FleetCua 'press_key' '{}'",
    '  $code = $LASTEXITCODE; Stop-FleetCua',
    '  @{mode=$envMode; reply=$reply; code=$code; calls=[IO.File]::ReadAllText($env:FLEET_CU_RPC_FIXTURE)} | ConvertTo-Json -Compress',
    '} } finally { Remove-Item -LiteralPath $env:FLEET_CU_RPC_FIXTURE -Force -ErrorAction SilentlyContinue }',
  ].join("\n");
  const r = await runPs(script);
  expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
  const [success, init, act, malformed] = r.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  expect(success).toMatchObject({ mode: "ok", code: 0, calls: "initialize;tools/call;" });
  expect(JSON.parse(cuReplyText(success.reply))).toEqual({ status: "ok" });
  expect(init).toMatchObject({ mode: "init", code: 123, calls: "initialize;", reply: expect.stringContaining("was not sent") });
  expect(act).toMatchObject({ mode: "act", code: 125, calls: "initialize;tools/call;", reply: expect.stringContaining("outcome is unknown") });
  expect(malformed).toMatchObject({ code: 125, calls: "initialize;tools/call;", reply: expect.stringContaining("outcome is unknown") });
}, 15000);

test.skipIf(!ps && !psMain)("Windows CLI fallback stops an overrunning call and refuses the next one", async () => {
  const child = "[IO.File]::AppendAllText($env:FLEET_CU_CLI_FIXTURE,'sent;'); [void]([Threading.ManualResetEvent]::new($false).WaitOne())";
  const cmd = `-NoProfile -NonInteractive -EncodedCommand ${Buffer.from(child, "utf16le").toString("base64")}`;
  const program = [
    "$ErrorActionPreference='Stop'",
    '$env:FLEET_CU_CLI_FIXTURE = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())',
    "try {",
    cuWinSession(1500).replace("$psi.Arguments = $tool", `$psi.Arguments = '${cmd}'`)
      .replace(/^Start-FleetCua$/m, "$script:fcuCli = $true; $fcd=(Get-Process -Id $PID).Path"),
    "$one = Invoke-FleetCua 'press_key' '{}'; $oneCode = $LASTEXITCODE",
    "$two = Invoke-FleetCua 'press_key' '{}'; $twoCode = $LASTEXITCODE",
    "@{first=$one; firstCode=$oneCode; second=$two; secondCode=$twoCode; calls=[IO.File]::ReadAllText($env:FLEET_CU_CLI_FIXTURE)} | ConvertTo-Json -Compress",
    "} finally { Remove-Item -LiteralPath $env:FLEET_CU_CLI_FIXTURE -Force -ErrorAction SilentlyContinue }",
  ].join("\n");
  const r = await runPs(program);
  expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
  expect(JSON.parse(r.stdout)).toMatchObject({ firstCode: 124, secondCode: 123, calls: "sent;",
    first: expect.stringContaining("outcome is unknown"), second: expect.stringContaining("was not sent") });
}, 12000);

describe("elements", () => {
  test("structured elements parse with tokens and a window-local center", async () => {
    const t = await target();
    const parsed = parseCuElements(elementsReply, t);
    expect(parsed.available).toBe(true);
    expect(parsed.snapshotId).toBe("s0000000c");
    expect(parsed.elements[1]).toMatchObject({ token: "s0000000c:1", role: "Button", label: "Select", actions: ["invoke"] });
    // frame center (330, 410) on screen, window origin (100, 200)
    expect(parsed.elements[1]!.center).toEqual({ x: 230, y: 210 });
    // a frame outside the window is not trusted as a click point
    expect(parsed.elements[4]!.center).toBeUndefined();
  });

  test("an empty or degraded walk says elements are unavailable", async () => {
    const t = await target();
    expect(parseCuElements('{"elements":[],"total_element_count":0}', t).available).toBe(false);
    expect(parseCuElements('{"elements":[],"degraded":true,"total_element_count":3}', t).available).toBe(false);
    expect(parseCuElements("no json", t).available).toBe(false);
  });

  test("the tree read skips the screenshot and projects host-side", async () => {
    let args: string[] = [];
    const r = await cuElements(cfg, "win", "Character Map", { filter: "copy" }, {
      snapshot,
      run: async (_c, _s, a) => { args = a; return { host: "win", result: { ...ok, stdout: elementsReply } }; },
    });
    expect(args[0]).toBe("get_window_state");
    expect(JSON.parse(args[1]!)).toEqual({ pid: 42, window_id: 7, include_screenshot: false, query: "copy" });
    expect(r.elements.length).toBe(5);
  });

  const cappedEmpty = '{"elements":[],"degraded":true,"element_count":0,"total_element_count":0}';

  test("a small --max that walks no control is reported as bounded, not unavailable", async () => {
    // cua-driver counts containers against max_elements: charmap with 15
    // controls returned nothing for max_elements 3.
    const run = async () => ({ host: "win", result: { ...ok, stdout: cappedEmpty } });
    expect((await cuElements(cfg, "win", "Character Map", { maxElements: 3 }, { snapshot, run })).bounded).toBe(true);
    expect((await cuElements(cfg, "win", "Character Map", {}, { snapshot, run })).bounded).toBeUndefined();
  });

  test("element support retries uncapped before calling a window unavailable", async () => {
    const calls: any[] = [];
    const r = await cuElementSupport(cfg, "win", "Character Map", {
      snapshot,
      run: async (_c, _s, a) => {
        calls.push(JSON.parse(a[1]!));
        return { host: "win", result: { ...ok, stdout: calls.length === 1 ? cappedEmpty : elementsReply } };
      },
    });
    expect(calls.map((c) => c.max_elements)).toEqual([40, undefined]);
    expect(r.available).toBe(true);
  });
});

describe("picking an element", () => {
  let elements: CuElement[] = [];
  beforeAll(async () => { elements = parseCuElements(elementsReply, await target()).elements; });

  test("an exact label beats a substring match", () => {
    expect(cuPickElement(elements, { label: "copy" }).token).toBe("s0000000c:2");
  });

  test("role narrows, and a substring match stands in when nothing is exact", () => {
    expect(cuPickElement(elements, { label: "characters", role: "edit" }).token).toBe("s0000000c:0");
  });

  test("an ambiguous label is refused with every candidate's token", () => {
    expect(() => cuPickElement(elements, { role: "Button" })).toThrow(/3 elements match role Button[\s\S]*s0000000c:4/);
    expect(cuPickElement(elements, { role: "Button", nth: 2 }).label).toBe("Copy");
    expect(() => cuPickElement(elements, { role: "Button", nth: 4 })).toThrow("--nth must be from 1 to 3");
  });

  test("a missing label lists what exists instead of failing blankly", () => {
    expect(() => cuPickElement(elements, { label: "Save" })).toThrow(/no element with label "Save"[\s\S]*Advanced view/);
  });
});

describe("element-addressed actions", () => {
  test("a label resolves to a token that replaces x,y in the action", async () => {
    let script = "";
    const r = await cuAct(cfg, "lin", "Character Map", "click", {}, { element: { label: "Select" } }, {
      snapshot,
      elements: async (_c, _s, _q, opts, deps) => {
        expect(opts?.filter).toBe("Select");
        return { host: "lin", result: ok, ...parseCuElements(elementsReply, deps!.target!) };
      },
      exec: async (h, command) => { script = command; return { ...ok, host: h.name, stdout: "__FLEET_HASH__A|aa\n__FLEET_HASH__B|aa" }; },
    });
    // Off Windows the token is honoured only inside the session that read it,
    // so the action re-reads the tree and acts in one driver session.
    expect(script).toContain("_fleet_element");
    const cfgB64 = script.match(/"\$fcd" '([A-Za-z0-9+/=]+)'/)![1]!;
    const sent = JSON.parse(Buffer.from(cfgB64, "base64").toString());
    expect(sent.tool).toBe("click");
    expect(sent.args).toMatchObject({ element_token: "s0000000c:1", pid: 42, window_id: 7 });
    expect(sent.element).toMatchObject({ role: r.element!.role, label: "Select" });
    expect(r.element?.label).toBe("Select");
  });

  test("a control gone by the in-session re-read fails the action", async () => {
    const gone = JSON.stringify({ status: "refused", refusal: { code: "element_not_found", message: "the control is no longer in the window; nothing was sent" } });
    const r = await cuAct(cfg, "lin", "Character Map", "click", {}, { element: { label: "Select" } }, {
      snapshot,
      elements: async (_c, _s, _q, _o, deps) => ({ host: "lin", result: ok, ...parseCuElements(elementsReply, deps!.target!) }),
      exec: async (h) => ({ ...ok, host: h.name, stdout: `__FLEET_HASH__A|aa\n__FLEET_CAP__act|\n${gone}\n__FLEET_END__\n__FLEET_HASH__B|aa` }),
    });
    expect(r.result.ok).toBe(false);
    expect(r.refusal).toBeDefined();
    expect(r.driverOutput).toContain("element_not_found");
  });

  test("a token needs no tree read", async () => {
    let script = "";
    await cuAct(cfg, "lin", "Character Map", "click", {}, { element: { token: "s00000009:4" } }, {
      snapshot,
      elements: async () => { throw new Error("must not read the tree"); },
      exec: async (h, command) => { script = command; return { ...ok, host: h.name, stdout: "" }; },
    });
    expect(script).toContain('"element_token":"s00000009:4"');
  });

  const withValue = (value: string) => elementsReply.replace('"value":""', `"value":${JSON.stringify(value)}`);
  const typeInto = async (hashes: string, driverReply: string, valueAfter: string, tool = "type_text") => {
    let reads = 0;
    const r = await cuAct(cfg, "lin", "Character Map", tool, tool === "set_value" ? { value: "fleet" } : { text: "fleet" },
      { element: { label: "Characters to copy" } }, {
        snapshot,
        elements: async (_c, _s, _q, _o, deps) => ({ host: "lin", result: ok,
          ...parseCuElements(reads++ ? withValue(valueAfter) : elementsReply, deps!.target!) }),
        exec: async (h) => ({ ...ok, host: h.name,
          stdout: `__FLEET_HASH__A|aa\n__FLEET_CAP__act|\n${driverReply}\n__FLEET_END__\n${hashes}` }),
      });
    return { r, reads };
  };
  const delivered = JSON.stringify({ route: "accessibility", effect: "unverifiable" });
  const refused = JSON.stringify({ route: "synthetic_events", escalation: { reason: "delivery_failed" } });

  test("text that arrived settles an indeterminate pixel check by the control's value", async () => {
    const { r, reads } = await typeInto("__FLEET_HASH__B|bb\n__FLEET_HASH__C|cc", delivered, "fleet ", "set_value");
    expect(reads).toBe(2);
    expect(r.effect).toBe("changed");
    expect(r.reason).toContain('now reads "fleet"');
    expect(r.valueAfter).toBe("fleet ");
    expect(r.result.ok).toBe(true);
  });

  test("a delivery_failed type_text whose text arrived is not a refusal", async () => {
    // cua-driver 0.28.2 on Windows reports delivery_failed for charmap's Search
    // field although every character lands there.
    const { r } = await typeInto("__FLEET_HASH__B|aa", refused, "fleet");
    expect(r.refusal).toBeUndefined();
    expect(r.effect).toBe("changed");
    expect(r.reason).toContain("although cua-driver said");
    expect(r.result.ok).toBe(true);
    expect(r.result.code).toBe(0);
  });

  test("a refusal stands when the value did not change or lacks the text", async () => {
    for (const after of ["", "fle"]) {
      const { r } = await typeInto("__FLEET_HASH__B|aa", refused, after);
      expect(r.refusal).toBeDefined();
      expect(r.result.ok).toBe(false);
      expect(r.valueAfter).toBe(after);
    }
  });

  test("pixels that already changed need no value read", async () => {
    const { r, reads } = await typeInto("__FLEET_HASH__B|bb\n__FLEET_HASH__C|bb", delivered, "fleet");
    expect(reads).toBe(1);
    expect(r.effect).toBe("changed");
    expect(r.valueAfter).toBeUndefined();
  });

  const checkbox = (on: boolean) =>
    elementsReply.replace('"label":"Advanced view","actions"', `"label":"Advanced view","selected":${on},"actions"`);
  const clickToggle = async (hashes: string, before: boolean, after: boolean) => {
    let reads = 0;
    const r = await cuAct(cfg, "lin", "Character Map", "click", {}, { element: { label: "Advanced view" } }, {
      snapshot,
      elements: async (_c, _s, _q, _o, deps) => ({ host: "lin", result: ok,
        ...parseCuElements(checkbox(reads++ ? after : before), deps!.target!) }),
      exec: async (h) => ({ ...ok, host: h.name,
        stdout: `__FLEET_HASH__A|aa\n__FLEET_CAP__act|\n${delivered}\n__FLEET_END__\n${hashes}` }),
    });
    return { r, reads };
  };

  test("a checkbox click is judged by its toggle state, not by pixels a caret moved", async () => {
    const moved = "__FLEET_HASH__B|bb\n__FLEET_HASH__C|bb";
    const same = await clickToggle(moved, false, false);
    expect(same.reads).toBe(2);
    expect(same.r.effect).toBe("no_change");
    expect(same.r.reason).toContain('"Advanced view" is still off although');
    const flipped = await clickToggle("__FLEET_HASH__B|aa", false, true);
    expect(flipped.r.effect).toBe("changed");
    expect(flipped.r.reason).toContain("is now on");
  });

  test("an element and a pixel point cannot both address one action", async () => {
    await expect(cuAct(cfg, "lin", "Character Map", "click", { x: 1, y: 1 }, { element: { label: "Select" } }, {
      snapshot, exec: async () => { throw new Error("must not deliver input"); },
    })).rejects.toThrow("not both");
  });
});

describe("verify", () => {
  const run = (stdout: string, code = 0) => async (_c: FleetConfig, _s: string, args: string[]) => {
    run.last = args;
    return { host: "win", result: { ...ok, ok: code === 0, code, stdout } };
  };
  run.last = [] as string[];

  test("predicates go to verify_state against the exact window", async () => {
    const r = await cuVerify(cfg, "win", "Character Map",
      [{ element: { selector: { label_contains: "Search" }, exists: true } }], { timeoutMs: 0 }, {
        snapshot,
        run: run(JSON.stringify({ status: "satisfied", elapsed_ms: 12, predicates: [
          { index: 0, status: "satisfied", observed_json: '{"label":"Search for :"}', unknown_reason: null }] })),
      });
    expect(JSON.parse(run.last[1]!)).toMatchObject({ pid: 42, window_id: 7, timeout_ms: 0 });
    expect(r.status).toBe("satisfied");
    expect(r.result.ok).toBe(true);
    expect(r.predicates[0]).toEqual({ index: 0, status: "satisfied", observed: { label: "Search for :" } });
  });

  test.each(["unsatisfied", "unknown"])("%s is never success", async (status) => {
    const r = await cuVerify(cfg, "win", "Character Map", [{ window: { exists: true } }], {}, {
      snapshot, run: run(JSON.stringify({ status, predicates: [{ index: 0, status, unknown_reason: "unsupported_predicate" }] })),
    });
    expect(r.status).toBe(status as any);
    expect(r.result.ok).toBe(false);
    expect(r.predicates[0]!.reason).toBe("unsupported_predicate");
  });

  test("a value that differs only by UIA padding satisfies --value", async () => {
    const pred = (value: string) => [{ element: { selector: { label_contains: "Result" }, exists: true, value_equals: value } }];
    const reply = JSON.stringify({ status: "unsatisfied", predicates: [
      { index: 0, status: "unsatisfied", observed_json: '{"label":"Result","value":"69104 "}' }] });
    const r = await cuVerify(cfg, "win", "Character Map", pred("69104"), {}, { snapshot, run: run(reply) });
    expect(r.status).toBe("satisfied");
    expect(r.result.ok).toBe(true);
    expect(r.predicates[0]!.reason).toContain("trimming");
    const wrong = await cuVerify(cfg, "win", "Character Map", pred("69105"), {}, { snapshot, run: run(reply) });
    expect(wrong.status).toBe("unsatisfied");
  });

  test("bad bounds are refused before any host call", async () => {
    await expect(cuVerify(cfg, "win", "x", [], {}, { snapshot })).rejects.toThrow("1 to 8");
    await expect(cuVerify(cfg, "win", "x", [{}], { timeoutMs: 20000 }, { snapshot })).rejects.toThrow("timeout");
  });
});
