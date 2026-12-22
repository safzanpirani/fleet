import { expect, spyOn, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildCuServer } from "../src/mcp-cu.ts";
import * as daemon from "../src/cu-daemon.ts";
import * as core from "../src/core.ts";
import type { FleetConfig } from "../src/config.ts";

const cfg: FleetConfig = { hosts: { desk: { name: "desk", ssh: "desk", os: "windows", cuBackend: "winhand" } } };
const result = { host: "desk", ok: true, code: 0, stdout: "", stderr: "" };

async function withDesktop(run: (client: Client) => Promise<void>, config = cfg) {
  const server = buildCuServer(config);
  const client = new Client({ name: "desktop-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try { await run(client); } finally { await client.close(); await server.close(); }
}

test("Cua observations match macOS accessibility roles without the AX prefix", async () => {
  const controls = spyOn(core, "cuElements").mockResolvedValue({
    host: "desk", result, available: true, total: 2,
    target: { window: { window_id: 23 } } as core.CuTarget,
    elements: [{ index: 1, label: "Save", role: "AXButton", actions: [] },
      { index: 2, label: "Name", role: "AXTextField", actions: [] }],
  });
  try {
    await withDesktop(async client => {
      const reply = await client.callTool({ name: "cu_observe", arguments: { host: "desk", window: "w23", role: "Button", screenshot: false } });
      expect(reply.content).toEqual([{ type: "text", text: 'AXButton "Save"' }]);
    }, { hosts: { desk: { name: "desk", ssh: "desk", os: "mac" } } });
  } finally { controls.mockRestore(); }
});

test("MCP action keeps the original hwnd when typing changes the title and embeds a bounded JPEG", async () => {
  const source = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const image = await new Bun.Image(source).resize(1600, 800).png().bytes();
  const inputs: string[] = [];
  const rpc = spyOn(daemon, "cuWinCall").mockImplementation(async (_cfg, host, json) => {
    const op = JSON.parse(json);
    inputs.push(`${op.method}:${op.hwnd}`);
    const data = op.method === "windows" ? { kind: "windows", windows: [{ hwnd: 42, title: "Untitled" }] }
      : op.method === "act" ? { kind: "act", detail: "typed 4 chars" } : { kind: "capture", hwnd: 42 };
    return { host, result, reply: { ok: true, result: data }, body: op.method === "capture" ? image : undefined };
  });
  try {
    await withDesktop(async client => {
      const reply = await client.callTool({ name: "cu_type", arguments: { host: "desk", window: "Untitled", text: "test" } });
      expect(inputs).toEqual(["windows:undefined", "act:42", "capture:42"]);
      expect(reply.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("typed 4 chars") });
      const shot = reply.content[1];
      if (shot?.type !== "image") throw new Error("Missing inline screenshot");
      expect(shot.mimeType).toBe("image/jpeg");
      expect(await new Bun.Image(Buffer.from(shot.data, "base64")).metadata()).toMatchObject({ format: "jpeg", width: 1280, height: 640 });
      inputs.length = 0;
      const skipped = await client.callTool({ name: "cu_key", arguments: { host: "desk", window: "42", keys: ["esc"], screenshot: false } });
      expect(skipped.content.map(c => c.type)).toEqual(["text"]);
      expect(inputs).toEqual(["act:42"]);
    });
  } finally { rpc.mockRestore(); }
});

test("failed post-action capture keeps the receipt and never repeats the input", async () => {
  const rpc = spyOn(daemon, "cuWinCall").mockResolvedValueOnce({ host: "desk", result,
    reply: { ok: true, result: { kind: "act", detail: "invoked Close" } } }).mockRejectedValue(new Error("window closed"));
  try {
    await withDesktop(async client => {
      const reply = await client.callTool({ name: "cu_click", arguments: { host: "desk", window: "42", label: "Close" } });
      expect(reply.isError).toBe(true);
      expect(reply.content[0]).toMatchObject({ text: expect.stringMatching(/invoked Close[\s\S]*window closed/) });
      expect(rpc.mock.calls.map(c => JSON.parse(c[2]).method)).toEqual(["act", "capture"]);
    });
  } finally { rpc.mockRestore(); }
});

const png = async (width: number, height: number) => new Bun.Image(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64"))
  .resize(width, height).png().bytes();

test("a pixel click maps the shrunken image back to the window and pins the frame it was taken at", async () => {
  const frame = { x: 10, y: 20, width: 2560, height: 1440 };
  const image = await png(2560, 1440);
  const acts: Record<string, unknown>[] = [];
  const batches: { steps: unknown[] }[] = [];
  const rpc = spyOn(daemon, "cuWinCall").mockImplementation(async (_cfg, host, json) => {
    const op = JSON.parse(json);
    if (op.method === "act") acts.push(op);
    if (op.method === "batch") batches.push(op);
    return { host, result, reply: { ok: true, result: op.method === "act" ? { kind: "act", detail: "clicked" } : op.method === "batch" ? { kind: "batch", steps: [] } : { kind: "capture", hwnd: 77, physical_rect: frame } },
      body: op.method === "capture" ? image : undefined };
  });
  try {
    await withDesktop(async client => {
      const click = (args: object) => client.callTool({ name: "cu_click", arguments: { host: "desk", window: "77", ...args } });
      const blind = await click({ x: 5, y: 5 });
      expect(blind.isError).toBe(true);
      expect(blind.content[0]).toMatchObject({ text: expect.stringContaining("cu_shot") });
      await client.callTool({ name: "cu_shot", arguments: { host: "desk", window: "77" } });
      expect((await click({ window: "w77", x: 5, y: 5, screenshot: false })).isError).toBe(true);
      expect((await click({ x: 1280, y: 5 })).isError).toBe(true);
      expect((await click({ x: 5 })).isError).toBe(true);
      expect((await click({ x: 5, y: 5, label: "Save" })).isError).toBe(true);
      expect(acts).toEqual([]);
      expect((await click({ x: 640, y: 360 })).isError).toBe(false);
      expect(acts[0]).toMatchObject({ hwnd: 77, target: { by: "point", x: 1281, y: 721, expect_frame: frame }, kind: { action: "invoke" }, foreground_fallback: true });
      await click({ x: 640, y: 360, foreground: true });
      expect(batches[0]!.steps).toMatchObject([{ step: "focus_window" }, { step: "act", target: { x: 1281, y: 721 }, kind: { action: "invoke" } }]);
    });
  } finally { rpc.mockRestore(); }
});

test("a Cua pixel click carries the window size its image was taken at", async () => {
  const file = `${process.env.TMPDIR ?? "/tmp"}/fleet-mcp-cu-${crypto.randomUUID()}.png`;
  await Bun.write(file, await png(1568, 772));
  const target = { window: { window_id: 23, pid: 71, width: 1602, height: 789 } } as core.CuTarget;
  const shotResult = { result, target, window: { window_id: 23 }, composited: [], localImage: file } as unknown as core.CuShotWindowResult;
  const shot = spyOn(core, "cuShotWindow").mockResolvedValue(shotResult);
  const act = spyOn(core, "cuAct").mockResolvedValue({ result, target, localImage: file } as unknown as core.CuActResult);
  try {
    await withDesktop(async client => {
      await client.callTool({ name: "cu_shot", arguments: { host: "desk", window: "w23" } });
      const click = (window: string) => client.callTool({ name: "cu_click", arguments: { host: "desk", window, x: 100, y: 200 } });
      expect((await click("23")).isError).toBe(true);
      expect(act).not.toHaveBeenCalled();
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      act.mockImplementationOnce(async () => {
        started.resolve();
        await finish.promise;
        return { result, target, localImage: file } as unknown as core.CuActResult;
      });
      const first = click("w23");
      await started.promise;
      try {
        const concurrent = await client.callTool({ name: "cu_click", arguments: { host: "all", window: "w23", x: 5, y: 5 } });
        expect(concurrent.content[0]).toMatchObject({ text: expect.stringContaining("overlaps") });
      } finally { finish.resolve(); }
      expect((await first).isError).toBe(false);
      expect(act.mock.calls[0]!.slice(2, 5)).toEqual(["w23", "click", { x: 123, y: 245 }]);
      expect(act.mock.calls[0]![5]).toMatchObject({ expectSize: { width: 1602, height: 789, pid: 71, capture: { width: 1568, height: 772 } } });
      shot.mockResolvedValue({ ...shotResult, composited: [{ window_id: 24 } as core.CuWindowInfo] });
      await client.callTool({ name: "cu_shot", arguments: { host: "desk", window: "w23" } });
      expect((await click("w23")).isError).toBe(true);
      expect(act).toHaveBeenCalledTimes(1);
    }, { hosts: { desk: { name: "desk", ssh: "desk", os: "windows" } } });
  } finally { shot.mockRestore(); act.mockRestore(); await Bun.file(file).delete(); }
});

test("an element token reaches the daemon, and a missing window is reported once without a capture", async () => {
  const ops: { method: string; target?: unknown }[] = [];
  const rpc = spyOn(daemon, "cuWinCall").mockImplementation(async (_cfg, host, json) => {
    const op = JSON.parse(json);
    ops.push(op);
    return op.method === "act" ? { host, result, reply: { ok: true, result: { kind: "act", detail: "clicked" } } }
      : { host, result: { ...result, ok: false, code: 1, stderr: "winhand: NotFound: no window" }, reply: { ok: false, error: { code: "not_found", message: "no window" } } };
  });
  try {
    await withDesktop(async client => {
      await client.callTool({ name: "cu_click", arguments: { host: "desk", window: "42", element: "s1a:2", screenshot: false } });
      expect(ops[0]!.target).toEqual({ by: "token", token: "s1a:2" });
      const both = await client.callTool({ name: "cu_click", arguments: { host: "desk", window: "42", element: "s1a:2", label: "Save" } });
      expect(both.isError).toBe(true);
      const missing = await client.callTool({ name: "cu_observe", arguments: { host: "desk", window: "42" } });
      expect(missing.isError).toBe(true);
      expect((missing.content[0] as { text: string }).text.match(/no window/g)).toHaveLength(1);
      expect(ops.map(o => o.method)).toEqual(["act", "observe"]);
    });
  } finally { rpc.mockRestore(); }
});
