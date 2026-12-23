// What a session of the computer tool opened, and how it is put away again. A window or a tab is
// the session's own only with proof; what may be someone else's is named and never closed. Nothing
// is thrown away that the session did not write itself.

import type { Hand, HandReply } from "./computer.ts";
import { inside, quote, ROWS, type Line } from "./computer-view.ts";

export interface Win { hwnd: string; app: string; title: string; front: boolean; pid: number; width: number; height: number }
/** `text`: a fingerprint of what its fields held when the session last used it. `typed`: one of what the session typed
 *  into a document that was empty when it appeared; without it the window's changes are not the session's to drop.
 *  `settings`: one of its lists, such as the font size, at that time. `touched`: something else has changed it since. The file for a killed session holds these, never a text itself. */
interface OwnWindow { hwnd: string; pid: number; app: string; title: string; text: string; typed?: string; settings?: string; touched?: boolean }
interface OwnTab { hwnd: string; pid: number; app: string; handle: string; label: string; text: string }
/** `born`: when the app started, as `ps` writes it. A process number alone can be given again. */
interface OwnApp { pid: number; app: string; born: string }
/** Something that appeared near the session's steps without proof that they opened it. */
interface Unsure { hwnd: string; pid: number; app: string; title: string }
export interface Owned { windows: OwnWindow[]; tabs: OwnTab[]; apps: OwnApp[]; unsure: Unsure[]; front?: string; focused?: { hwnd: string; input?: Input } }

/** When someone last used the mouse or the keyboard: between these two times, in ms since 1970. */
type Input = [from: number, to: number];
/** What the owner of the windows can do here. */
interface Eyes {
  windows(): Promise<Win[]>;
  look(win: Win): Promise<Line[]>;
  act(win: Win, kind: Record<string, unknown>, token?: string): Promise<HandReply>;
}
/** One step from right before it until the windows are listed again. */
interface Step { at: number; input?: Input; start: Win[]; win?: Win; launched?: string; address?: boolean; file?: boolean; processes?: Map<number, string>; tabs: Map<string, Set<string>> }

const BROWSER = /chrome|chromium|safari|firefox|edge|brave|vivaldi|opera|helium|orion|^arc$/i;
/** How long after its start a step can still be the reason for a new window, in ms. */
const REACH = 5_000;
/** How long before a step the machine has to have been left alone as well, in ms: people pause between two keys. */
const CALM = 1_000;
/** How long a window may take to close, in ms. */
const CLOSING = 2_000;
const DIALOG = /^(Window|Sheet|Dialog|Alert)$/;
/** Windows as people know them: no menu bar items, no helpers without a title or a size. */
const real = (w: Win) => Number(w.hwnd) < 2 ** 32 && !!w.title && w.width >= 80 && w.height >= 80;
/** Tabs by the name of their page. Chrome adds how much memory one takes, which changes all the time. */
const tabs = (lines: Line[]) => lines.filter((l) => l.role === "TabItem" && l.handle).map((l) => ({ id: l.id, handle: l.handle, label: l.label.replace(/ - (?:High )?[Mm]emory usage\b.*$/, "") }));
const name = (w: { hwnd: string; title: string }) => `${w.hwnd} ${quote(w.title.slice(0, 60))}`;
const hash = (text: string) => Bun.SHA256.hash(text, "hex");

/** What someone could have typed into a window, and the site a page is on. `role`: only fields of that kind. */
export function fields(lines: Line[], app: string, role?: "Edit" | "ComboBox"): string[] {
  // Names in a list of files are no one's typing.
  let list = Infinity;
  return lines.flatMap((l) => {
    if (l.depth <= list) list = ROWS.has(l.role) ? l.depth : Infinity;
    if (list < Infinity && app === "Finder") return [];
    if (role && l.role === "ComboBox" !== (role === "ComboBox")) return [];
    if (l.role === "Document") return [/^https?:\/\/[^/]+/.exec(l.value)?.[0] ?? (/^[a-z-]+:/.test(l.value) ? "" : l.value)];
    return ["Edit", "ComboBox"].includes(l.role) && !(BROWSER.test(app) && /address/i.test(l.label)) ? [l.value] : [];
  }).filter(Boolean);
}
const fingerprint = (lines: Line[], app: string) =>
  hash(JSON.stringify([fields(lines, app), BROWSER.test(app) ? tabs(lines).map((t) => [t.handle, t.label]) : []]));

