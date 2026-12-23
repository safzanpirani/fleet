// How the computer tool sees a window: a daemon listing as numbered lines, what changed between
// two of them, what to leave out of a long one, and what a line says. Everything here is pure.

/** One line of a view: a control, its number and how it reads. */
export interface Line {
  id: number; token: string; depth: number; role: string;
  /** The line as an agent reads it, long texts cut by the daemon. */
  text: string;
  /** The name as the listing quotes it, and in full. */
  name: string; label: string;
  /** What the control holds, in full. Empty when it holds nothing of its own. */
  value: string;
  /** Whether it takes a password. Undefined: the daemon does not say, and then its value is no one's to pass on. */
  secure: boolean | undefined;
  /** on, off, selected, focused, disabled. */
  states: string[];
  /** What the daemon calls the control for as long as it exists. Empty when it says nothing. */
  handle: string;
}
export interface AnnotatedNode { token: string; node: { runtime_id?: number[]; automation_id?: string; name?: string; value?: string; is_password?: boolean; class_name?: string } }

export const LINE = /^( *)(?:· *)?\[(s[0-9a-f]+:\d+)\] (\S+)(?: ("(?:[^"\\]|\\.)*"))?(.*)$/;
/** Parts of a window that no step is ever about. */
const NOISE = new Set(["RulerMarker", "Ruler", "Splitter"]);
export const quote = (s: string) => JSON.stringify(s);
/** Invisible marks around names, and the wide kinds of space. */
const clean = (s: string) => s.replace(/\\u\{(?:200[ef]|202[a-e]|206[6-9])\}/g, "").replace(/\\u\{(?:a0|202f)\}/g, " ");
const cleanRaw = (s: string) => s.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/[\u00a0\u202f]/g, " ");
/** What stands between the quotes of a listing. */
const unquote = (s: string) => s.slice(1, -1).replace(/\\(?:u\{([0-9a-f]+)\}|(.))/g, (_, hex: string, c: string) =>
  hex ? String.fromCodePoint(parseInt(hex, 16)) : ({ n: "\n", t: "\t", r: "\r", 0: "\0" })[c] ?? c);

/** A line of a listing, taken apart. `rest` is everything after the name. */
export function lineOf(id: number, token: string, depth: number, role: string, name: string, rest: string, node: AnnotatedNode["node"] = {}): Line {
  const shown = rest.replace(/ \[[a-z_,]+\]$/, "");
  const states = / \(([a-z_, ]+)\)$/.exec(shown)?.[1]?.split(", ") ?? [];
  const value = / = ("(?:[^"\\]|\\.)*")/.exec(shown)?.[1];
  const label = node.name === undefined ? name && unquote(name) : cleanRaw(node.name);
  // machand gives the accessibility class of a field, winhand can say whether it is a password.
  const secure = !["Edit", "ComboBox"].includes(role) ? false
    : node.is_password || node.class_name === "AXSecureTextField" || /password|passcode|passphrase/i.test(`${label} ${node.automation_id ?? ""}`) ? true
    : node.is_password === false || node.class_name?.startsWith("AX") ? false : undefined;
  return { id, token, depth, role, name, states, label, secure, text: `${role}${name && ` ${name}`}${secure ? " (protected)" : shown}`,
    value: secure ? "" : node.value ?? (value ? unquote(value) : ""), handle: node.runtime_id?.length ? `${role} ${node.runtime_id.join(",")}` : "" };
}

/** What a control is called. A step that names a number means the control that was called this. */
export const who = (l: Line) => `${l.role} ${l.label}`;

/** The numbers of one window's controls. A number belongs to a control, not to the way to it: the
 *  daemon's handle decides, and only without one do role, name and place. A control that has gone
 *  keeps its number, so that it is the same one when it comes back from behind a dialog. */
export class Numbers {
  private ids = new Map<string, number>();
  constructor(private readonly next: () => number) {}

