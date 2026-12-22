// One tool for an agent to use app windows: it names an app, sends every step it already knows,
// and gets back what changed. Controls keep their number for as long as they exist, so a later
// call can still say `on: 12`. The tool drives a hand daemon (machand on a Mac, winhand on
// Windows); both speak the same protocol.

import { z } from "zod";

/** Sends one daemon request and returns its reply. */
export type HandCall = (op: Record<string, unknown>, opts?: { deadlineMs?: number; wantBody?: boolean }) => Promise<HandReply>;
export interface HandReply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code?: string; message?: string; hint?: string; retryable?: boolean };
  body?: Uint8Array;
}
export interface Hand { os: "mac" | "windows"; call: HandCall }

export const ACTIONS = ["click", "double_click", "right_click", "type", "set", "key", "menu", "scroll", "wait", "open", "window"] as const;
export const actionSchema = z.strictObject({
  do: z.enum(ACTIONS),
  on: z.union([z.int().min(0), z.string().min(1), z.tuple([z.int().min(0), z.int().min(0)])]).optional()
    .describe("The control: its number from the view, its exact name, or [x,y] in the last picture."),
  text: z.string().optional().describe("What to type or set, the key combo, menu path, text to wait for, app to open, or window command."),
  enter: z.boolean().optional().describe("type/set: press Return afterwards."),
  gone: z.boolean().optional().describe("wait: until the text is gone."),
  seconds: z.number().min(0.1).max(60).optional().describe("wait: how long at most (default 10)."),
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  amount: z.int().min(1).max(50).optional().describe("scroll: lines (default 5)."),
});
export type Action = z.infer<typeof actionSchema>;

export const computerSchema = z.strictObject({
  host: z.string().trim().min(1).optional().describe("Which machine. Leave out for the machine this runs on."),
  app: z.union([z.int().min(1), z.string().trim().min(1)]).optional()
    .describe("App name, window title, or window number. Leave out to list what is open, or when the first action is open."),
  actions: z.array(actionSchema).max(30).optional().describe("Steps to do in order. Stops at the first one that fails."),
  find: z.string().min(1).optional().describe("Show only the controls that contain this text."),
  picture: z.boolean().optional().describe("Also return a picture of the window."),
});
export type ComputerRequest = Omit<z.infer<typeof computerSchema>, "host">;

export const COMPUTER_DESCRIPTION = `Use app windows on a Mac or Windows PC in the background. The person keeps their own front app and mouse.

1. {} lists open apps. {"app":"Notes"} shows that window as numbered controls. {"app":"Notes","find":"Save"} shows less.
2. Send every step you already know in one call, then read what changed. No separate look is needed after acting:
   {"app":"Notes","actions":[{"do":"menu","text":"File > New Note"},{"do":"type","text":"Groceries"},{"do":"key","text":"cmd+b"}]}
3. A control keeps its number while it exists. You can also use its exact name: {"do":"click","on":"Save"}.

Actions: click, double_click, right_click (on) · type (text, on?, enter?) adds text · set (on, text) replaces a field, picks a list option, moves a slider, or turns a checkbox on/off · key (text "cmd+s") · menu (text "File > Export…", Mac) · scroll (direction, amount?, on?) · wait (text, gone?, seconds?; or seconds alone) · open (text: app, file or URL) · window (text: focus, minimize, maximize, restore, close).

Prefer menu, key and set over clicking through menus. Use picture:true for canvases, games and layout questions; then click with "on":[x,y] in that picture.
"done" means the step was sent. Check the changes shown. If a step failed or its outcome is unknown, look before you repeat it.
Use "window" focus only when a background step is refused, because it interrupts the person. Do not press system permission or password prompts unless the person asked for that.`;

/** One line of a view: a control, its number and how it reads. */
interface Line { id: number; token: string; depth: number; text: string; key: string; name: string }
interface View { at: number; hwnd: string; pid: number; title: string; app: string; lines: Line[]; truncated: boolean }
interface Win { hwnd: string; app: string; title: string; front: boolean; pid: number; width: number; height: number }
interface Picture { frame: Record<string, number>; width: number; height: number }
export interface ComputerResult { text: string; failed: boolean; image?: Uint8Array; picture?: { hwnd: string; frame: Record<string, number> } }

