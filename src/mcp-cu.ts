import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { COMPUTER_DESCRIPTION, computerSchema } from "./computer.ts";
import { computerService } from "./computer-hosts.ts";
import { assertFeature, resolveHosts, type FleetConfig, type Host } from "./config.ts";
import { cuAct, cuBatch, cuElements, cuShotWindow, cuSnapshot, cuVerify, routeSelector, sameRole, type CuBatchAction, type CuWindowInfo } from "./core.ts";
import {
  cuWinBatchOp, cuWinCall, cuWinCaptureFrame, cuWinElementTarget, cuWinFailed, cuWinOp, cuWinScrollOp, cuWinTarget,
  formatCuWinReply, numText, resolveWinWindow, type CuWinFrame, type CuWinReply,
} from "./cu-daemon.ts";

const host = z.string().trim().min(1).describe("One fleet desktop host, e.g. main.");
const window = z.string().trim().min(1).describe("Window title, process or ID from cu_windows. Prefer the ID (Winhand: numeric hwnd, Cua: w123).");
const screenshot = z.boolean().optional().describe("Include the resulting window image (default true).");
const label = z.string().min(1);
const role = z.string().min(1).optional();
const pixel = z.int().min(0).optional().describe("Pixel in the last image of this window ID, for controls without a label.");
const base = { host, window, screenshot };
const element = z.string().min(1).optional().describe("Winhand element token from cu_observe or from an ambiguous match, e.g. s1a2b:17. Replaces label and role.");
const locator = { label: label.optional(), role, element };
const schemas = {
  windows: z.strictObject({ host }),
  shot: z.strictObject({ host, window }),
  observe: z.strictObject({ ...base, filter: z.string().optional(), role, max: z.int().min(1).max(5000).optional() }),
  click: z.strictObject({ ...base, ...locator, x: pixel, y: pixel, foreground: z.boolean().optional() })
    .refine(a => (a.x === undefined) === (a.y === undefined) && (a.label !== undefined || a.role === undefined)
      && [a.label, a.element, a.x].filter(v => v !== undefined).length === 1, "Pass one of: label (with an optional role), element, or x and y together."),
  set: z.strictObject({ ...base, ...locator, value: z.string() })
    .refine(a => (a.label === undefined) !== (a.element === undefined), "Pass one of: label (with an optional role) or element."),
  type: z.strictObject({ ...base, ...locator, text: z.string().min(1) }),
  key: z.strictObject({ ...base, keys: z.array(z.string().min(1)).min(1).max(8) }),
  scroll: z.strictObject({ ...base, ...locator, direction: z.enum(["up", "down", "left", "right"]), amount: z.int().min(1).max(50).optional() }),
  wait: z.strictObject({ ...base, text: label, gone: z.boolean().optional(), timeoutMs: z.int().min(1).max(10000).optional() }),
  batch: z.strictObject({ ...base, steps: z.array(z.record(z.string(), z.unknown())).min(1).max(100) }),
};
type Tool = keyof typeof schemas;
type Request = { [K in Tool]: { verb: K } & z.infer<typeof schemas[K]> }[Tool];
/** The window an image shows and its size or frame then: what makes a pixel in that image mean one place. */
type Shot = { key: string } & ({ frame: CuWinFrame | undefined } | {
  size: { width: number; height: number; pid: number }; composite: boolean;
});
type Outcome = { text: string; failed: boolean; image?: Uint8Array; shot?: Shot };
/** Images sent back, by host and window ID: full pixel size, and the size after shrinking. */
type Shown = Shot & { full: { width: number; height: number }; sent: { width: number; height: number } };
type Shots = Map<string, Shown>;
const descriptions: Record<Tool, string> = {
  windows: "List desktop windows and IDs. No image. Use a specific window ID for subsequent calls.",
  shot: "Capture just this window as an inline image, without reading its control tree.",
  observe: "Read this window's controls and see its screenshot. Optional filter, role and node limit.",
  click: "Activate a control by label or element token, or click pixel x,y of the last image of this window ID. Winhand may use the real mouse for a pixel click in the front window. Set foreground to raise it first.",
  set: "Set the value of a named control.",
  type: "Type text into the focused control or a named control. Winhand can insert into native edits and fill empty fields in the background. Other fields need the window in front.",
  key: "Press one key or a chord together, e.g. [\"ctrl\",\"a\"].",
  scroll: "Scroll a named control or the center of the window by wheel steps.",
  wait: "Wait for text to appear or disappear (Cua: control label). Timeout is in milliseconds.",
  batch: "Run ordered steps in this window and capture once at the end. Winhand: up to 64 native steps, e.g. [{\"step\":\"focus_window\"},{\"step\":\"act\",\"kind\":{\"action\":\"type_text\",\"text\":\"hi\"}}]. Cua: [{\"tool\":\"type_text\",\"args\":{\"text\":\"hi\"}}].",
};