/** The button that throws changes away, in a window that asks whether to keep them. */
export function discard(lines: Line[]): Line | undefined {
  const dialogs = lines.filter((l) => l.depth > 0 && DIALOG.test(l.role));
  if (dialogs.length !== 1) return undefined;
  const buttons = inside(lines, dialogs[0]!.id).filter((l) => l.role === "Button");
  const has = (what: RegExp) => buttons.find((l) => what.test(l.label.replace(/[’‘]/g, "'")));
  if (!has(/^cancel$|^stay$/i)) return undefined;
  return has(/^(don't save|discard( changes)?|close without saving|leave)$/i) ?? (has(/^save/i) && has(/^delete$/i));
}

const nothing = (): Owned => ({ windows: [], tabs: [], apps: [], unsure: [] });

export class Own {
  owned: Owned = nothing();
  private step: Step | undefined;
  /** What the session has typed into its empty documents, for `typed`. */
  private readonly texts = new Map<string, string>();
  /** Windows this session has typed in, and those whose changes it dropped. */
  private readonly written = new Set<string>();
  private readonly dropped = new Set<string>();

  constructor(private readonly hand: Hand, private readonly eyes: Eyes) {}

  get empty(): boolean {
    return !this.owned.windows.length && !this.owned.tabs.length && !this.owned.apps.length;
  }

  /** A call begins. More windows of an app that the session started can be anyone's. */
  begin(windows: Win[]): void {
    this.step = undefined;
    this.drop(windows);
    for (const w of windows) if (real(w) && this.owned.apps.some((a) => a.pid === w.pid)) this.doubt(w);
  }

  /** The person's last input. The daemons leave out what they send themselves. Undefined when one does not say. */
  private async input(): Promise<Input | undefined> {
    const at = Date.now(), r = await this.hand.call({ method: "status" }).catch(() => undefined), ago = r?.result?.last_human_input_ms_ago;
    return r?.ok && typeof ago === "number" ? [at - ago, Date.now() - ago] : undefined;
  }

  /** Whether nobody has used the machine since `then` was read. */
  private async alone(then: Input | undefined): Promise<boolean> {
    const now = then && await this.input();
    return !!now && now[0] <= then[1] && now[1] >= then[0];
  }

  /** Right before a step in `win`, with the windows as they are. */
  async before(win: Win, windows: Win[]): Promise<void> {
    const step: Step = { at: Date.now(), start: windows, win, tabs: new Map(), input: await this.input() };
    this.step = step;
    const mine = this.owned.windows.find((w) => w.hwnd === win.hwnd), browser = BROWSER.test(win.app);
    if (!mine && !browser) return;
    const lines = await this.eyes.look(win).catch(() => undefined);
    if (mine && (!lines || fingerprint(lines, win.app) !== mine.text)) mine.touched = true;
    if (browser && !mine && lines) step.tabs.set(win.hwnd, new Set(tabs(lines).map((t) => t.handle)));
  }

  /** Right before something is opened. An address can become a tab of any browser window. */
  async opening(windows: Win[], address: boolean, file: boolean): Promise<void> {
    let input = await this.input();
    // Some steps of the daemon count as input. A moment tells whether it goes on.
    const wait = input ? input[1] + CALM - Date.now() : 0;
    if (wait > 0) {
      await Bun.sleep(Math.min(wait, CALM));
      windows = await this.eyes.windows();
      input = await this.input();
    }
    const step: Step = { at: Date.now(), start: windows, address, file, tabs: new Map(), input, processes: await this.hand.processes?.() };
    if (address) await Promise.all(windows.filter((w) => real(w) && BROWSER.test(w.app)).map(async (w) => {
      const lines = await this.eyes.look(w).catch(() => undefined);
      if (lines) step.tabs.set(w.hwnd, new Set(tabs(lines).map((t) => t.handle)));
    }));
    this.step = step;
  }

  /** The window that a launch showed. */
  opened(hwnd: string): void {
    if (this.step) this.step.launched = hwnd;
  }

  /** The text a step has typed. `whole`: in place of what was there. Undefined: it is not known what arrived. */
  typed(win: Win, text: string | undefined, whole = false): void {
    this.written.add(win.hwnd);
    const mine = this.owned.windows.find((w) => w.hwnd === win.hwnd);
    if (mine?.typed === undefined) return;
    const now = text === undefined ? undefined : whole ? text : `${this.texts.get(win.hwnd) ?? ""}${text}`;
    if (now !== undefined) this.texts.set(win.hwnd, now);
    mine.typed = now && hash(now);
  }

  /** The person's window in front, before a step takes its place. */
  async leaving(front: Win | undefined, to: Win): Promise<void> {
    if (front && front.hwnd !== to.hwnd) this.owned.front ??= front.hwnd;
    this.owned.focused = { hwnd: to.hwnd, input: await this.input() };
  }

  /** The windows after a step. What is new is the session's with proof: its app was started by the session, or it
   *  is the one new window, the step was short, and nobody used the machine during it. */
  async after(windows: Win[]): Promise<void> {
    const { step } = this;
    this.step = undefined;
    if (!step) return;
    this.drop(windows);
    const mine = step.win && this.owned.windows.find((w) => w.hwnd === step.win!.hwnd), win = step.win && windows.find((w) => w.hwnd === step.win!.hwnd);
    const launched = windows.find((w) => w.hwnd === step.launched), known = new Set(step.start.map((w) => w.hwnd));
    let fresh = windows.filter((w) => real(w) && !known.has(w.hwnd) && (w.pid === step.win?.pid || w.pid === launched?.pid));
    if (win && (mine || fresh.length)) {
      const lines = await this.eyes.look(win).catch(() => undefined);
      if (mine) if (lines) mine.text = fingerprint(lines, win.app); else mine.touched = true;
      // A sheet is listed as a window too, but it belongs to the window it covers.
      const sheets = new Set(lines?.filter((l) => l.depth > 0 && DIALOG.test(l.role)).map((l) => l.label.toLowerCase()));
      fresh = fresh.filter((w) => !sheets.has(w.title.toLowerCase()));
    }
    const added: { win: Win; tab: ReturnType<typeof tabs>[number]; text: string }[] = [];
    for (const [hwnd, had] of step.tabs) {
      const browser = windows.find((w) => w.hwnd === hwnd && step.start.some((b) => b.hwnd === hwnd && b.pid === w.pid));
      const lines = browser && await this.eyes.look(browser).catch(() => undefined);
      if (!lines) continue;
      const current = tabs(lines);
      if (current.filter((t) => had.has(t.handle)).length !== had.size) continue;
      added.push(...current.filter((t) => !had.has(t.handle)).map((tab) => ({ win: browser!, tab, text: fingerprint(lines, browser!.app) })));
    }
    if (!fresh.length && !added.length) return;

    const alone = Date.now() - step.at <= REACH && !!step.input && step.at - step.input[1] >= CALM && await this.alone(step.input);
    let started: number | undefined;
    if (alone && launched && step.processes?.size && !step.processes.has(launched.pid)
      && !step.start.some((w) => w.pid === launched.pid) && !this.owned.apps.some((a) => a.pid === launched.pid)) {
      const born = (await this.hand.processes?.())?.get(launched.pid);
      if (born) {
        started = launched.pid;
        this.owned.apps.push({ pid: launched.pid, app: launched.app, born });
      }
    }
    const sure = alone && fresh.length + added.length === 1;
    for (const w of fresh) {
      if (sure || started === w.pid) await this.take(w, !step.file); else this.doubt(w);
    }
    for (const { win: w, tab, text } of added) {
      if (sure && (!step.address || launched?.hwnd === w.hwnd)) this.owned.tabs.push({ hwnd: w.hwnd, pid: w.pid, app: w.app, handle: tab.handle, label: tab.label, text });
      else this.doubt({ ...w, title: `tab ${tab.label}` });
    }
  }

  private async take(w: Win, fresh: boolean): Promise<void> {
    if (this.owned.windows.some((o) => o.hwnd === w.hwnd)) return;
    const lines = await this.eyes.look(w).catch(() => undefined);
    if (!lines) return this.doubt(w);
    this.owned.unsure = this.owned.unsure.filter((u) => u.hwnd !== w.hwnd);
    // No readable editor is not evidence of an empty document. Neither is a masked value.
    const editors = lines.filter((l) => l.role === "Edit");
    const empty = fresh && editors.length === 1 && !editors[0]!.value && !lines.some((l) => l.secure !== false) && !fields(lines, w.app, "Edit").length;
    this.texts.delete(w.hwnd);
    this.owned.windows.push({ hwnd: w.hwnd, pid: w.pid, app: w.app, title: w.title, text: fingerprint(lines, w.app), ...(empty && { typed: hash(""), settings: hash(JSON.stringify(fields(lines, w.app, "ComboBox"))) }) });
  }

  private doubt(w: Unsure): void {
    if (this.owned.windows.some((o) => o.hwnd === w.hwnd) || this.owned.unsure.some((u) => u.hwnd === w.hwnd && u.title === w.title)) return;
    this.owned.unsure.push({ hwnd: w.hwnd, pid: w.pid, app: w.app, title: w.title });
  }

  private drop(windows: Win[]): void {
    const there = new Map(windows.map((w) => [w.hwnd, w.pid]));
    const stays = (w: { hwnd: string; pid: number }) => there.get(w.hwnd) === w.pid;
    this.owned.windows = this.owned.windows.filter(stays);
    this.owned.tabs = this.owned.tabs.filter(stays);
    this.owned.unsure = this.owned.unsure.filter(stays);
  }

  /** What is open, for the end of an answer. */
  line(): string {
    const count = (all: { app: string }[], one: string) => [...Map.groupBy(all, (x) => x.app)].map(([app, xs]) => `${xs.length} ${one}${xs.length > 1 ? "s" : ""} in ${quote(app)}`);
    const idle = this.owned.apps.filter((a) => !this.owned.windows.some((w) => w.pid === a.pid)).map((a) => `the app ${quote(a.app)}`);
    const all = [...count(this.owned.windows, "window"), ...count(this.owned.tabs, "tab"), ...idle];
    return [all.length ? `Open from you: ${all.join(", ")}.` : "", this.doubts()].filter(Boolean).join(" ");
  }

  private doubts(): string {
    const { unsure } = this.owned;
    const some = unsure.slice(0, 5).map((u) => `${name(u)} in ${quote(u.app)}`).join(", ");
    return unsure.length ? `Left open, not sure whose: ${some}${unsure.length > 5 ? ` and ${unsure.length - 5} more` : ""}.` : "";
  }

  /** Everything stays open; the session no longer answers for it. */
  keep(): void {
    this.owned = nothing();
    this.step = undefined;
  }

  /** What is known about changes in a window that closed without a question. */
  saved(win: { hwnd: string; title: string }): string {
    return this.written.has(win.hwnd) && /\.\w{1,8}(?: — .*)?$/.test(win.title) && !this.dropped.has(win.hwnd) ? " (closed without a prompt; saving was not verified)" : "";
  }

  /** Closes one tab by its own button, so that no other tab can be hit. */
  async closeTab(win: Win, handle: string, label: string, text?: string): Promise<string | undefined> {
    const lines = await this.eyes.look(win);
    if (text !== undefined && fingerprint(lines, win.app) !== text) return "the browser has changed";
    const matches = tabs(lines).filter((t) => t.handle === handle), [tab] = matches;
    if (matches.length !== 1 || !tab || tab.label !== tabs([{ role: "TabItem", handle, label } as Line])[0]!.label) return "the tab has changed";
    const buttons = inside(lines, tab.id).filter((l) => l.role === "Button" && /^close(?: tab)?$/i.test(l.label));
    if (buttons.length !== 1) return "it has no unique close button";
    const r = await this.eyes.act(win, { action: "invoke" }, buttons[0]!.token);
    if (!r.ok) return quote(r.error?.message ?? "the daemon gave no reply");
    if (tabs(await this.eyes.look(win)).some((t) => t.handle === handle)) return "the tab did not close";
    this.owned.tabs = this.owned.tabs.filter((t) => t.handle !== handle || t.hwnd !== win.hwnd);
    return undefined;
  }

  /** Closes a window. Says why when it is still there. `ask`: a question about changes is left for the caller. */
  async closeWindow(win: Win, { save = false, ask = false } = {}): Promise<string | undefined> {
    if (save) {
      const r = await this.eyes.act(win, { action: "hotkey", keys: [this.hand.os === "mac" ? "cmd" : "ctrl", "s"] });
      if (!r.ok) return `it could not be saved: ${quote(r.error?.message ?? "no reply")}`;
      await Bun.sleep(300);
      if ((await this.eyes.look(win)).some((l) => l.depth > 0 && DIALOG.test(l.role))) return "it asks where to save";
    }
    const mine = this.owned.windows.find((w) => w.hwnd === win.hwnd);
    // Only what the session typed, all of it and nothing else, into a document that began empty.
    const own = (lines: Line[]) => {
      const held = fields(lines, win.app, "Edit");
      const editors = lines.filter((l) => l.role === "Edit");
      return !save && mine?.typed !== undefined && !mine.touched && !lines.some((l) => l.secure !== false)
        && editors.length === 1 && held.length === 1 && editors[0]!.value === held[0] && hash(held[0]!) === mine.typed
        && hash(JSON.stringify(fields(lines, win.app, "ComboBox"))) === mine.settings;
    };
    const disposable = mine?.typed !== undefined && own(await this.eyes.look(win));
    const r = await this.eyes.act(win, { action: "window_state", state: "close" });
    if (!r.ok && !/no such|not_found/.test(r.error?.code ?? "")) return quote(r.error?.message ?? "the daemon gave no reply");
    const until = performance.now() + CLOSING;
    for (let answered = false; ; await Bun.sleep(100)) {
      if (!(await this.eyes.windows()).some((w) => w.hwnd === win.hwnd)) {
        this.owned.windows = this.owned.windows.filter((w) => w.hwnd !== win.hwnd);
        return undefined;
      }
      const lines = await this.eyes.look(win).catch(() => []);
      const no = answered ? undefined : discard(lines);
      const dialog = lines.find((l) => l.depth > 0 && DIALOG.test(l.role));
      const asked = new Set(dialog ? inside(lines, dialog.id) : []);
      if (no && disposable && own(lines.filter((l) => !asked.has(l)))) {
        answered = true;
        this.dropped.add(win.hwnd);
        await this.eyes.act(win, { action: "invoke" }, no.token);
      } else if (no) {
        const cancel = [...asked].find((l) => l.role === "Button" && /^(cancel|stay)$/i.test(l.label));
        if (!ask && cancel) await this.eyes.act(win, { action: "invoke" }, cancel.token);
        return "it asks whether to save changes";
      }
      if (performance.now() >= until) return "it did not close";
    }
  }

  /** Puts away everything that is the session's own, but for what has been used since. */
  async tidy(): Promise<string> {
    const windows = await this.eyes.windows();
    this.begin(windows);
    const before = windows.find((w) => w.front), { front, focused, apps } = this.owned;
    const closed: string[] = [], left: string[] = [];
    // Check the process before touching its windows as well as before quitting it.
    const running = apps.length ? await this.hand.processes?.() : undefined;
    const replaced = new Set(apps.filter((a) => running?.get(a.pid) !== a.born).map((a) => a.pid));
    /** Whether the person looks at a window. One that a step brought to the front counts only when it was used since. */
    const watched = async (win: Win) => win.front && !(focused?.hwnd === win.hwnd && await this.alone(focused.input));
    const taken = !!front && !!before && before.hwnd === focused?.hwnd && !(await watched(before));
    for (const tab of [...this.owned.tabs]) {
      if (replaced.has(tab.pid)) continue;
      const win = (await this.eyes.windows()).find((w) => w.hwnd === tab.hwnd && w.pid === tab.pid);
      if (!win) continue;
      const why = await watched(win) ? "someone has it in front" : await this.closeTab(win, tab.handle, tab.label, tab.text).catch((e: Error) => e.message);
      if (why) left.push(`the tab ${quote(tab.label.slice(0, 60))} (${why})`); else closed.push(`the tab ${quote(tab.label.slice(0, 60))}`);
    }
    for (const w of [...this.owned.windows]) {
      if (replaced.has(w.pid)) continue;
      const win = (await this.eyes.windows()).find((x) => x.hwnd === w.hwnd && x.pid === w.pid);
      if (!win) continue;
      const lines = await this.eyes.look(win).catch(() => undefined);
      const why = !lines ? "it could not be read in full"
        : w.touched || fingerprint(lines, w.app) !== w.text ? "it has changed since"
        : await watched(win) ? "someone has it in front"
        : lines.some((l) => l.depth > 0 && DIALOG.test(l.role)) ? "a dialog is open"
        : await this.closeWindow(win).catch((e: Error) => e.message);
      if (why) left.push(`${name(w)} (${why})`); else closed.push(`${name(w)}${this.saved(w)}`);
    }
    for (const app of apps) {
      if (replaced.has(app.pid) || (await this.hand.processes?.())?.get(app.pid) !== app.born) continue;
      if ((await this.eyes.windows()).some((w) => w.pid === app.pid && Number(w.hwnd) < 2 ** 32)) { left.push(`the app ${quote(app.app)} (it has windows open)`); continue; }
      if (await this.hand.quit?.(app.pid)) closed.push(`the app ${quote(app.app)}`); else left.push(`the app ${quote(app.app)} (it did not quit)`);
    }
    const doubts = this.doubts();
    this.owned = nothing();
    const now = await this.eyes.windows(), wanted = now.find((w) => w.hwnd === (front ?? before?.hwnd));
    // The front is given back only when it is nobody's now, or still what a step of the session put there.
    if (wanted && !wanted.front && (taken || !now.some((w) => w.front && w.hwnd !== before?.hwnd))) await this.eyes.act(wanted, { action: "window_state", state: "focus" });
    return [closed.length ? `closed ${closed.join(", ")}` : "nothing of yours was closed", ...(left.length ? [`left open: ${left.join(", ")}`] : [])].join("; ") + (doubts && `. ${doubts}`);
  }
}