const LINE = /^( *)(?:· *)?\[(s[0-9a-f]+:\d+)\] (\S+)(?: ("(?:[^"\\]|\\.)*"))?(.*)$/;
const UNREADABLE = "\nCould not read it: ";
/** What a view may hold before it is cut. */
const MAX_LINES = 220;
/** Parts of a window that no step is ever about. */
const NOISE = new Set(["RulerMarker", "Ruler", "Splitter"]);
/** How long an app's name keeps meaning the window it meant last. */
const STAY_MS = 10 * 60_000;
/** Invisible marks around names, and the wide kinds of space. */
const clean = (s: string) => s.replace(/\\u\{(?:200[ef]|202[a-e]|206[6-9])\}/g, "").replace(/\\u\{(?:a0|202f)\}/g, " ");
const str = (v: unknown) => (typeof v === "string" ? v : "");
const quote = (s: string) => JSON.stringify(s);

interface AnnotatedNode { token: string; node: { runtime_id?: number[]; automation_id?: string } }

/** A daemon listing as numbered lines. `numbers` keeps each control's number between listings. */
export function parseView(compact: string, numbers: Map<string, number>, next: () => number,
  nodes: AnnotatedNode[] = []): Line[] {
  const identities = new Map(nodes.map(({ token, node }) => [token, node.runtime_id?.join(",") || node.automation_id || ""]));
  const path: string[] = [];
  const seen = new Map<string, number>();
  const lines: Line[] = [];
  for (const raw of compact.split("\n")) {
    const m = LINE.exec(clean(raw));
    if (!m || NOISE.has(m[3]!)) continue;
    const [, indent, token, role, name = "", rest = ""] = m;
    const depth = indent!.length / 2;
    path.length = depth;
    path[depth] = JSON.stringify([role, name, identities.get(token!)]);
    const key = path.join("/");
    seen.set(key, (seen.get(key) ?? 0) + 1);
    lines.push({ id: 0, token: token!, depth, text: `${role}${name && ` ${name}`}${rest.replace(/ \[[a-z_,]+\]$/, "")}`, key, name });
  }
  // A repeated path has no trustworthy order. Never transfer its numbers to another listing.
  for (const key of numbers.keys()) if (seen.get(key) !== 1) numbers.delete(key);
  for (const line of lines) {
    line.id = numbers.get(line.key) ?? next();
    if (seen.get(line.key) === 1) numbers.set(line.key, line.id);
  }
  return lines;
}

const print = (l: Line, mark = "") => `${mark}${"  ".repeat(l.depth)}${l.id} ${l.text}`;

/** What an agent has to read to know the window now. */
export function describeChanges(before: Line[], after: Line[]): string {
  const old = new Map(before.map((l) => [l.id, l]));
  const kept = new Set(after.map((l) => l.id));
  const out: string[] = [];
  for (const l of after) {
    const was = old.get(l.id);
    if (!was) out.push(print(l, "+ "));
    else if (was.text !== l.text) out.push(print(l, "~ "));
  }
  const gone = before.filter((l) => !kept.has(l.id));
  if (!out.length && !gone.length) return "No visible change.";
  if (out.length > Math.max(40, after.length / 2)) return "";
  if (gone.length) {
    const names = gone.slice(0, 6).map((l) => `${l.id} ${l.text}`).join(", ");
    out.push(`- gone: ${names}${gone.length > 6 ? ` and ${gone.length - 6} more` : ""}`);
  }
  return out.join("\n");
}

function found(lines: Line[], find: string): Line[] {
  const want = find.toLowerCase();
  const keep = new Set<Line>();
  const parents: Line[] = [];
  let inside = -1;
  for (const l of lines) {
    parents.length = Math.min(parents.length, l.depth);
    if (inside >= 0 && l.depth <= inside) inside = -1;
    if (l.text.toLowerCase().includes(want)) {
      for (const p of parents) if (p) keep.add(p);
      keep.add(l);
      if (inside < 0) inside = l.depth;
    } else if (inside >= 0) keep.add(l);
    parents[l.depth] = l;
  }
  return lines.filter((l) => keep.has(l));
}