function winOutcome(r: CuWinReply, verb: string): Outcome {
  const lines = r.reply && formatCuWinReply(r.reply, verb);
  const text = lines ? [...lines.out, ...lines.err].join("\n") : "";
  // On an error reply the client's stderr only repeats the error.
  const stderr = r.reply?.error ? "" : r.result.stderr.trim();
  return { text: [text, stderr].filter(Boolean).join("\n") || "No reply from winhand", failed: cuWinFailed(r) };
}

// Keep Cua's `w` prefix. A bare number can select a PID there, and `w123` is a title on winhand.
const shotKey = (h: string, id: string) => `${h}:${id}`;

/** A pixel of the image the caller saw, as a pixel of the full-size capture. */
function imagePoint(shots: Shots, h: string, window: string, x: number, y: number) {
  const seen = shots.get(shotKey(h, window));
  if (!seen) throw new Error("No image of that window ID to read x,y from. Call cu_shot, then click with the ID it returns.");
  const { full, sent } = seen;
  if (x >= sent.width || y >= sent.height) throw new Error(`x,y is outside the last image (${sent.width}x${sent.height}).`);
  return { x: Math.floor((x + 0.5) * full.width / sent.width), y: Math.floor((y + 0.5) * full.height / sent.height), seen };
}

async function winhand(cfg: FleetConfig, h: string, req: Request, shot: boolean, shots: Shots): Promise<Outcome> {
  if (req.verb === "windows") return winOutcome(await cuWinCall(cfg, h, cuWinOp("windows", undefined)), "windows");
  let win = cuWinTarget(req.window);
  if (req.verb === "click" && req.x !== undefined && !("hwnd" in win))
    throw new Error("Use the numeric hwnd from cu_shot for a pixel click.");
  // Actions don't return an hwnd. Pin before input: typing may change a title or open a second window.
  if (shot && !("hwnd" in win) && req.verb !== "shot" && req.verb !== "observe") {
    win = { hwnd: (await resolveWinWindow(cfg, h, win)).hwnd };
  }
  const { label, role, element } = "element" in req || "label" in req ? req : {};
  const locator = label !== undefined || role !== undefined || element !== undefined ? cuWinElementTarget({ label, role, element }) : undefined;
  const act = (kind: object, foreground_fallback?: boolean) => cuWinOp("act", win, { target: locator, kind, foreground_fallback });
  let op: string | undefined;
  let deadlineMs = 10000;
  switch (req.verb) {
    case "shot": break;
    case "observe": op = cuWinOp("observe", win, { filter: req.filter, role: req.role, max_nodes: req.max }); break;
    case "click": {
      if (req.x === undefined || req.y === undefined) { op = act({ action: "invoke" }, req.foreground); break; }
      const { x, y, seen } = imagePoint(shots, h, req.window, req.x, req.y);
      // Winhand presses the control at the point where it is; only a spot without one gets the real mouse.
      if (!("frame" in seen) || !seen.frame) throw new Error("The image has no window frame. Take a new cu_shot.");
      const press = { target: { by: "point", x, y, expect_frame: seen.frame }, kind: { action: "invoke" }, foreground_fallback: true };
      op = req.foreground ? cuWinOp("batch", win, { steps: [{ step: "focus_window" }, { step: "act", ...press }] }) : cuWinOp("act", win, press);
      break;
    }
    case "set": op = act({ action: "set_value", value: req.value }); break;
    case "type": {
      const kind = { action: "type_text", text: req.text };
      op = act(kind, locator ? true : undefined);
      break;
    }
    case "key": op = act({ action: "hotkey", keys: req.keys }); break;
    case "scroll": op = await cuWinScrollOp(cfg, h, win, req.direction, req.amount ?? 3, locator); break;
    case "wait":
      deadlineMs = (req.timeoutMs ?? 5000) + 5000;
      op = cuWinOp("wait_change", win, { condition: { kind: req.gone ? "text_gone" : "text_present", text: req.text }, timeout_ms: req.timeoutMs });
      break;
    case "batch":
      if (req.steps.some(s => "window" in s || "hwnd" in s || s.step === "launch"))
        throw new Error("cu_batch targets one window. Use fleet cu batch for multi-window or launch steps.");
      op = cuWinBatchOp(JSON.stringify(req.steps), win);
      deadlineMs = 60000;
      break;
  }
  let outcome: Outcome | undefined;
  if (op) {
    const r = await cuWinCall(cfg, h, op, { deadlineMs });
    outcome = winOutcome(r, req.verb);
    // No such window: the capture could only repeat the same error.
    if (!shot || (outcome.failed && req.verb === "observe")) return outcome;
    if (r.reply?.result?.hwnd != null) win = { hwnd: numText(r.reply.result.hwnd) };
  }
  try {
    const capture = await cuWinCall(cfg, h, cuWinOp("capture", win, { format: "jpeg" }), { wantBody: true, deadlineMs: 15000 });
    if (cuWinFailed(capture)) throw new Error(winOutcome(capture, "capture").text);
    const result = capture.reply?.result;
    if (result?.kind !== "capture" || result.hwnd == null || !capture.body || ("hwnd" in win && numText(result.hwnd) !== win.hwnd))
      throw new Error("No image for the requested window");
    const frame = cuWinCaptureFrame(result);
    return { text: [outcome?.text, `hwnd ${numText(result.hwnd)}`].filter(Boolean).join("\n"), failed: outcome?.failed ?? false, image: capture.body,
      shot: { key: shotKey(h, numText(result.hwnd)), frame } };
  } catch (error) {
    return { text: [outcome?.text, `Screenshot failed: ${message(error)}`].filter(Boolean).join("\n"), failed: true };
  }
}

