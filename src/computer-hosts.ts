// The computer tool on fleet's machines: finds the machine, takes turns on it, shrinks pictures.

import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { Computer, computerSchema, type ComputerRequest, type Hand } from "./computer.ts";
import { assertFeature, featureEnabled, resolveHosts, type FleetConfig, type Host } from "./config.ts";
import { routeSelector } from "./core.ts";
import { cuWinCall } from "./cu-daemon.ts";
import type { Owned } from "./computer-own.ts";
import { machandCall, processes } from "./machand.ts";
import { isCompiledBinary } from "./proxy.ts";

/** Longest side of a picture an agent gets. */
const PICTURE = 1280;

const hasHand = (h: Host) => h.os === "mac" || h.cuBackend === "winhand";

/** What drives `host` for the computer tool. */
function handOf(cfg: FleetConfig, host: Host): Hand {
  if (host.os === "mac") return { os: "mac", call: machandCall(host), ...processes(host) };
  if (host.cuBackend !== "winhand") throw new Error(`${host.name} has no computer tool: it needs a Mac with machand or a Windows PC with winhand.`);
  return { os: "windows", call: async (op, opts) => {
    const r = await cuWinCall(cfg, host.name, JSON.stringify(op), opts);
    return { ok: !!r.reply?.ok, result: r.reply?.result as Record<string, unknown> | undefined, body: r.body,
      error: r.reply ? (r.reply.error as { code?: string; message?: string } | undefined) : { message: r.result.stderr.trim() || "no reply from winhand" } };
  } };
}

export interface Shown { text: string; failed: boolean; jpeg?: Uint8Array }

/** A single step that a model wrote beside `app` instead of into `actions`. */
function steps(params: object): object {
  if (!("do" in params) || "actions" in params) return params;
  const { host, app, find, picture, ...step } = params as Record<string, unknown>;
  return { host, app, find, picture, actions: [step] };
}

/** Finds the machine a request names. This Mac needs no fleet config. */
async function find(config: () => Promise<FleetConfig>, named: string | undefined, picture: boolean): Promise<Hand & { name: string; autoPicture: boolean }> {
  const here = hostname().split(".")[0]!.toLowerCase();
  if (process.platform === "darwin" && (named === undefined || named.toLowerCase() === here)) {
    return { name: here, os: "mac", call: machandCall({ name: here }), ...processes({ name: here }), autoPicture: true };
  }
  const cfg = await config();
  const all = Object.entries(cfg.hosts).map(([name, h]) => ({ ...h, name }) as Host).filter(hasHand);
  if (!named) throw new Error(`Name the host. Machines with this tool: ${all.map((h) => h.name).join(", ")}.`);
  const [host, ...more] = resolveHosts(cfg, await routeSelector(cfg, named));
  if (!host || more.length || host.android) throw new Error("Name one Mac or Windows PC as host.");
  assertFeature([host], "cu", cfg);
  if (picture) assertFeature([host], "shot", cfg);
  return { name: host.name, ...handOf(cfg, host), autoPicture: featureEnabled(host, "shot", cfg) };
}

// ── what a session leaves behind ────────────────────────────────────────────────────────────

/** Where sessions write down what they have open: `<process>-<any>.json`, one file each. */
const RECORDS = join(homedir(), ".fleet", "computer");
/** After how long without a call an answer reminds of what is open. Nothing is closed while the session lives. */
const REMIND_MS = 10 * 60_000;
type Record_ = Record<string, Owned>;

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

/** Puts away what a session that is gone had open. The file takes this process's number first, so that only one does it. */
export async function tidyRecord(file: string, config: () => Promise<FleetConfig>, connect = find): Promise<string[]> {
  const pid = Number(/^(\d+)-\w+\.json$/.exec(basename(file))?.[1]);
  if (!pid || alive(pid)) return [];
  const mine = join(dirname(file), basename(file).replace(/^\d+/, String(process.pid)));
  try { await rename(file, mine); } catch { return []; }
  const said: string[] = [];
  for (const [name, owned] of Object.entries((await Bun.file(mine).json()) as Record_)) {
    try {
      const computer = new Computer(await connect(config, name, false));
      computer.owned = owned;
      said.push(await computer.tidy());
    } catch (e) { said.push(`${name}: ${(e as Error).message}`); }
  }
  await rm(mine, { force: true });
  return said;
}