const problem = (r: HandReply) => {
  const e = r.error;
  return [e?.message || e?.code || "no reply from the daemon", e?.hint].filter(Boolean).join(". ");
};

class StepError extends Error {
  /** `gone`: the step's window had closed, so nothing was sent. */
  constructor(message: string, readonly gone = false) { super(message); }
}
/** The title machand gives the stand-in for an app that has no window. */
const NO_WINDOW = /\(no window\)$/;
const windowGone = (r: HandReply) => r.error?.code === "not_found" && /this window|no window has/.test(r.error.message ?? "");

/** Everything the tool remembers about one machine. */
export class Computer {
  private readonly views = new Map<string, View>();
  private readonly numbers = new Map<string, Map<string, number>>();
  private readonly pictures = new Map<string, Picture>();
  private count = 0;

  constructor(private readonly hand: Hand) {}

  /** The caller shrank the picture it passed on; clicks come back in its pixels. */
  shown(hwnd: string, frame: Record<string, number>, width: number, height: number): void {
    this.pictures.set(hwnd, { frame, width, height });
  }

  async run(req: ComputerRequest, autoPicture = true): Promise<ComputerResult> {
    const actions = req.actions ?? [];
    let windows = await this.windows();
    // An open action finds its own window, whatever `app` says.
    if (actions[0]?.do === "open") req = { ...req, app: undefined };
    else if (req.app === undefined) {
      if (actions.length) return { text: "Name the app these actions are for, or start with an open action.", failed: true };
      return { text: list(windows), failed: false };
    }
    const receipts: string[] = [];
    let failed = false;
    let win = req.app === undefined ? undefined : this.sameAsLast(windows, req.app) ?? pick(windows, req.app);
    if (req.app !== undefined && !win) {
      return { text: `No open window matches ${quote(String(req.app))}. To start an app: {"do":"open","text":"Name"}.\n${list(windows)}`, failed: true };
    }
    let before = win && actions.length ? (this.views.get(win.hwnd) ?? (await this.look(win))) : undefined;
    for (const [i, action] of actions.entries()) {
      try {
        if (action.do === "open") {
          const opened = await this.open(action);
          windows = await this.windows();
          win = windows.find((w) => w.hwnd === opened);
          if (!win) throw new StepError(`${action.text} opened no window`);
          receipts.push(`${i + 1}. done: opened ${action.text}`);
          before = undefined;
        } else {
          let done: string;
          try {
            done = await this.act(win!, action);
          } catch (e) {
            // An Open panel that gives way to a new document takes a moment to do so.
            if (!(e instanceof StepError && e.gone && i > 0)) throw e;
            await Bun.sleep(400);
            const now = await this.windows();
            const next = await this.opened(windows, now.filter((w) => w.hwnd !== win!.hwnd), win!);
            if (!next) throw e;
            windows = now;
            win = next;
            before = undefined;
            done = `${await this.act(win, action)} in the new window ${next.hwnd} ${quote(next.title)}`;
          }
          // A command that opened a window, such as File > New, means the next steps for it.
          const following = actions[i + 1];
          if (following && following.do !== "open" && (action.enter || ["menu", "key", "click", "double_click", "right_click"].includes(action.do))) {
            const bare = this.hand.os === "mac" && !win!.width && !win!.height && NO_WINDOW.test(win!.title);
            const until = bare ? performance.now() + 2_000 : 0;
            let now = await this.windows();
            let next = await this.opened(windows, now, win!);
            // Count remote calls as well as sleeps against the wait for the app's first window.
            while (!next && bare && performance.now() + 200 <= until) {
              await Bun.sleep(200);
              if (performance.now() >= until) break;
              now = await this.windows();
              next = await this.opened(windows, now, win!);
            }
            windows = now;
            if (next) {
              done += `; next steps go to the new window ${next.hwnd} ${quote(next.title)}`;
              win = next;
              before = undefined;
            }
          }
          receipts.push(`${i + 1}. done: ${done}`);
        }
      } catch (e) {
        if (!(e instanceof Error)) throw e;
        const left = actions.length - i - 1;
        receipts.push(`${i + 1}. FAILED ${action.do}: ${e.message}${left ? `\n   ${left} later step${left > 1 ? "s" : ""} not done.` : ""}`);
        failed = true;
        break;
      }
    }
    if (!win) return { text: receipts.join("\n"), failed };

    if (actions.length) await this.settle(win);
    const now = actions.length ? await this.windows() : windows;
    const known = new Set([...windows.map((w) => w.hwnd), win.hwnd]);
    const fresh = now.filter((w) => !known.has(w.hwnd) && w.pid === win!.pid);
    const parts = receipts.length ? [receipts.join("\n")] : [];
    if (!now.some((w) => w.hwnd === win!.hwnd && w.pid === win!.pid)) {
      this.forget(win.hwnd);
      parts.push(`Window ${win.hwnd} closed.`);
      win = fresh.shift() ?? now.find((w) => w.pid === win!.pid);
      if (!win) return { text: parts.join("\n\n"), failed };
      before = this.views.get(win.hwnd);
    }
    win = now.find((w) => w.hwnd === win!.hwnd) ?? win;
    const said = await this.report(win, req.find, before?.lines);
    parts.push(said);
    if (said.includes(UNREADABLE)) failed = true;
    // A dialog or a second window is usually what the next step is about. A sheet is already
    // listed inside its window.
    const had = new Set(before?.lines.map((l) => l.id));
    const sheets = (this.views.get(win.hwnd)?.lines ?? []).filter((l) => l.text.startsWith("Window ") && l.depth > 0 && !had.has(l.id));
    const separate = fresh.filter((w) => !sheets.some((l) => l.name.toLowerCase() === quote(w.title).toLowerCase()));
    for (const w of separate.slice(0, 2)) parts.push(`New window:\n${await this.report(w, undefined, undefined)}`);
    const bare = autoPicture && !actions.length && !req.find && (this.views.get(win.hwnd)?.lines.length ?? 0) < 6;
    const shot = req.picture || bare ? await this.capture(win) : undefined;
    if (shot && "error" in shot) return { text: [...parts, `No picture: ${shot.error}`].join("\n\n"), failed: failed || !!req.picture };
    return { text: parts.join("\n\n"), failed, ...shot };
  }