  give(controls: { handle: string; place: string }[]): number[] {
    const counts = new Map<string, number>();
    for (const { handle, place } of controls) {
      const key = handle || place;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (this.ids.size > 40_000) this.ids.clear();
    return controls.map(({ handle, place }) => {
      // Never bind two runtime identities to one number, even in successive listings.
      const key = handle || place;
      if (counts.get(key)! > 1) {
        this.ids.delete(key);
        return this.next();
      }
      const id = this.ids.get(key) ?? this.next();
      this.ids.set(key, id);
      return id;
    });
  }
}

/** A daemon listing as numbered lines. */
export function parseView(compact: string, numbers: Numbers, nodes: AnnotatedNode[] = []): Line[] {
  const known = new Map(nodes.map(({ token, node }) => [token, node]));
  const path: string[] = [], holders: string[] = [];
  const keys: { handle: string; place: string }[] = [];
  const lines: Line[] = [];
  for (const raw of compact.split("\n")) {
    const m = LINE.exec(clean(raw));
    if (!m || NOISE.has(m[3]!)) continue;
    const [, indent, token, role, name = "", rest = ""] = m;
    const node = known.get(token!);
    const line = lineOf(0, token!, indent!.length / 2, role!, name, rest, node);
    path.length = line.depth;
    // The titles of the window and of its document change with what they hold.
    const titled = (line.depth === 0 && role === "Window") || role === "Document";
    // A virtual list can reuse a row and all its children for another item. A sheet can expose the same buttons as
    // the window underneath it, even when it has no title. Other groups may change their name around a control.
    const row = ROWS.has(line.role), holds = row || DIALOG.test(line.role);
    holders.length = line.depth;
    const parents = path.filter(Boolean), held = holders.filter(Boolean);
    const identity = row ? [line.label, line.value, node?.automation_id ?? ""] : [];
    path[line.depth] = titled ? role! : name || holds ? JSON.stringify([who(line), line.handle, ...identity]) : "";
    // Group titles often mirror the page title; a different group handle is a different parent.
    holders[line.depth] = holds && !titled ? path[line.depth]! : line.role === "Group" ? line.handle : "";
    keys.push({ handle: line.handle && JSON.stringify([line.handle, node?.automation_id ?? "", ...identity, ...held]),
      place: JSON.stringify([titled ? role : who(line), node?.automation_id ?? "", ...identity, ...parents]) });
    lines.push(line);
  }
  const ids = numbers.give(keys);
  lines.forEach((l, i) => { l.id = ids[i]!; });
  return lines;
}

export const print = (l: Line, mark = "") => `${mark}${"  ".repeat(l.depth)}${l.id} ${l.text}`;

/** Whether two readings of a window differ in anything an agent would see. */
export const differ = (a: Line[], b: Line[]) => a.length !== b.length || a.some((l, i) => l.id !== b[i]!.id || l.text !== b[i]!.text);

/** What an agent has to read to know the window now. Empty when the whole window is the shorter way.
 *  `known`: how controls read that were there before, for those that come back from behind a dialog. */
export function describeChanges(before: Line[], after: Line[], known = new Map<number, string>()): string {
  const old = new Map(before.map((l) => [l.id, l]));
  const kept = new Set(after.map((l) => l.id));
  // A list in another order reads the same line by line, so only the whole of it tells.
  const stayed = before.filter((l) => kept.has(l.id));
  if (after.filter((l) => old.has(l.id)).some((l, i) => l.id !== stayed[i]!.id)) return "";
  const out: string[] = [];
  let back = after.filter((l) => !old.has(l.id) && known.get(l.id) === l.text);
  if (back.length < 4) back = [];
  const returned = new Set(back);
  for (const l of after) {
    if (returned.has(l)) continue;
    const was = old.get(l.id);
    if (!was) out.push(print(l, "+ "));
    else if (was.text !== l.text) out.push(print(l, "~ "));
  }
  const gone = before.filter((l) => !kept.has(l.id));
  if (!out.length && !gone.length && !back.length) return NO_CHANGE;
  if (out.length > Math.max(40, Math.min(FOLDED, after.length / 2))) return "";
  for (const [what, all] of [["back as before", back], ["gone", gone]] as const) {
    if (all.length) out.push(`- ${what}: ${all.slice(0, 6).map((l) => `${l.id} ${l.text}`).join(", ")}${all.length > 6 ? ` and ${all.length - 6} more` : ""}`);
  }
  return out.join("\n");
}
export const NO_CHANGE = "No visible change.";

/** The lines that contain a text, with their parents and what is inside them. */
export function found(lines: Line[], find: string): Line[] {
  const want = find.toLowerCase();
  const keep = new Set<Line>();
  const parents: Line[] = [];
  let inside = -1;
  for (const l of lines) {
    parents.length = Math.min(parents.length, l.depth);
    if (inside >= 0 && l.depth <= inside) inside = -1;
    if (l.text.toLowerCase().includes(want) || l.label.toLowerCase().includes(want) || l.value.toLowerCase().includes(want)) {
      for (const p of parents) if (p) keep.add(p);
      keep.add(l);
      if (inside < 0) inside = l.depth;
    } else if (inside >= 0) keep.add(l);
    parents[l.depth] = l;
  }
  return lines.filter((l) => keep.has(l));
}

/** A control and everything inside it. */
export function inside(lines: Line[], id: number): Line[] {
  const at = lines.findIndex((l) => l.id === id);
  if (at < 0) return [];
  const end = lines.findIndex((l, i) => i > at && l.depth <= lines[at]!.depth);
  return lines.slice(at, end < 0 ? undefined : end);
}

/** Views up to WHOLE lines are printed as they are; longer ones are folded to about FOLDED. */
const WHOLE = 130;
const FOLDED = 90;
/** How much of a long list stays: its head tells what it is, its tail is where new things arrive. */
const HEAD = 12, TAIL = 8;
export const ROWS = new Set(["ListItem", "TreeItem", "DataItem", "Row", "Cell", "MenuItem"]);
const DIALOG = /^(?:Window|Dialog|Sheet|Alert)$/;
interface Tree { line: Line; at: number; kids: Tree[]; size: number; dialog: boolean; must: boolean }

/** The printed view. What a long one leaves out stands in it as a numbered fold: `fold` gives the
 *  number and keeps the lines. Dialogs, the focused control and the selection always stay. */
export function printView(lines: Line[], fold: (hidden: Line[]) => number): string[] {
  if (lines.length <= WHOLE) return lines.map((l) => print(l));
  const top: Tree = { line: lines[0]!, at: -1, kids: [], size: lines.length + 1, dialog: false, must: true };
  const open: Tree[] = [];
  let selected = 0;
  for (const [at, line] of lines.entries()) {
    while (open.length && open.at(-1)!.line.depth >= line.depth) open.pop();
    const dialog = at > 0 && DIALOG.test(line.role);
    const must = dialog || line.states.includes("focused") || (line.states.includes("selected") && ++selected <= 5);
    const tree: Tree = { line, at, kids: [], size: 1, dialog, must };
    (open.at(-1) ?? top).kids.push(tree);
    for (const p of open) { p.size++; p.must ||= must; }
    open.push(tree);
  }
  const out: string[] = [];
  /** The least a tree needs to show what must be seen in it. A dialog is wanted whole. */
  const least = (t: Tree): number => (t.dialog ? Math.min(t.size, FOLDED / 2) : 1 + t.kids.filter((k) => k.must).reduce((n, k) => n + least(k) + 1, 0));
  const show = (t: Tree, room: number): void => {
    if (t.at >= 0) out.push(print(t.line));
    if (t.size <= room) { for (let i = t.at + 1; i < t.at + t.size; i++) out.push(print(lines[i]!)); return; }
    const { kids } = t;
    let left = room - 1;
    const rows = kids.filter((k) => ROWS.has(k.line.role)).length > kids.length * 0.8;
    const musts = kids.filter((k) => k.must).length;
    const most = Math.min(rows ? HEAD + TAIL : kids.length, Math.max(0, left - 2 * musts - 1));
    const stays = new Set(kids.filter((k) => k.must));
    if (kids.length <= left && (!rows || kids.length <= HEAD + TAIL)) for (const k of kids) stays.add(k);
    else {
      const head = Math.ceil(most * HEAD / (HEAD + TAIL));
      for (const k of [...kids.slice(0, head), ...(most > head ? kids.slice(head - most) : [])]) stays.add(k);
    }
    if (!stays.size) { out[out.length - 1] += ` … ${t.size - 1} more inside`; return; }
    // One line for each child and each fold first; what is left goes to the insides, the small ones first.
    const folds = kids.filter((k, i) => !stays.has(k) && (i === 0 || stays.has(kids[i - 1]!))).length;
    left -= stays.size + folds;
    const gets = new Map([...stays].map((k) => [k, 1]));
    for (const k of stays) if (k.must) { const more = Math.max(0, Math.min(least(k) - 1, left)); gets.set(k, 1 + more); left -= more; }
    const hungry = [...stays].filter((k) => k.size > gets.get(k)!).toSorted((a, b) => a.size - b.size);
    for (const [i, k] of hungry.entries()) {
      const more = Math.max(0, Math.min(k.size - gets.get(k)!, Math.floor(left / (hungry.length - i))));
      gets.set(k, gets.get(k)! + more);
      left -= more;
    }
    for (let i = 0; i < kids.length; i++) {
      if (stays.has(kids[i]!)) { show(kids[i]!, gets.get(kids[i]!)!); continue; }
      let end = i;
      while (end < kids.length && !stays.has(kids[end]!)) end++;
      const last = kids[end - 1]!;
      out.push(foldLine(kids.slice(i, end).map((k) => k.line), fold(lines.slice(kids[i]!.at, last.at + last.size))));
      i = end - 1;
    }
  };
  show(top, FOLDED + 1);
  return out;
}

/** A long part that was asked for: page by page, the rest again as a fold. */
export function printPage(lines: Line[], fold: (hidden: Line[]) => number): string[] {
  const least = Math.min(...lines.map((l) => l.depth));
  const flat = lines.map((l) => ({ ...l, depth: l.depth - least }));
  if (lines.length <= PAGE + 20) return flat.map((l) => print(l));
  const rest = lines.slice(PAGE), top = Math.min(...rest.map((l) => l.depth));
  return [...flat.slice(0, PAGE).map((l) => print(l)), foldLine(rest.filter((l) => l.depth === top).map((l) => ({ ...l, depth: top - least })), fold(rest))];
}
const PAGE = 150;

function foldLine(hidden: Line[], id: number): string {
  const [first] = hidden, last = hidden.at(-1)!;
  const kind = hidden.every((l) => ROWS.has(l.role)) ? "row" : "control";
  const names = [first!, last].map((l) => (l.label || l.value).slice(0, 40)).filter(Boolean).map(quote);
  return `${"  ".repeat(first!.depth)}… ${id}: ${hidden.length} more ${kind}${hidden.length === 1 ? "" : "s"}${names.length ? ` (${[...new Set(names)].join(" to ")})` : ""}`;
}

/** What a control says, in full: what it holds, else how it stands, else its name, else what is written inside it. */
export function said(lines: Line[], line: Line): string {
  if (line.secure !== false) return "";
  // A web page holds its address; what it says is inside it.
  const page = line.role === "Document" && (!line.value || /^[a-z-]+:\/*\S+$/.test(line.value));
  // A heading holds its level.
  if ((line.value && !page && line.role !== "Heading") || line.role === "Edit") return line.value;
  const state = line.states.find((s) => ["on", "off", "indeterminate"].includes(s));
  if (state) return state;
  const within = inside(lines, line.id).slice(1).filter((l) => l.role !== "ListMarker" && l.secure === false && (l.value || l.role === "Text" || l.role === "Heading" || l.role === "Link"));
  return (!page && line.label) || within.map((l) => (l.role === "Heading" ? l.label : l.value || l.label)).filter((t, i, all) => t && t !== all[i - 1]).join("\n");
}

/** The control a step means. Of a caption and the field it names, it is the field. */
export function named(lines: Line[], on: number | string): Line[] {
  if (typeof on === "number") return lines.filter((l) => l.id === on);
  const all = lines.filter((l) => l.label.toLowerCase() === on.toLowerCase());
  const fields = all.filter((l) => l.value || l.role === "Edit");
  return fields.length === 1 ? fields : all;
}

// ── expectations ────────────────────────────────────────────────────────────────────────────

/** Something a step says about a window. Without `on` it is about the whole window; without
 *  `text` about whether the control is there at all. */
export interface Condition { on?: number | string; text?: string; gone?: boolean }
/** `unknown` is an answer of its own: the window could not tell. It is never a guess. */
export interface Verdict { answer: "yes" | "no" | "unknown"; why: string }
/** Judges one reading of a window. The plain judge is `check`. Another one, such as a decision
 *  model for what plain conditions cannot say, takes the same place. */
export type Judge = (condition: Condition, view: { lines: Line[]; complete: boolean }) => Verdict | Promise<Verdict>;

export const MAYBE_SECURE = "this machine does not say whether the field takes a password, so it counts as one";
const STATES = new Set(["on", "off", "indeterminate", "selected", "focused", "disabled"]);
/** Whether `text` has `want` as whole words: 4 is not in 42, nor in 1.4. */
export function says(text: string, want: string): boolean {
  const exact = want.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(String.raw`(?<![\p{L}\p{N}]|\p{N}[.,])${exact}(?![\p{L}\p{N}]|[.,]\p{N})`, "iu").test(text);
}

export const check: Judge = ({ on, text, gone = false }, { lines, complete }) => {
  const answer = (holds: boolean, why: string): Verdict => ({ answer: holds !== gone ? "yes" : "no", why });
  const missing = (what: string): Verdict => (complete ? answer(false, what) : { answer: "unknown", why: `${what} in the part that could be read; the window holds more` });
  const brief = (l: Line) => `${l.id} ${l.secure === false ? l.text : `${l.role} ${quote(l.label)}`}`;
  if (on === undefined) {
    const line = lines.find((l) => says(l.label, text!) || (l.secure === false && says(l.value, text!)));
    if (!line && lines.some((l) => l.secure === undefined)) return { answer: "unknown", why: MAYBE_SECURE };
    return line ? answer(true, brief(line)) : missing(`${quote(text!)} is not there`);
  }
  const [line, ...others] = named(lines, on);
  if (!line) return missing(`${typeof on === "number" ? `control ${on}` : quote(on)} is not there`);
  if (others.length) return { answer: "unknown", why: `several controls are named ${quote(String(on))}: ${[line, ...others].slice(0, 5).map(brief).join(", ")}` };
  if (!complete && (typeof on === "string" || text !== undefined)) return { answer: "unknown", why: "the window holds more than could be read" };
  if (line.secure !== false && text !== undefined) return { answer: "unknown", why: line.secure ? "the field is protected" : MAYBE_SECURE };
  if (text === undefined) return answer(true, brief(line));
  if (!text) return answer(!said(lines, line), brief(line));
  const state = text.trim().toLowerCase();
  if (state === "enabled") return answer(!line.states.includes("disabled"), brief(line));
  if (STATES.has(state) && !line.value) return answer(line.states.includes(state), brief(line));
  return answer(says(said(lines, line), text), brief(line));
};
