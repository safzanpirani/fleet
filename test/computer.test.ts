import { expect, test } from "bun:test";
import { Computer, describeChanges, parseView, pick, type HandReply } from "../src/computer.ts";
import { readReply } from "../src/machand.ts";

type Op = Record<string, any>;
const WINDOW = { hwnd: 7, process_name: "Notes", title: "Shopping", pid: 1, is_foreground: false, rect: { x: 10, y: 10, width: 800, height: 600 } };

/** A daemon whose window text and open windows a test can change while an action runs. */
function fake(first: string, onAct: (op: Op, state: { view: string; windows: Op[]; epoch: number }) => HandReply | void = () => {}) {
  const state = { view: first, windows: [WINDOW] as Op[], epoch: 0 };
  const listings: Op[][] = [];
  const sent: Op[] = [];
  const computer = new Computer({ os: "mac", call: async (op) => {
    sent.push(op);
    switch (op.method) {
      case "windows":
        state.windows = listings.shift() ?? state.windows;
        return { ok: true, result: { windows: state.windows } };
      case "observe": {
        const win = state.windows.find((w) => w.hwnd === op.hwnd)!;
        if (win.closing) return { ok: false, error: { code: "not_found", message: "gone" } };
        state.epoch++;
        const compact_text = (win.view ?? state.view).replace(/#(\d+)/g, `[s${state.epoch.toString(16)}:$1]`);
        return { ok: true, result: { title: win.title, compact_text } };
      }
      case "batch": return { ok: true, result: { steps: [{ ok: true, result: { hwnd: 7 } }] } };
      case "capture": return { ok: true, body: new Uint8Array([1]), result: { physical_rect: WINDOW.rect } };
      case "act": case "menu": return onAct(op, state) ?? { ok: true, result: { detail: "" } };
      default: return { ok: true, result: { satisfied: true } };
    }
  } });
  return { state, listings, computer, sent, acts: () => sent.filter((o) => o.method === "act") };
}

const VIEW = `#0 Window "Shopping"\n  #1 Button "Save" [invoke]\n  #2 CheckBox "Done" (off) [toggle]\n  #3 Edit "Title" = "Milk" [set_value]\n  #4 Button "Close" [invoke]`;

test("a control keeps its number when others appear before it, and only changes are shown", async () => {
  const f = fake(VIEW, (_, s) => {
    s.view = `#0 Window "Shopping"\n  #1 Text "Saved"\n  #2 Button "Save" [invoke]\n  #3 CheckBox "Done" (on) [toggle]\n  #4 Edit "Title" = "Milk" [set_value]\n  #5 Button "Close" [invoke]`;
  });
  const first = await f.computer.run({ app: "notes" });
  expect(first.text).toContain(`2 Button "Save"\n`);
  const acted = await f.computer.run({ app: "Notes", actions: [{ do: "click", on: 2 }] });
  expect(acted.failed).toBe(false);
  expect(acted.text).toContain(`+   6 Text "Saved"`);
  expect(acted.text).toContain(`~   3 CheckBox "Done" (on)`);
  expect(acted.text).not.toContain("Milk");
  await f.computer.run({ app: "Notes", actions: [{ do: "click", on: 2 }] });
  // The old number now names the control's place in the new listing.
  expect(f.acts().map((a) => a.target.token)).toEqual(["s1:1", "s2:2"]);
});

test("an open action needs no app, and one that names it does no harm", async () => {
  const f = fake(VIEW);
  for (const app of [undefined, "TextEdit"]) {
    const r = await f.computer.run({ app, actions: [{ do: "open", text: "TextEdit" }] });
    expect(r.text).toContain("1. done: opened TextEdit");
    expect(f.sent.some((o) => o.method === "batch")).toBe(true);
    f.sent.length = 0;
  }
});

test("steps stop at the first failure, and the reply says what was not done", async () => {
  const f = fake(VIEW, (op) => op.target?.name === "Sav" ? { ok: false, error: { code: "not_found", message: "no" } } : undefined);
  const r = await f.computer.run({ app: "Notes", actions: [{ do: "set", on: "Title", text: "Eggs", enter: true }, { do: "click", on: "Sav" }, { do: "click", on: "Close" }] });
  expect(r.failed).toBe(true);
  expect(r.text).toContain(`1. done: set "Title" to "Eggs", pressed Return`);
  expect(r.text).toContain(`2. FAILED click: no control is named "Sav"; similar: 2 Button "Save"`);
  expect(r.text).toContain("1 later step not done");
  expect(f.acts().map((a) => a.kind.action)).toEqual(["set_value", "hotkey", "invoke"]);
});

test("a control that moved to a newer listing is found again once", async () => {
  let tries = 0;
  const f = fake(VIEW, () => ++tries === 1 ? { ok: false, error: { code: "stale_token", message: "old", retryable: true } } : undefined);
  await f.computer.run({ app: "Notes" });
  const r = await f.computer.run({ app: "Notes", actions: [{ do: "click", on: 5 }] });
  expect(r.failed).toBe(false);
  expect(f.acts().map((a) => a.target.token)).toEqual(["s1:4", "s2:4"]);
});

test("a stale token cannot jump to a surviving duplicate or retry an uncertain action", async () => {
  for (const retryable of [true, false]) {
    const f = fake(retryable ? `${VIEW}\n  #5 Button "Save" [invoke]` : VIEW, (_, s) => {
      s.view = VIEW;
      return { ok: false, error: { code: "stale_token", retryable } };
    });
    await f.computer.run({ app: 7 });
    const r = await f.computer.run({ app: 7, actions: [{ do: "click", on: 2 }] });
    expect(r.failed).toBe(true);
    expect(f.acts()).toHaveLength(1);
  }
});

test("duplicate controls track runtime identity across reordering", () => {
  let n = 0;
  const numbers = new Map<string, number>();
  const read = (order: number[]) => parseView(`[s1:0] Button "Delete"\n[s1:1] Button "Delete"`, numbers, () => ++n,
    order.map((id, i) => ({ token: `s1:${i}`, node: { runtime_id: [id] } }))).map((l) => l.id);
  expect(read([41, 42])).toEqual([1, 2]);
  expect(read([42, 41])).toEqual([2, 1]);
});

test("a sparse window does not trigger an automatic picture when disabled", async () => {
  const f = fake(VIEW);
  const result = await f.computer.run({ app: 7 }, false);
  expect(result.text).toContain("Shopping");
  expect(f.sent.some((op) => op.method === "capture")).toBe(false);
});

test("a stopped daemon is not reported as a missing installation", () => {
  const error = "machand: the daemon is not running (daemon.sock: No such file or directory); nothing was sent";
  expect(readReply("", error).error?.message).toBe(error);
});

test("a dialog the step opened is shown, and a window it closed is reported", async () => {
  const dialog = { ...WINDOW, hwnd: 8, title: "Delete note?", view: `#0 Window "Delete note?"\n  #1 Button "Delete" [invoke]` };
  const f = fake(VIEW, (op, s) => { s.windows = op.hwnd === 7 ? [dialog, WINDOW] : []; });
  const opened = await f.computer.run({ app: "Notes", actions: [{ do: "menu", text: "Note > Delete…" }] });
  expect(f.sent.find((o) => o.method === "menu")!.path).toEqual(["Note", "Delete…"]);
  expect(opened.text).toContain(`New window:\nWindow 8 · Notes · "Delete note?"`);
  const closed = await f.computer.run({ app: 8, actions: [{ do: "click", on: "Delete" }] });
  expect(closed.text).toContain("Window 8 closed.");
});

test("a window that closes while it is read is not a failure", async () => {
  const f = fake(VIEW, (_, s) => { setTimeout(() => { s.windows = []; }, 100); s.windows = [{ ...WINDOW, closing: true }]; });
  const r = await f.computer.run({ app: "Notes", actions: [{ do: "click", on: "Close" }] });
  expect(r.text).toContain("Window 7 closed.");
  expect(r.failed).toBe(false);
});

test("later steps follow the window a command opened", async () => {
  const fresh = { ...WINDOW, hwnd: 12, title: "Untitled", view: `#0 Window "Untitled"\n  #1 Edit = "hi"` };
  const f = fake(VIEW, (op, s) => { if (op.method === "menu") s.windows = [fresh, WINDOW]; });
  const r = await f.computer.run({ app: "Notes", actions: [{ do: "menu", text: "File > New" }, { do: "type", text: "hi" }] });
  expect(f.acts()[0]!.hwnd).toBe(12);
  expect(r.text).toContain(`next steps go to the new window 12 "Untitled"`);
  expect(r.text).not.toContain("New window:");
});

test("a step whose window gave way to a new one runs there once", async () => {
  const fresh = { ...WINDOW, hwnd: 12, title: "Untitled", view: `#0 Window "Untitled"\n  #1 Edit` };
  const f = fake(VIEW, (op, s) => {
    if (op.method === "menu") { setTimeout(() => { s.windows = [fresh]; }, 100); return; }
    if (op.hwnd === 7) return { ok: false, error: { code: "not_found", message: "Notes does not show this window to accessibility" } };
  });
  const r = await f.computer.run({ app: 7, actions: [{ do: "menu", text: "File > New" }, { do: "type", text: "hi" }] });
  expect(r.text).toContain(`2. done: typed 2 characters in the new window 12 "Untitled"`);
  expect(f.acts().map((a) => a.hwnd)).toEqual([7, 12]);
});

test("an app that starts without a window gets one from its menu", async () => {
  const bare = { ...WINDOW, hwnd: 4294967297, title: "Notes (no window)", rect: { x: 0, y: 0, width: 0, height: 0 }, view: `#0 Application "Notes"` };
  const f = fake(VIEW);
  f.listings.push([bare], [bare, { ...WINDOW, hwnd: 8, pid: 2 }], [WINDOW]);
  const r = await f.computer.run({ app: "Notes", actions: [{ do: "menu", text: "File > New" }, { do: "type", text: "hi" }] });
  expect(r.failed).toBe(false);
  expect(f.acts()[0]!.hwnd).toBe(7);
});

test("an independent open does not need to pick between windows the previous command opened", async () => {
  const f = fake(VIEW, (op, s) => {
    if (op.method === "menu") s.windows = [WINDOW, { ...WINDOW, hwnd: 8 }];
  });
  f.state.windows = [{ ...WINDOW, hwnd: 4294967297, title: "Notes (no window)", rect: { width: 0, height: 0 } }];
  const r = await f.computer.run({ app: "Notes", actions: [{ do: "menu", text: "File > New" }, { do: "open", text: "Notes" }] });
  expect(r.failed).toBe(false);
  expect(r.text).toContain("2. done: opened Notes");
});

test("a third step stays in the second new window", async () => {
  const f = fake(VIEW, (op, s) => {
    if (op.method === "menu") s.windows.push({ ...WINDOW, hwnd: s.windows.length + 7, title: `New ${s.windows.length}` });
  });
  await f.computer.run({ app: 7, actions: [{ do: "menu", text: "File > New" }, { do: "menu", text: "File > New" }, { do: "type", text: "here" }] });
  expect(f.acts()[0]!.hwnd).toBe(9);
});

test("a click in a shrunk picture lands on the same place in the window", async () => {
  const f = fake(VIEW);
  expect((await f.computer.run({ app: "Notes", actions: [{ do: "click", on: [100, 50] }] })).text).toContain("ask for picture:true first");
  const shot = await f.computer.run({ app: "Notes", picture: true });
  f.computer.shown(shot.picture!.hwnd, shot.picture!.frame, 1600, 1199);
  await f.computer.run({ app: "Notes", actions: [{ do: "click", on: [100, 50] }] });
  expect(f.acts()[0]!.target).toMatchObject({ by: "point", x: 50, y: 25, expect_frame: WINDOW.rect });
  await f.computer.run({ app: 7, actions: [{ do: "click", on: [1599, 1198] }] });
  expect(f.acts()[1]!.target).toMatchObject({ x: 799, y: 599 });
  expect((await f.computer.run({ app: 7, actions: [{ do: "click", on: [0, 1199] }] })).failed).toBe(true);
  expect(f.acts()).toHaveLength(2);
  await f.computer.run({ app: 7, actions: [{ do: "click", on: [1, 601] }] });
  expect(f.acts()[2]!.target.y).toBe(301);
});

test("a sheet is listed once, and the app's name still means its window", async () => {
  const sheet = { ...WINDOW, hwnd: 9, title: "Save", view: `#0 Window "save"` };
  const f = fake(VIEW, (_, s) => { s.windows = [sheet, WINDOW]; s.view = `${VIEW}\n  #5 Window "save"\n    #6 Button "Cancel" [invoke]`; });
  const r = await f.computer.run({ app: "Notes", actions: [{ do: "key", text: "cmd+s" }] });
  expect(r.text).toContain(`Button "Cancel"`);
  expect(r.text).not.toContain("New window");
  expect((await f.computer.run({ app: "Notes", find: "Cancel" })).text).toStartWith("Window 7 ");
});

test("find keeps the parents and the insides of what matches", async () => {
  const f = fake(`#0 Window "W"\n  #1 Group "Milk row"\n    #2 Button "Delete" [invoke]\n  #3 Group "Egg row"\n    #4 Button "Delete" [invoke]`);
  const { text } = await f.computer.run({ app: "Notes", find: "milk" });
  expect(text.split("\n").slice(1)).toEqual([`1 Window "W"`, `  2 Group "Milk row"`, `    3 Button "Delete"`]);
});

test("a name works as it is shown, without the invisible marks around it", async () => {
  const f = fake(String.raw`#0 Window "W"` + "\n" + String.raw`  #1 Button "\u{2068}Export\u{2069}\u{a0}now" [invoke]`);
  expect((await f.computer.run({ app: "Notes" })).text).toContain(`2 Button "Export now"`);
  await f.computer.run({ app: "Notes", actions: [{ do: "click", on: "Export now" }] });
  expect(f.acts()[0]!.target).toEqual({ by: "token", token: "s1:1" });
});

test("names that hold brackets, quotes and arrows survive", () => {
  let n = 0;
  const [a] = parseView(String.raw`[s1a:0] Button "Say \"hi\" [draft]" = "x" [invoke,set_value]`, new Map(), () => ++n);
  expect(a!.text).toBe(String.raw`Button "Say \"hi\" [draft]" = "x"`);
  expect(describeChanges([a!], [a!])).toBe("No visible change.");
});

test("an app name beats a title, and helpers without a size are skipped", () => {
  const w = (hwnd: string, app: string, title: string, size = 500) => ({ hwnd, app, title, front: false, pid: 1, width: size, height: size });
  const all = [w("1", "Chrome", "Slack | general"), w("2", "Slack", "", 1), w("3", "\u200eSlack", "Work")];
  expect(pick(all, "slack")!.hwnd).toBe("3");
  expect(pick(all, "general")!.hwnd).toBe("1");
  expect(pick(all, 2)!.hwnd).toBe("2");
  expect(pick(all, "zoom")).toBeUndefined();
  expect(pick([w("1", "Notes", "Budget 77")], 77)).toBeUndefined();
});

test("a Mac without machand says so", () => {
  expect(readReply("", "sh: /Users/x/.local/bin/machand: No such file or directory").error!.message).toBe("machand is not installed on this Mac");
});