  /** An app's name goes on meaning the window it meant a moment ago, not whichever came forward. */
  private sameAsLast(windows: Win[], app: string | number): Win | undefined {
    if (typeof app === "number" || /^\d+$/.test(app)) return undefined;
    const recent = [...this.views.values()].filter((v) => Date.now() - v.at < STAY_MS && v.app.toLowerCase() === String(app).toLowerCase());
    const last = recent.toSorted((a, b) => b.at - a.at).find((v) => windows.some((w) => w.hwnd === v.hwnd));
    return last && windows.find((w) => w.hwnd === last.hwnd);
  }

  /** The window of the same app that `win`'s last step opened, unless it is a sheet on `win`. */
  private async opened(before: Win[], now: Win[], win: Win): Promise<Win | undefined> {
    const known = new Set(before.map((w) => w.hwnd));
    const isNew = (w: Win) => w.pid === win.pid && !known.has(w.hwnd) && w.hwnd !== win.hwnd && w.width >= 80 && w.height >= 80;
    const [next, ...others] = now.filter((w) => isNew(w) && w.title);
    if (others.length) throw new StepError("the action was sent, but several windows opened; name the next window");
    if (!next) return undefined;
    const inside = now.some((w) => w.hwnd === win.hwnd && w.pid === win.pid) && (await this.look(win)).lines
      .some((l) => l.depth > 0 && l.text.startsWith("Window ") && l.name.toLowerCase() === quote(next.title).toLowerCase());
    return inside ? undefined : next;
  }

  private async windows(): Promise<Win[]> {
    const r = await this.hand.call({ method: "windows" });
    if (!r.ok) throw new Error(problem(r));
    const windows = ((r.result?.windows ?? []) as Record<string, unknown>[]).map((w) => {
      const rect = (w.rect ?? {}) as Record<string, number>;
      return { hwnd: String(w.hwnd), app: str(w.process_name).replace(/\.exe$/i, ""), title: str(w.title), front: !!w.is_foreground,
        pid: Number(w.pid), width: rect.width ?? 0, height: rect.height ?? 0 };
    });
    const owners = new Map(windows.map((w) => [w.hwnd, w.pid]));
    for (const view of this.views.values()) if (owners.get(view.hwnd) !== view.pid) this.forget(view.hwnd);
    return windows;
  }