/** Sessions that were killed before they could put anything away. */
async function tidyDead(dir: string, config: () => Promise<FleetConfig>, connect: typeof find): Promise<void> {
  for (const file of await readdir(dir).catch(() => [])) {
    const pid = Number(/^(\d+)-\w+\.json$/.exec(file)?.[1]);
    if (pid && !alive(pid)) await tidyRecord(join(dir, file), config, connect);
  }
}

/** A small shell that waits for this process to end and then has fleet put away what the file still names. */
function watch(file: string): void {
  const cli = join(import.meta.dir, "cli.ts"), bun = Bun.which("bun");
  // This code also runs inside omp, which is no fleet binary.
  const fleet = isCompiledBinary() && /^fleet/.test(basename(process.execPath)) ? [process.execPath] : bun && !import.meta.dir.startsWith("/$bunfs") && basename(import.meta.path) === "computer-hosts.ts" ? [bun, cli] : [Bun.which("fleet")];
  if (!fleet[0]) return;
  Bun.spawn(["sh", "-c", `while kill -0 "$1" 2>/dev/null && [ -e "$2" ]; do sleep 2; done; f=$2; shift 2; [ -e "$f" ] && exec "$@" __computer-tidy "$f"`, "sh", String(process.pid), file, ...fleet as string[]],
    { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true }).unref();
}

export interface ComputerService {
  (req: ComputerRequest & { host?: string }): Promise<Shown>;
  /** The session is over: what it opened is put away. */
  end(): Promise<void>;
}

/** Runs computer requests on this Mac and on the machines `config` names. It remembers each
 *  machine's windows between calls. */
export function computerService(config: () => Promise<FleetConfig>, { dir = RECORDS, remindMs = REMIND_MS, connect = find } = {}): ComputerService {
  const computers = new Map<string, Computer>();
  // What a step kept on one machine can be used on another.
  const values = new Map<string, string>();
  // The recovery file and kept values are shared by all hosts in a session.
  let turn = Promise.resolve();
  const file = join(dir, `${process.pid}-${crypto.randomUUID().slice(0, 8)}.json`);
  let written = "", watched = false, dead: Promise<void> | undefined, last = Date.now();

  const record = async () => {
    const theirs = [...computers].filter(([, c]) => open(c));
    const now = theirs.length ? JSON.stringify(Object.fromEntries(theirs.map(([name, c]) => [name, c.owned]))) : "";
    if (now === written) return;
    if (!now) { await rm(file, { force: true }); written = ""; watched = false; return; }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await Bun.write(`${file}.new`, now);
    await rename(`${file}.new`, file);
    written = now;
    if (!watched) watch(file);
    watched = true;
  };
  const queue = <T>(job: () => Promise<T>): Promise<T> => {
    const result = turn.then(job);
    turn = result.then(() => undefined, () => undefined);
    return result;
  };
  const open = (c: Computer) => c.owned.windows.length + c.owned.tabs.length + c.owned.apps.length > 0;

  const run = async (params: ComputerRequest & { host?: string }): Promise<Shown> => {
    return queue(async () => {
      const silent = Date.now() - last;
      try {
        const { host: named, ...request } = computerSchema.parse(steps(params));
        const host = await connect(config, named, !!request.picture);
        await (dead ??= tidyDead(dir, config, connect).catch(() => undefined));
        let computer = computers.get(host.name);
        if (!computer) computers.set(host.name, (computer = new Computer(host, values)));
        const { text: said, failed, image, picture } = await computer.run(request, host.autoPicture);
        await record();
        const text = silent >= remindMs && open(computer) ? `${said} It has been open for ${Math.round(silent / 60_000)} minutes without a call. Is it still needed? {"do":"close","text":"all"} closes it.` : said;
        if (!image) return { text, failed };
        const jpeg = await new Bun.Image(image).resize(PICTURE, PICTURE, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).bytes();
        const { width, height } = await new Bun.Image(jpeg).metadata();
        if (picture) computer.shown(picture.hwnd, picture.frame, width, height);
        return { text, failed, jpeg };
      } catch (error) {
        return { text: error instanceof Error ? error.message : String(error), failed: true };
      } finally { last = Date.now(); }
    });
  };
  return Object.assign(run, { end: () => queue(async () => {
    for (const computer of computers.values()) if (open(computer)) await computer.tidy().catch(() => undefined);
    await record();
  }) });
}