const cuaShot = (h: string, w: CuWindowInfo, composite = false): Shot => ({
  key: shotKey(h, `w${w.window_id}`), size: { width: w.width, height: w.height, pid: w.pid }, composite,
});

async function cua(cfg: FleetConfig, h: string, req: Request, shots: Shots, path?: string): Promise<Outcome> {
  if (req.verb === "windows") {
    const s = await cuSnapshot(cfg, h);
    const rows = s.windows.map(w => `w${w.window_id} ${w.app_name ?? w.pid} ${w.title}`);
    return { text: s.result.ok ? rows.join("\n") || "No windows" : s.result.stderr, failed: !s.result.ok };
  }
  let query = req.window;
  let outcome: Outcome | undefined;
  if (req.verb === "observe" || req.verb === "wait") {
    if (req.verb === "observe") {
      const r = await cuElements(cfg, h, query, { filter: req.filter, maxElements: req.max });
      query = `w${r.target.window.window_id}`;
      const rows = r.elements.filter(e => !req.role || sameRole(e.role, req.role))
        .map(e => `${e.role} ${JSON.stringify(e.label)}${e.value ? ` = ${JSON.stringify(e.value)}` : ""}`);
      outcome = { text: r.result.ok ? rows.join("\n") || "No matching controls" : r.result.stderr, failed: !r.result.ok };
    } else {
      const r = await cuVerify(cfg, h, query, [{ element: { selector: { label_contains: req.text }, exists: !req.gone } }], { timeoutMs: req.timeoutMs ?? 5000 });
      query = `w${r.target.window.window_id}`;
      outcome = { text: r.result.stderr || r.status, failed: !r.result.ok || r.status !== "satisfied" };
    }
    if (!path) return outcome;
  } else if (req.verb !== "shot") {
    if ("element" in req && req.element) throw new Error("Element tokens work on winhand hosts. Pass a label, or x and y.");
    const element = "label" in req && (req.label || req.role) ? { label: req.label, role: req.role } : undefined;
    const act = (tool: string, args: Record<string, unknown>) => cuAct(cfg, h, query, tool, args, { element, imageOut: path });
    const r = await (() => {
      switch (req.verb) {
        case "click": {
          const mode = req.foreground ? { delivery_mode: "foreground" } : {};
          if (req.x === undefined || req.y === undefined) return act("click", mode);
          const { x, y, seen } = imagePoint(shots, h, req.window, req.x, req.y);
          if (!("size" in seen) || seen.composite) throw new Error("This image includes another window. Use cu_shot on the popup's ID.");
          return cuAct(cfg, h, query, "click", { ...mode, x, y }, { imageOut: path, expectSize: { ...seen.size, capture: seen.full } });
        }
        case "type": return act("type_text", { text: req.text });
        case "set": return act("set_value", { value: req.value });
        case "key": return req.keys.length === 1 ? act("press_key", { key: req.keys[0] }) : act("hotkey", { keys: req.keys });
        case "scroll": return act("scroll", { direction: req.direction, amount: req.amount ?? 3, by: "line" });
        case "batch": return cuBatch(cfg, h, query, req.steps as CuBatchAction[], { imageOut: path });
      }
    })();
    const text = ["actions" in r ? r.result.stdout : req.verb, r.effect, r.reason, r.result.stderr].filter(Boolean).join("\n");
    outcome = { text, failed: !r.result.ok };
    if (!path) return outcome;
    if (r.localImage) return { ...outcome, image: await Bun.file(r.localImage).bytes(), shot: cuaShot(h, r.target.window) };
    query = `w${r.target.window.window_id}`;
  }
  try {
    const r = await cuShotWindow(cfg, h, query, path!);
    if (!r.result.ok || !r.localImage) throw new Error(r.result.stderr || "No window image");
    return { text: [outcome?.text, `w${r.window.window_id}`, r.warning].filter(Boolean).join("\n"), failed: outcome?.failed ?? false,
      image: await Bun.file(r.localImage).bytes(), shot: cuaShot(h, r.target.window, r.composited.length > 0) };
  } catch (error) {
    return { text: [outcome?.text, `Screenshot failed: ${message(error)}`].filter(Boolean).join("\n"), failed: true };
  }
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const text = (text: string) => ({ type: "text" as const, text });

async function run(cfg: FleetConfig, req: Request, shots: Shots, hosts: Host[]) {
  const h = req.host;
  assertFeature(hosts, "cu", cfg);
  const shot = req.verb !== "windows" && (!("screenshot" in req) || req.screenshot !== false);
  if (shot) assertFeature(hosts, "shot", cfg);
  if (hosts[0]!.cuBackend === "winhand") return winhand(cfg, h, req, shot, shots);
  if (!shot) return cua(cfg, h, req, shots);
  const dir = await mkdtemp(join(tmpdir(), "fleet-cu-"));
  try { return await cua(cfg, h, req, shots, join(dir, "window.png")); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

export function buildCuServer(cfg: FleetConfig) {
  const server = new McpServer({ name: "fleet-cu", version: "1.0.0" });
  // Even observations can install or start Winhand. Don't expose them under the read-only switch.
  if (process.env.FLEET_MCP_READONLY === "1") return server;
  const computer = computerService(async () => cfg);
  server.registerTool("computer", { description: COMPUTER_DESCRIPTION, inputSchema: computerSchema }, async (args) => {
    const { text: said, failed, jpeg } = await computer(args);
    const image = jpeg ? [{ type: "image" as const, mimeType: "image/jpeg", data: Buffer.from(jpeg).toString("base64") }] : [];
    return { content: [text(said), ...image], isError: failed };
  });
  const shots: Shots = new Map();
  // Cua keeps the capture scale per process. Don't interleave a pixel action with another
  // capture or input on the same host, including via a route alias.
  const active = new Map<string, number>();
  for (const verb of Object.keys(schemas) as Tool[]) {
    server.registerTool(`cu_${verb}`, { description: descriptions[verb], inputSchema: schemas[verb] }, async (args: z.infer<typeof schemas[Tool]>) => {
      let outcome: Outcome | undefined;
      let claimed: string | undefined;
      try {
        const hosts = resolveHosts(cfg, await routeSelector(cfg, args.host));
        if (hosts.length !== 1 || hosts[0]!.android) throw new Error("Select one desktop host");
        const host = hosts[0]!.name;
        if (verb !== "windows") {
          const pending = active.get(host) ?? 0;
          const pixelClick = verb === "click" && "x" in args && args.x !== undefined;
          if (pending < 0 || (pixelClick && pending > 0)) throw new Error("Another desktop call overlaps this pixel click. No input sent.");
          active.set(host, pixelClick ? -1 : pending + 1);
          claimed = host;
        }
        outcome = await run(cfg, { ...args, host, verb } as Request, shots, hosts);
        const { image, failed, shot } = outcome;
        if (!image) return { content: [text(outcome.text)], isError: failed };
        const jpeg = await new Bun.Image(image).resize(1280, 1280, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).bytes();
        if (shot) {
          const [full, sent] = await Promise.all([new Bun.Image(image).metadata(), new Bun.Image(jpeg).metadata()]);
          shots.delete(shot.key);
          if (shots.size >= 200) shots.delete(shots.keys().next().value!);
          shots.set(shot.key, { ...shot, full: { width: full.width, height: full.height }, sent: { width: sent.width, height: sent.height } });
        }
        const data = Buffer.from(jpeg).toString("base64");
        return { content: [text(outcome.text), { type: "image" as const, mimeType: "image/jpeg", data }], isError: failed };
      } catch (error) {
        return { content: [text([outcome?.text, message(error)].filter(Boolean).join("\n"))], isError: true };
      } finally {
        if (claimed !== undefined) {
          const pending = active.get(claimed)!;
          if (pending > 1) active.set(claimed, pending - 1);
          else active.delete(claimed);
        }
      }
    });
  }
  return server;
}

export function serveCu(cfg: FleetConfig) {
  serveStdio(() => buildCuServer(cfg));
}