  private async look(win: Win): Promise<View> {
    const r = await this.hand.call({ method: "observe", hwnd: Number(win.hwnd) }, { deadlineMs: 15_000 });
    if (!r.ok) throw new Error(problem(r));
    let numbers = this.numbers.get(win.hwnd);
    if (!numbers) this.numbers.set(win.hwnd, (numbers = new Map()));
    const view: View = { at: Date.now(), hwnd: win.hwnd, pid: win.pid, app: win.app, title: str(r.result?.title) || win.title, truncated: !!r.result?.truncated,
      lines: parseView(str(r.result?.compact_text), numbers, () => ++this.count, r.result?.nodes as AnnotatedNode[] | undefined) };
    this.views.set(win.hwnd, view);
    return view;
  }

  private async report(win: Win, find: string | undefined, before: Line[] | undefined): Promise<string> {
    let view: View;
    try { view = await this.look(win); } catch (e) {
      this.forget(win.hwnd);
      await Bun.sleep(400);
      if (!(await this.windows()).some((w) => w.hwnd === win.hwnd)) { this.forget(win.hwnd); return `Window ${win.hwnd} closed.`; }
      return `${head(win)}${UNREADABLE}${e instanceof Error ? e.message : String(e)}`;
    }
    const changes = before && !find ? describeChanges(before, view.lines) : "";
    if (changes) return `${head({ ...win, title: view.title })}, changes:\n${changes}`;
    const lines = find ? found(view.lines, find) : view.lines;
    if (find && !lines.length) return `${head(win)}\nNothing here contains ${quote(find)}. The window has ${view.lines.length} controls.`;
    const cut = lines.length > MAX_LINES || view.truncated;
    return [head({ ...win, title: view.title }), ...lines.slice(0, MAX_LINES).map((l) => print(l)),
      ...(cut ? [`… more controls not shown (${lines.length} read). Use find.`] : [])].join("\n");
  }

  private forget(hwnd: string): void {
    for (const m of [this.views, this.numbers, this.pictures]) m.delete(hwnd);
  }

  private async settle(win: Win): Promise<void> {
    // Not every window can be watched; then the look that follows shows what there is.
    await this.hand.call({ method: "wait_change", hwnd: Number(win.hwnd), condition: { kind: "stable" }, timeout_ms: 1_200 }).catch(() => undefined);
  }

  private async capture(win: Win): Promise<{ image: Uint8Array; picture: { hwnd: string; frame: Record<string, number> } } | { error: string }> {
    const r = await this.hand.call({ method: "capture", hwnd: Number(win.hwnd), format: "jpeg" }, { wantBody: true, deadlineMs: 15_000 });
    const frame = r.result?.physical_rect as Record<string, number> | undefined;
    if (!r.ok || !r.body || !frame?.width) return { error: problem(r) };
    return { image: r.body, picture: { hwnd: win.hwnd, frame } };
  }

  private async open(action: Action): Promise<string | undefined> {
    if (!action.text) throw new StepError("open needs text: an app, a file or a URL");
    const r = await this.hand.call({ method: "batch", steps: [{ step: "launch", path: action.text }] }, { deadlineMs: 20_000 });
    const step = ((r.result?.steps ?? []) as { ok?: boolean; result?: Record<string, unknown>; error?: HandReply["error"] }[])[0];
    if (!r.ok || !step?.ok) throw new StepError(problem(r.ok ? { ok: false, error: step?.error } : r));
    return step.result?.hwnd == null ? undefined : String(step.result.hwnd);
  }

  /** The daemon's name for the control an action is on. */
  private target(win: Win, on: Action["on"]): Record<string, unknown> | undefined {
    if (on === undefined) return undefined;
    if (typeof on === "string") {
      const same = (this.views.get(win.hwnd)?.lines ?? []).filter((l) => l.name.toLowerCase() === quote(on).toLowerCase());
      // The daemon knows which of several, such as a row and its switch, a step is about.
      return same.length === 1 ? { by: "token", token: same[0]!.token } : { by: "locator", name: on };
    }
    if (typeof on === "number") {
      const line = this.views.get(win.hwnd)?.lines.find((l) => l.id === on);
      if (!line) throw new StepError(`no control ${on} in this window now; look at it again`);
      return { by: "token", token: line.token };
    }
    const picture = this.pictures.get(win.hwnd);
    if (!picture) throw new StepError("no picture of this window yet; ask for picture:true first");
    if (on[0] >= picture.width || on[1] >= picture.height) throw new StepError("that point is outside the picture");
    const x = Math.floor((on[0] + 0.5) * picture.frame.width! / picture.width);
    const y = Math.floor((on[1] + 0.5) * picture.frame.height! / picture.height);
    return { by: "point", x, y, expect_frame: picture.frame };
  }

  private async act(win: Win, a: Action): Promise<string> {
    const hwnd = Number(win.hwnd);
    const what = a.on === undefined ? "" : Array.isArray(a.on) ? ` at ${a.on.join(",")}` : ` ${typeof a.on === "number" ? this.label(win, a.on) : quote(a.on)}`;
    const needText = () => {
      if (a.text === undefined || (a.text === "" && a.do !== "set")) throw new StepError(`${a.do} needs text`);
      return a.text;
    };
    const send = async (kind: Record<string, unknown>, done: string) => {
      const request = (target: Record<string, unknown> | undefined) => ({ method: "act", hwnd, target, kind,
        ...(this.hand.os === "mac" && Array.isArray(a.on) && kind.action === "invoke" ? { foreground_fallback: true } : {}) });
      const target = this.target(win, a.on);
      let r = await this.hand.call(request(target));
      if (!r.ok && r.error?.code === "stale_token" && r.error.retryable === true && target?.by === "token") {
        const id = this.views.get(win.hwnd)?.lines.find((line) => line.token === target.token)?.id;
        await this.look(win);
        if (id !== undefined) r = await this.hand.call(request(this.target(win, id)));
      }
      if (!r.ok) throw new StepError(this.explain(win, a, r), windowGone(r));
      const opened = /; (opened .*|the app came .*)$/.exec(str(r.result?.detail))?.[1];
      return opened ? `${done} (${opened})` : done;
    };
    switch (a.do) {
      case "click":
      case "double_click":
      case "right_click": {
        if (a.on === undefined) throw new StepError(`${a.do} needs on`);
        const kind = a.do === "click" ? { action: "invoke" }
          : a.do === "double_click" ? { action: "click", button: "left", count: 2 } : { action: "click", button: "right", count: 1 };
        return send(kind, `${a.do}${what}`);
      }
      case "type":
      case "set": {
        const text = needText();
        if (a.do === "set" && a.on === undefined) throw new StepError("set needs on");
        const done = await send(a.do === "set" ? { action: "set_value", value: text } : { action: "type_text", text },
          a.do === "set" ? `set${what} to ${quote(text)}` : `typed ${text.length} characters${what && ` into${what}`}`);
        if (!a.enter) return done;
        try {
          await send({ action: "hotkey", keys: ["enter"] }, "");
        } catch (e) {
          throw new StepError(`${done}; Return failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        return `${done}, pressed Return`;
      }
      case "key": {
        const text = needText();
        // "cmd++" means Command and the plus key.
        const keys = text.length === 1 ? [text] : text.replace(/\+\+$/, "+plus").split("+").map((k) => k.trim()).filter(Boolean);
        return send({ action: "hotkey", keys }, `pressed ${text}`);
      }
      case "menu": {
        if (this.hand.os !== "mac") throw new StepError("menu works on a Mac only; click the menu, or use its shortcut");
        const path = needText().split(/\s*[>›]\s*/).filter(Boolean);
        const r = await this.hand.call({ method: "menu", hwnd, path });
        if (!r.ok) throw new StepError(this.explain(win, a, r), windowGone(r));
        return `chose ${path.join(" > ")}`;
      }
      case "scroll": {
        if (!a.direction) throw new StepError("scroll needs direction");
        const n = a.amount ?? 5;
        const delta = { up: [0, n], down: [0, -n], left: [-n, 0], right: [n, 0] }[a.direction];
        return send({ action: "scroll", delta_x: delta[0], delta_y: delta[1] }, `scrolled ${a.direction} ${n}`);
      }
      case "wait": {
        if (!a.text) {
          await Bun.sleep((a.seconds ?? 1) * 1000);
          return `waited ${a.seconds ?? 1} s`;
        }
        const { text } = a;
        const ms = Math.round((a.seconds ?? 10) * 1000);
        const r = await this.hand.call({ method: "wait_change", hwnd, condition: { kind: a.gone ? "text_gone" : "text_present", text }, timeout_ms: ms },
          { deadlineMs: ms + 5_000 });
        if (!r.ok) throw new StepError(problem(r));
        if (!r.result?.satisfied) throw new StepError(`${quote(text)} ${a.gone ? "is still there" : "did not appear"} after ${ms / 1000} s`);
        return `${quote(text)} ${a.gone ? "is gone" : "appeared"}`;
      }
      case "window": {
        const state = needText();
        if (!["focus", "minimize", "maximize", "restore", "close"].includes(state)) throw new StepError("text must be focus, minimize, maximize, restore or close");
        return send({ action: "window_state", state }, `window ${state}`);
      }
      case "open": throw new StepError("unreachable");
    }
  }

  private label(win: Win, id: number): string {
    const line = this.views.get(win.hwnd)?.lines.find((l) => l.id === id);
    return line ? `${id} ${line.text}` : String(id);
  }

  /** A failure in words, with the numbers of the controls the agent may have meant. */
  private explain(win: Win, a: Action, r: HandReply): string {
    const code = r.error?.code;
    if (typeof a.on !== "string" || (code !== "not_found" && code !== "ambiguous_target")) return problem(r);
    const want = a.on.toLowerCase();
    const near = (this.views.get(win.hwnd)?.lines ?? []).filter((l) => {
      const name = l.name.toLowerCase();
      return name.length > 2 && (name.includes(want) || want.includes(name.slice(1, -1)));
    });
    const seen = near.slice(0, 8).map((l) => `${l.id} ${l.text}`).join(", ");
    return code === "ambiguous_target" ? `several controls are named ${quote(a.on)}; use a number: ${seen}`
      : `no control is named ${quote(a.on)}${seen ? `; similar: ${seen}` : ""}`;
  }
}

const head = (w: Win) => `Window ${w.hwnd} · ${w.app} · ${quote(w.title)}`;

/** Open windows, one app per line, the front one first. */
export function list(windows: Win[]): string {
  const apps = new Map<string, Win[]>();
  for (const w of windows) (apps.get(w.app) ?? apps.set(w.app, []).get(w.app)!).push(w);
  const front = windows.find((w) => w.front)?.app;
  const rows = [...apps].toSorted(([a], [b]) => Number(b === front) - Number(a === front)).map(([app, all]) => {
    const some = all.slice(0, 5).map((w) => `${w.hwnd}${w.title ? ` ${quote(w.title.slice(0, 60))}` : ""}`);
    return `${app}${app === front ? " (in front)" : ""}: ${some.join(", ")}${all.length > 5 ? ` and ${all.length - 5} more` : ""}`;
  });
  return rows.join("\n") || "No open windows.";
}

/** The window a request means: its number, then an app name, then part of a title. */
export function pick(windows: Win[], app: string | number): Win | undefined {
  const want = String(app).toLowerCase();
  const plain = (s: string) => s.replace(/[\u200e\u200f]/g, "").toLowerCase();
  const byNumber = windows.find((w) => w.hwnd === want);
  if (byNumber) return byNumber;
  if (typeof app === "number" || /^\d+$/.test(want)) return undefined;
  // Tiny and untitled windows are helpers, not what someone means by an app's name.
  const usual = (w: Win) => (w.width >= 80 && w.height >= 80) || /\((menu bar|no window)\)$/.test(w.title);
  for (const test of [(w: Win) => plain(w.app) === want, (w: Win) => plain(w.title) === want,
    (w: Win) => plain(w.title).includes(want), (w: Win) => plain(w.app).includes(want)]) {
    const all = windows.filter(test);
    const best = all.find((w) => usual(w) && w.front) ?? all.find((w) => usual(w) && w.title) ?? all.find(usual) ?? all[0];
    if (best) return best;
  }
  return undefined;
}
