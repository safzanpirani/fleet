#!/usr/bin/env bun
/**
 * fleet — drive the whole fleet without ssh/PowerShell/WSL quoting pain.
 *
 *   fleet ls                          reachability of every host
 *   fleet exec [--cwd d] [--wsl] [--raw] [--json] <sel> <cmd…>   run a command (blocking; flags BEFORE <sel>)
 *   fleet spawn [--cwd d] [--label n] <sel> <cmd…>   launch a detached job that outlives ssh
 *   fleet jobs [<sel>] | log|tail|kill|wait|prune …   track detached jobs
 *   fleet cp <local…> <sel>:<remote>  push file(s) (fan-out across a group)
 *   fleet browse <host> [url]         verify configured CDP and list browser targets
 *   fleet restart <host> <svc>        restart a configured service
 *   fleet reboot <sel> [--yes]        reboot the whole machine(s)
 *   fleet gpu [--json]                every GPU: util / free VRAM / temp / loaded model
 *   fleet disk [sel] [--json]         every volume: free space / % used (live, not the dashboard)
 *   fleet which <cmd> [sel] [--version] [--json]   where a program resolves on each host
 *   fleet status [host] [--json]      live CPU/mem/disk from dash.example.com
 *   fleet top <host>                  live terminal btop for one host
 *   fleet logs <host> <svc> [-n N] [-f] recent logs / status for a service; -f streams
 *   fleet tools status [tool] [sel]   which boxes run a stale CLI tool / skill
 *   fleet skills status [set] [sel]   which boxes hold stale agent skill directories
 *   fleet run <recipe>                run a saved playbook from config
 *   fleet ssh <host>                  interactive shell
 *
 *   selectors: hostnames, @linux @windows @mac @gpu, custom @groups, "all",
 *              comma-mixed (e.g. web,@gpu)
 *
 * This is the ANSI presentation frontend; all real work lives in `core.ts`
 * (shared with the MCP server in `mcp.ts`).
 */
import { readFile } from "node:fs/promises";
import { writeSync } from "node:fs";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { processList, processKill } from "./procs.ts";
import type { KillResult } from "./procs.ts";
import { portList } from "./ports.ts";
import { tailscalePaths, type PathKind } from "./paths.ts";
import { format } from "node:util";
import { assertFeature, captureSetting, loadConfig, resolveHosts } from "./config.ts";
import { parseWatchInterval, watchLoop, type WatchRun } from "./watch.ts";
import { runWinSessionBroker, runWinSessionTransport } from "./winsession.ts";
import { focusElements } from "./focus.ts";
import {
  CU_WIN_REFUSED, cuDaemon, cuDaemonCall, cuWinBatchOp, cuWinCall, cuWinCaptureFrame, cuWinElementTarget, cuWinFailed, cuWinOp, cuWinScrollOp, cuWinRefusal, cuWinTarget,
  describeCuDaemonStatus, formatCuWinReply, loadCuWinShot, numText, saveCuWinShot, type CuDaemonAction,
} from "./cu-daemon.ts";
import {
  CU_TREE_MAX_CONTEXT, buildParentPaths, diffCuElements, formatIndexRanges, loadCuTreeSnapshot, projectCuElements, saveCuTreeSnapshot,
  type CuTreeCacheScope, type CuTreeDiff,
} from "./cu-tree.ts";
import {
  androidTaskBackend, desktopTaskBackend, jevTransport, loadTaskKey, parseSubtask, runTask, stepDescription,
  type TaskResult,
} from "./task.ts";
import { sessionStates, formatIdle } from "./session.ts";
import type { FleetConfig, Host } from "./config.ts";
import { helpText } from "./help.ts";
import { didYouMean } from "./suggest.ts";
import { execStream, sshInteractive } from "./ssh.ts";
import { proxyConnectMain } from "./proxy.ts";
import type { ExecResult } from "./ssh.ts";
import {
  spawnJob, listJobs, jobLog, jobTail, jobFollow, killJob, removeJob, waitJob, pruneJobs,
} from "./jobs.ts";
import type { JobRow } from "./jobs.ts";
import {
  pullFlag, pullVal, parseFlags, parseLeadingFlags, lsHosts, runExec, runScript, rebootRefusal, droppedStdinCheck, nestedShellNote, psInterpConflict, readScriptSource, editRemoteFile, parseEditList, diffFiles,
  readRemoteText, formatRead, writeRemoteText, parseLineRange,
  pushFile, pullFile, parseRemoteSpec, restartService, serviceLogs, serviceLogsFollow, svcStatus, serviceTarget,
  gpuRows, diskRows, duRows, duLimit, whichRows, assertProgramName, sudoWrap, fetchDashboard, hostStatus, runRecipe, captureScreenshot, captureWebcam, prepareWebcamStream, rebootHosts,
  cuInstall, cuInstallerPin, CUA_INSTALLER, cuRun, cuTools, cuDescribe, cuRecordStart, cuRecordStop, cuRecordStatus, cuRegions, cuPerception, bootMismatchNote,
  cuApps, cuShotWindow, browseHost, preferredImageExt, overlayGrid,
  cuSnapshot, cuResolveTargetFrom, cuResolvePoint, cuAct, cuBatch, cuBlockerNote, cuElements, cuOpen, sameRole, cuVerify,
  cuGridCaption, cuElementSupport, compactCuOutput, briefDescribe,
  bootState, switchMachine, firmwareEntries, hostKey, findHost, listMonitors, waitFor, routeSelector, deployHosts, diagnose, firmwareRebootHosts,
  proxyRows, proxyChecks, dropMasters, configView,
} from "./core.ts";
import type { CuInstallerPin } from "./core.ts";
import { currentViewport, detectWebcamVo, runWebcamStream, validateWebcamStreamOptions } from "./webcam.ts";
import { installRemote, runRemoteWinTransport, startRemote, stopRemote } from "./remote.ts";
import {
  fingerprint,
  fingerprintTools,
  serializeToolSyncResults,
  toolsStatus,
  syncTool,
  syncTools,
  toolSyncParallelism,
  stampSkill,
} from "./tools.ts";
import { selectSkills, skillsStatus, syncSkills, toolOwnedSkills } from "./skills.ts";
import type { SkillStatusRow, SkillSyncHostResult } from "./skills.ts";
import type { ServiceAction, CuTarget, CuActResult, GridOptions, CuElementLocator, CuBatchAction, EditSpec, LineEdit, DuResult, WhichRow, SettingRow } from "./core.ts";
import type { CuRegionLocator } from "./perception.ts";
import {
  isAndroidHost, androidState, androidDoctor, androidElementsOf, androidShot, androidAct, androidOpen, androidApps,
  androidBootstrap, androidBatch, androidFlow, androidWait, androidRelease, androidNotifications,
  androidRecordStart, androidRecordStatus, androidRecordStop, androidRevive, androidWatch,
} from "./android.ts";
import { writePrivateFile } from "./perms.ts";
import type { AndroidAction, AndroidBatchStep, AndroidChanges, AndroidDeps, AndroidElement, AndroidFlowStep, AndroidLocator, AndroidState } from "./android.ts";

/** Colour only for a person at a terminal. Output piped to an agent or a file
 *  is data, and escape codes inside it are noise every reader has to strip.
 *  NO_COLOR always wins; FORCE_COLOR restores colour for a pipe. */
export function useColor(env: NodeJS.ProcessEnv = process.env, tty = Boolean(process.stdout.isTTY)): boolean {
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== "0") return true;
  return tty;
}
const COLOR = useColor();
const paint = (code: string) => (s: string) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
const A = {
  g: paint("32"), r: paint("31"), y: paint("33"), d: paint("90"), c: paint("36"), b: paint("1"),
};

// A reader that stops early (`fleet ls | head -1`) closes the pipe. That is a
// normal way to consume output, not a failure worth a Bun stack trace.
for (const stream of [process.stdout, process.stderr])
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(0);
    throw error;
  });
function ageText(s: number | null): string {
  if (s === null) return "—";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function renderKill(r: KillResult): void {
  if (!r.ok && !r.targets.length) { console.log(`${A.r("✗")} ${A.b(r.host)} ${r.error ?? ""}`); return; }
  const mark: Record<string, string> = { exited: A.g("✓ exited"), killed: A.g("✓ killed"), gone: A.d("○ gone"),
    planned: A.c("→ would stop"), running: A.r("✗ running"), denied: A.r("✗ denied"), changed: A.y("? changed") };
  console.log(A.b(r.host));
  for (const t of r.targets) {
    const extra = t.cmd ? A.d(` ${t.job ? `job:${t.job} ` : ""}${t.cmd.slice(0, 80)}`) : "";
    console.log(`  ${mark[t.outcome] ?? t.outcome} ${String(t.pid).padStart(7)} ${t.name}${t.detail ? A.d(` — ${t.detail}`) : ""}${extra}`);
  }
  if (r.error && r.targets.length) console.log(`  ${A.d(r.error)}`);
}

let jsonFailureCommand: string | undefined;
let failurePhase: "config" | "command" = "command";
function die(m: string): never {
  if (jsonFailureCommand) {
    // Error strings can contain script source, option values, or config contents.
    // Only fixed diagnostics enter the machine-readable failure envelope.
    const error = failurePhase === "config"
      ? { code: "CONFIG_ERROR", message: "Unable to load Fleet configuration. Check FLEET_CONFIG and the configuration file." }
      : / is disabled on .+ by the fleet (config|policy file)/.test(m)
        ? { code: "FEATURE_DISABLED", message: "The Fleet configuration or policy file disables this command on a selected host." }
      : /unknown host|unknown selector|no hosts|unknown group/i.test(m)
        ? { code: "UNKNOWN_SELECTOR", message: "The selector does not resolve to configured hosts." }
        : /usage:|option|requires|needs an integer|choose either|cannot be combined|must come|--interp|--argv/i.test(m)
          ? { code: "INVALID_ARGUMENT", message: "Invalid Fleet arguments. Check fleet help for this command." }
          : { code: "COMMAND_FAILED", message: "Fleet could not complete the command. Inspect the target or local input before retrying." };
    console.log(JSON.stringify({ ok: false, error, command: jsonFailureCommand }));
  } else console.error(A.r("✗ " + m));
  process.exit(1);
}
/** Pull a numeric flag value, failing LOUDLY on garbage instead of letting a
 *  NaN leak into a remote command (`tail -n NaN`) or a 0ms poll loop. */
function numVal(rest: string[], flag: string, def: number, min = 1): number {
  const v = pullVal(rest, flag);
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min) die(`${flag} needs an integer ≥ ${min} (got '${v}')`);
  return n;
}
/** A fleet flag written after the command — as its last token, or as the
 *  second-to-last token when the flag takes a value — was almost certainly meant
 *  for fleet, not the remote shell. Return it so the caller can refuse. */
export function trailingFleetFlag(pos: string[], bools: string[], valued: string[]): string | undefined {
  if (pos.length < 2) return undefined;
  const last = pos[pos.length - 1]!;
  if (bools.includes(last) || valued.includes(last)) return last;
  const beforeLast = pos.length >= 3 ? pos[pos.length - 2]! : "";
  if (valued.includes(beforeLast) && !last.startsWith("--")) return beforeLast;
  return undefined;
}

/** Fleet's own flags written right after <sel> (`fleet exec web --cwd /srv ls`).
 *  A remote command never starts with one of them, so take the leading run as
 *  flags, as if it came before <sel>. A repeat of an earlier flag is an error. */
export function hoistFlags(
  flags: Record<string, string | true>, pos: string[], bools: string[], valued: string[],
): { pos: string[]; separated: boolean } {
  let k = 0;
  while (k < pos.length) {
    const tok = pos[k]!;
    const name = tok.startsWith("--") && tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
    if (bools.includes(name)) k += 1;
    else if (valued.includes(name)) k += tok.includes("=") ? 1 : 2;
    else break;
  }
  if (k > pos.length) die(`${pos[pos.length - 1]} requires a value`);
  const late = parseFlags(pos.slice(0, k), bools, valued).flags;
  for (const [f, v] of Object.entries(late)) {
    if (Object.hasOwn(flags, f)) die(`duplicate option: ${f}`);
    flags[f] = v;
  }
  const rest = pos.slice(k);
  const separated = rest[0] === "--";
  return { pos: separated ? rest.slice(1) : rest, separated };
}

/** Whether joining the remote command's words with spaces would lose what the
 *  local shell's quoting meant. `fleet exec h -- bash -c "a; b"` arrives as
 *  three words; joined, bash -c gets only `a` and `b` runs outside it. A later
 *  word holding whitespace or nothing was quoted on purpose, so each word is
 *  sent as one quoted argument. A first word with whitespace is a whole
 *  command line (`fleet exec h 'cd /x && make'`), joined as before. */
export function keepsArgvBoundaries(pos: string[]): boolean {
  return pos.length > 1 && !!pos[0] && !/\s/.test(pos[0]) && pos.slice(1).some((word) => word === "" || /\s/.test(word));
}

/** exec's CLI status: 0 or 1 across hosts. With --raw on one host it is that
 *  host's own code, so a pipe sees what ssh would have reported. A code that
 *  is nonzero but 0 modulo 256 (a large Windows status) still reports failure. */
function execStatus(results: ExecResult[], raw: boolean): number {
  if (raw && results.length === 1) {
    const code = results[0]!.code;
    return code === 0 ? 0 : (code & 255) || 1;
  }
  return results.some((r) => !r.ok) ? 1 : 0;
}

/** `fleet remote … --listen` with no address listens on every interface. The
 *  next word is the address only when it is an IP literal or localhost, so
 *  `--listen laptop` keeps the host as the selector. */
export function remoteListenDefault(argv: string[]): string[] {
  const i = argv.indexOf("--listen");
  if (i < 0) return argv;
  const next = argv[i + 1];
  if (next !== undefined && (isIP(next) !== 0 || next === "localhost")) return argv;
  return argv.toSpliced(i + 1, 0, "0.0.0.0");
}

/** A --cwd that the local shell already expanded: `--cwd ~/x` unquoted reaches
 *  fleet as /Users/me/x, which a remote host does not have. Send it as ~/x,
 *  which names the same directory when the target is this machine. */
export function homeRelativeCwd(cwd: string | undefined, home = homedir()): string | undefined {
  if (!cwd || !home || home === "/" || (cwd !== home && !cwd.startsWith(home + "/"))) return cwd;
  const rel = "~" + cwd.slice(home.length);
  console.error(A.d(`fleet: --cwd ${cwd} is under this machine's home; sending it as ${rel}`));
  return rel;
}

/** Same strictness as numVal, but over a parseLeadingFlags result. */
function numFlag(flags: Record<string, string | true>, flag: string, def: number, min = 1): number {
  const v = flags[flag];
  if (v === undefined) return def;
  const n = Number(v);
  if (v === true || !Number.isSafeInteger(n) || n < min) die(`${flag} needs an integer ≥ ${min} (got '${v}')`);
  return n;
}
/** Interactive y/N gate for destructive actions. Returns true to proceed. With
 *  --yes it's a no-op; with no TTY (and no --yes) it refuses rather than hang. */
async function confirm(prompt: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) { console.error(A.r(`✗ refusing ${prompt} non-interactively — pass --yes`)); return false; }
  process.stdout.write(A.y(`${prompt}? [y/N] `));
  const answer = await new Promise<string>((res) =>
    process.stdin.once("data", (d) => res(d.toString().trim().toLowerCase())));
  if (answer === "y" || answer === "yes") return true;
  console.log(A.d("aborted"));
  return false;
}
const heat = (p: number | null | undefined, t: string) =>
  p == null ? A.d(t) : p < 60 ? A.g(t) : p < 85 ? A.y(t) : A.r(t);
/** 1024-based size with one decimal under 10 (4.2G, 512M, 0B). */
export function humanSize(bytes: number): string {
  const units = ["B", "K", "M", "G", "T", "P"];
  let v = bytes, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i && v < 10 ? v.toFixed(1) : Math.round(v).toString()) + units[i];
}
/** One host's `fleet du` listing: total, then the largest children, largest first. */
function renderDu(r: DuResult): void {
  const where = r.resolved ?? r.path;
  if (!r.measured && r.error) { console.log(`${A.r("✗")} ${A.b(r.host)} ${A.d(where)}  ${A.y(r.error)}`); return; }
  const of = r.complete ? `${r.count} entr${r.count === 1 ? "y" : "ies"}` : `${r.measured} of ${r.count} entries measured`;
  const total = r.complete && !r.partial ? humanSize(r.total_bytes) : "≥" + humanSize(r.total_bytes);
  console.log(`${A.b(r.host)} ${A.c(where)}  ${A.b(total)} ${A.d("total · " + of)}`);
  for (const e of r.entries)
    console.log(`  ${humanSize(e.bytes).padStart(6)}  ${e.type === "d" ? e.name + "/" : e.type === "l" ? e.name + A.d(" →") : e.name}${e.partial ? "  " + A.y("! partly unreadable") : ""}`);
  if (r.rest.count) console.log(A.d(`  ${humanSize(r.rest.bytes).padStart(6)}  (${r.rest.count} more)`));
  if (r.error) console.log(`  ${A.y(r.error)}${r.complete ? "" : A.d(" · total is a lower bound")}`);
}
const BLK = " ▁▂▃▄▅▆▇█";
const blk = (p: number | null | undefined): string =>
  p == null ? " " : (BLK[Math.max(1, Math.min(8, Math.round(p / 100 * 8)))] ?? " ");

const ANDROID_USAGE = `usage (Android host):
  fleet cu <phone> doctor | state | release | apps [FILTER] [--all] | bootstrap [PAIR-PORT PAIR-CODE]
  fleet cu <phone> notifications [PACKAGE] [--max N] | revive [--restart] | watch [--view-only]
  fleet cu <phone> record start [--out FILE.mp4] [--limit S] [--bit-rate MBPS] | record stop | record status
  fleet cu <phone> elements [FILTER] [--role R] [--all] [--json]
  fleet cu <phone> shot [--out FILE] [--width N] [--grid]
  fleet cu <phone> open <PACKAGE|URL> [--in PACKAGE] [--wait MS]
  fleet cu <phone> tap|long-press <TARGET> <X> <Y> | --label TEXT [--role R] [--nth N]
  fleet cu <phone> swipe <TARGET> <X1> <Y1> <X2> <Y2> [--duration MS]
  fleet cu <phone> swipe2 <TARGET> <X1> <Y1> <X2> <Y2> <DX> <DY> [--duration MS]
  fleet cu <phone> zoom <TARGET> <in|out> [X Y | --label TEXT] [--scale F] [--duration MS]
  fleet cu <phone> gesture <TARGET> <X1,Y1,X2,Y2> [X1,Y1,X2,Y2 …] [--duration MS]
  fleet cu <phone> scroll <TARGET> <up|down|left|right> [AMOUNT] [--label TEXT]
  fleet cu <phone> key <TARGET> <KEY> | type <TARGET> <TEXT> [--label TEXT]
  fleet cu <phone> batch <TARGET> <JSON-array|-> | batch <TARGET> --file FILE [--gap MS]
  fleet cu <phone> wait --label TEXT [--role R] [--gone] | wait --focus PACKAGE [--gone] [--timeout MS]
  fleet cu <phone> flow <JSON-array|-> | flow --file FILE [--target PACKAGE] [--read FILTER | --no-read]
    open and input verbs accept trailing --read FILTER (or '*') after their operands; --json includes the read
    TARGET is the package that must hold focus (a word in it matches), or "any".
    input flags: [--settle MS] [--shot] [--out FILE] [--json]`;

/** Every value of a repeatable flag, in order. */
function pullAll(rest: string[], flag: string): string[] {
  const out: string[] = [];
  for (let v = pullVal(rest, flag); v !== undefined; v = pullVal(rest, flag)) out.push(v);
  return out;
}

/** `fleet cu <host> task`: hand a bounded subtask to Jev, which drives the
 *  window through fleet's verified input until the criteria hold. */
export async function cuTaskCommand(
  cfg: FleetConfig, target: string, sel: string, rest: string[],
  o: { settle: number; foreground: boolean; android: boolean },
): Promise<number> {
  const json = pullFlag(rest, "--json");
  const dryRun = pullFlag(rest, "--dry-run");
  const file = pullVal(rest, "--file");
  const verify = pullAll(rest, "--verify");
  const inputs = pullAll(rest, "--input");
  const secretEnv = pullAll(rest, "--secret-env");
  const constraints = pullAll(rest, "--constraint");
  const allow = pullAll(rest, "--allow");
  const shortcuts = pullAll(rest, "--shortcut");
  const maxActions = pullVal(rest, "--max-actions");
  const minConfidence = pullVal(rest, "--min-confidence");
  const minMargin = pullVal(rest, "--min-margin");
  const timeout = pullVal(rest, "--timeout");
  const usage = `usage: fleet cu ${sel} task <TARGET> <GOAL> --verify TEXT [--verify TEXT…] [--input KEY=VALUE…] `
    + "[--secret-env KEY=ENVVAR…] [--constraint TEXT…] [--allow delete|send|purchase|close…] [--shortcut CHORD=DESCRIPTION…] "
    + "[--max-actions N]  |  task <TARGET> --file SUBTASK.json|-";
  const q = rest[1];
  if (!q || (file ? rest.length !== 2 : rest.length !== 3)) die(usage);
  const pair = (flag: string, v: string): [string, string] => {
    const i = v.indexOf("=");
    if (i < 1) die(`${flag} needs KEY=VALUE (got '${v}')`);
    return [v.slice(0, i), v.slice(i + 1)];
  };
  let raw: Record<string, unknown>;
  if (file) {
    if ([verify, inputs, secretEnv, constraints, allow, shortcuts].some((l) => l.length) || maxActions !== undefined)
      die("--file holds the whole subtask; put verification, inputs and the rest in the JSON");
    const source = file === "-" ? await Bun.stdin.text() : await readFile(file, "utf8");
    try { raw = JSON.parse(source); } catch { die(`${file === "-" ? "stdin" : file} is not valid JSON`); }
  } else {
    const values: Record<string, string> = Object.fromEntries(inputs.map((v) => pair("--input", v)));
    const secrets = secretEnv.map((v) => {
      const [key, name] = pair("--secret-env", v);
      const value = process.env[name];
      if (value === undefined) die(`--secret-env ${key}: environment variable ${name} is not set`);
      if (Object.hasOwn(values, key)) die(`input ${key} is given twice`);
      values[key] = value!;
      return key;
    });
    raw = {
      goal: rest[2], verification: verify, inputs: values, constraints,
      allowed_risks: allow.flatMap((a) => a.split(",")).map((a) => a.trim()).filter(Boolean),
      shortcuts: Object.fromEntries(shortcuts.map((v) => pair("--shortcut", v))),
      secret_inputs: secrets,
      ...(maxActions !== undefined ? { max_actions: Number(maxActions) } : {}),
    };
  }
  let task;
  try { task = parseSubtask(raw!); } catch (error) { die(error instanceof Error ? error.message : String(error)); }
  const fraction = (flag: string, v: string | undefined) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1) die(`${flag} must be a number from 0 to 1 (got '${v}')`);
    return n;
  };
  if (timeout !== undefined && (!/^\d+$/.test(timeout) || Number(timeout) < 1)) die(`--timeout must be a positive integer in seconds (got '${timeout}')`);
  const taskHosts = resolveHosts(cfg, target);
  assertFeature(taskHosts, "cu", cfg);
  assertFeature(taskHosts, "ai", cfg);
  const key = loadTaskKey();
  if (!key) die("a task needs a TypeSafe key: set TYPESAFE_API_KEY, or name a JSON file with apiKey in FLEET_JEV_CONFIG");
  const backend = o.android
    ? androidTaskBackend(cfg, target, q, { settleMs: o.settle })
    : desktopTaskBackend(cfg, target, q, { settleMs: o.settle, foreground: o.foreground });
  let observed = false;
  let r: TaskResult;
  try {
    r = await runTask(task!, backend, jevTransport(key!), {
      dryRun, minConfidence: fraction("--min-confidence", minConfidence), minMargin: fraction("--min-margin", minMargin),
      timeoutMs: timeout === undefined ? undefined : Number(timeout) * 1000,
    }, (event) => {
      // Progress goes to stderr, a line per step, so stdout stays the result.
      if (event.kind === "observed" && !observed) {
        observed = true;
        const actionable = event.view.elements.filter((e) => e.actions.length).length;
        console.error(A.d(`  ${event.view.application} · ${JSON.stringify(event.view.window)} · `
          + `${event.view.elements.length} control(s), ${actionable} actionable`));
      } else if (event.kind === "step") {
        const s = event.record;
        const mark = s.effect === "changed" ? A.g(s.effect) : s.effect === "no_change" ? A.y(s.effect) : A.d(s.effect);
        console.error(`  ${s.step}. ${stepDescription(s)} → ${mark} ${A.d(`· jev ${s.jev_ms} ms · ${(s.elapsed_ms / 1000).toFixed(1)} s`)}`);
      } else if (event.kind === "stale") console.error(A.y(`  stale: ${event.detail}; reading the window again`));
    });
  } catch (error) { die(error instanceof Error ? error.message : String(error)); }
  if (json) { console.log(JSON.stringify({ host: target, ...r! })); return ["SUBTASK_COMPLETE", "DRY_RUN"].includes(r!.status) ? 0 : 1; }
  const badge = r!.status === "SUBTASK_COMPLETE" ? A.g("●") : r!.status === "DRY_RUN" ? A.c("→") : r!.status === "NEEDS_INPUT" ? A.y("?") : A.r("✗");
  console.log(`${badge} ${A.b(r!.status)} ${A.d(`· ${r!.actions_taken} action(s) · ${(r!.elapsed_ms / 1000).toFixed(1)} s · ${r!.jev_calls} Jev call(s)`)}`);
  if (r!.reason) console.log(`  ${r!.reason}`);
  if (r!.needs_input) console.log(`  needs a value for ${r!.needs_input.role ?? ""} ${JSON.stringify(r!.needs_input.name ?? r!.needs_input.element_id)}`
    + (r!.needs_input.value ? A.d(` (now ${JSON.stringify(r!.needs_input.value)})`) : "") + A.d("; add it as an input and run again"));
  if (r!.planned_action) console.log(A.d(`  ${JSON.stringify(r!.planned_action)}`));
  return ["SUBTASK_COMPLETE", "DRY_RUN"].includes(r!.status) ? 0 : 1;
}

/** `fleet cu` on a host whose cuBackend is winhand: the cu verbs as daemon
 *  requests. The daemon is started, or installed, only when a call gets no reply. */
export async function cuWinCommand(
  cfg: FleetConfig, target: string, rest: string[], given: Record<string, string | true>,
  o: { noOpen: boolean; gridStep: number; gridMinor: number; noCross: boolean; literal?: string[] },
): Promise<number> {
  const must = <T,>(f: () => T): T => {
    try { return f(); } catch (error) { die(error instanceof Error ? error.message : String(error)); }
  };
  const verb = rest[0] === "win" ? "shot-window" : rest[0] === "observe" ? "elements" : rest[0];
  const verbs = "windows | elements | find | click | act | set | type | key | hotkey | scroll | wait | shot-window | open | batch";
  if (!verb) die(`usage: fleet cu ${target} ${verbs}`);
  if (CU_WIN_REFUSED.includes(verb)) die(cuWinRefusal(`fleet cu ${verb}`));
  if (given["--diff"] || given["--context"]) die(cuWinRefusal("elements --diff/--context"));
  if (rest.includes("--value-file")) die(cuWinRefusal("set --value-file"));
  if (rest.includes("--task")) die(cuWinRefusal("elements --task"));
  const locators = ["--label", "--role", "--element"];
  const allowed: Record<string, string[]> = {
    windows: [], elements: ["--label", "--role"], find: ["--label", "--role"],
    act: [...locators, "--foreground"], scroll: locators, click: [...locators, "--button", "--count", "--foreground"],
    set: [...locators, "--submit", "--foreground"], type: locators, key: [], hotkey: [], wait: [], open: [], batch: [],
    "shot-window": ["--out", "--grid", "--grid-step", "--grid-minor", "--no-cross-labels", "--no-open"],
  };
  const fits = Object.hasOwn(allowed, verb) ? allowed[verb]! : die(cuWinRefusal(`fleet cu ${verb}`));
  const stray = Object.keys(given).filter((f) => !fits.includes(f));
  if (o.noOpen && !fits.includes("--no-open")) stray.push("--no-open");
  if (stray.length) die(`${stray.join(", ")} ${stray.length === 1 ? "does" : "do"} not apply to ${verb} on winhand`);
  const json = pullFlag(rest, "--json");
  const max = verb === "elements" || verb === "find" ? pullVal(rest, "--max") : undefined;
  const by = verb === "scroll" ? pullVal(rest, "--by") : undefined;
  const wait = verb === "open" ? pullVal(rest, "--wait") : undefined;
  const file = verb === "batch" ? pullVal(rest, "--file") : undefined;
  const text = verb === "wait" ? pullVal(rest, "--text") : undefined;
  const gone = verb === "wait" && pullFlag(rest, "--gone");
  const changed = verb === "wait" && pullFlag(rest, "--changed");
  const stable = verb === "wait" && pullFlag(rest, "--stable");
  const timeout = verb === "wait" ? pullVal(rest, "--timeout") : undefined;
  const unknown = rest.find(arg => arg.length > 1 && arg.startsWith("-"));
  if (unknown) die(`${unknown} does not apply to ${verb} on winhand; put -- before literal text`);
  if (o.literal) rest.push(...o.literal);
  const val = (f: string) => (typeof given[f] === "string" ? given[f] : undefined);
  const element = { element: val("--element"), label: val("--label"), role: val("--role") };
  const locating = element.element !== undefined || element.label !== undefined || element.role !== undefined;
  const named = element.label !== undefined ? JSON.stringify(element.label) : element.element ?? element.role ?? "";
  const usage = (args: string) => `usage: fleet cu ${target} ${verb} ${args}`;
  const windowOf = (q: string | undefined, args: string) => must(() => cuWinTarget(q ?? die(usage(args))));
  const fg = given["--foreground"] ? { foreground_fallback: true } : {};

  let op: string;
  let summary: string = verb;
  let deadlineMs = 10_000;
  let windowFilter: string | undefined;
  let imagePath: string | undefined;
  if (verb === "windows") {
    if (rest.length > 2) die(usage("[FILTER]"));
    windowFilter = rest[1];
    op = cuWinOp("windows", undefined);
  } else if (verb === "elements" || verb === "find") {
    const args = "<TARGET> [FILTER] [--role R] [--max N] [--json]";
    if (rest.length < 2 || rest.length > 3) die(usage(args));
    if (max !== undefined && (!/^\d+$/.test(max) || Number(max) < 1)) die(`--max must be a positive integer (got '${max}')`);
    if (rest[2] !== undefined && element.label !== undefined) die("give a filter or --label, not both");
    const filter = rest[2] ?? element.label;
    op = verb === "find" ? cuWinOp("find", windowOf(rest[1], args), {
      name: filter, role: element.role, limit: max === undefined ? undefined : Number(max),
    }) : cuWinOp("observe", windowOf(rest[1], args), {
      ...(filter !== undefined ? { filter } : {}), ...(element.role !== undefined ? { role: element.role } : {}),
      ...(max !== undefined ? { max_nodes: Number(max) } : {}),
    });
  } else if (verb === "scroll") {
    const args = "<TARGET> up|down|left|right [AMOUNT] [--by line|page]";
    if (rest.length < 3 || rest.length > 4) die(usage(args));
    op = await cuWinScrollOp(cfg, target, windowOf(rest[1], args), rest[2]!, Number(rest[3] ?? 3),
      locating ? must(() => cuWinElementTarget(element)) : undefined, by);
  } else if (verb === "act") {
    const args = "<TARGET> <ACTION> [JSON] [--label TEXT | --element TOKEN]";
    if (rest.length < 3 || rest.length > 4) die(usage(args));
    const fields = rest[3] === undefined ? {} : must(() => JSON.parse(rest[3]!));
    if (!fields || typeof fields !== "object" || Array.isArray(fields) || "action" in fields) die(usage(args));
    op = cuWinOp("act", windowOf(rest[1], args), {
      kind: { action: rest[2], ...fields }, target: locating ? must(() => cuWinElementTarget(element)) : undefined, ...fg,
    });
    summary = rest[2]!;
  } else if (verb === "click") {
    const args = "<TARGET> --label TEXT [--role R] | --element TOKEN | <X> <Y>  (X Y: pixels of the shot-window image)";
    const button = val("--button");
    if (button !== undefined && !["left", "right", "middle"].includes(button)) die(`--button must be left, right, or middle (got '${button}')`);
    const count = val("--count");
    if (count !== undefined && Number(count) > 3) die("--count must be 1, 2, or 3");
    const click = { action: "click", ...(button !== undefined ? { button } : {}), ...(count !== undefined ? { count: Number(count) } : {}) };
    const win = windowOf(rest[1], args);
    // A plain left click presses the control in place; the daemon moves the mouse only when there is none.
    const plain = button === undefined && count === undefined;
    if (rest.length === 4) {
      if (locating) die("address the click by X Y or by --label/--element, not both");
      const [x, y] = [rest[2]!, rest[3]!];
      if (!/^-?\d+$/.test(x) || !/^-?\d+$/.test(y)) die(`click needs integer X Y (got '${x} ${y}')`);
      // Pixels mean something only in the image they were read from: name its
      // window by hwnd and send the frame it was taken at, so a moved or
      // resized window refuses the click instead of taking it elsewhere.
      if (!("hwnd" in win)) die(`a pixel click names the hwnd that shot-window printed: fleet cu ${target} click <HWND> ${x} ${y}`);
      const frame = loadCuWinShot(target, win.hwnd)
        ?? die(`no shot-window image of hwnd ${win.hwnd} on ${target} to read X Y from; take one first: fleet cu ${target} shot-window ${win.hwnd}`);
      op = cuWinOp("act", win, { target: { by: "point", x: Number(x), y: Number(y), expect_frame: frame }, ...(plain ? { kind: { action: "invoke" }, foreground_fallback: true } : { kind: click, ...fg }) });
      summary = `click ${x},${y}`;
    } else {
      if (rest.length !== 2 || !locating) die(usage(args));
      const kind = plain ? { action: "invoke" } : click;
      op = cuWinOp("act", win, { target: must(() => cuWinElementTarget(element)), kind, ...fg });
      summary = `${kind.action} ${named}`;
    }
  } else if (verb === "set") {
    const args = "<TARGET> <VALUE> --label TEXT [--role R] | --element TOKEN [--submit]";
    if (rest.length !== 3 || !locating) die(usage(args));
    const value = rest[2]!;
    op = cuWinOp("act", windowOf(rest[1], args), {
      target: must(() => cuWinElementTarget(element)),
      kind: { action: "set_value", value, ...(given["--submit"] ? { submit: true } : {}) }, ...fg,
    });
    summary = `set_value ${named} = ${JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value)}${given["--submit"] ? " + Return" : ""}`;
  } else if (verb === "type") {
    const args = "<TARGET> <TEXT> [--label TEXT [--role R] | --element TOKEN]";
    if (rest.length !== 3) die(usage(args));
    const win = windowOf(rest[1], args);
    const typeText = { action: "type_text", text: rest[2]! };
    // The daemon types into a named field in place when it can; otherwise it clicks
    // the field and types only once that field really holds keyboard focus.
    op = locating
      ? cuWinOp("act", win, { target: must(() => cuWinElementTarget(element)), kind: typeText, foreground_fallback: true })
      : cuWinOp("act", win, { kind: typeText });
    summary = `type ${JSON.stringify(rest[2]!.slice(0, 40))}${locating ? ` into ${named}` : ""}`;
  } else if (verb === "key" || verb === "hotkey") {
    const args = verb === "key" ? "<TARGET> <KEY>  (a chord: ctrl+s)" : "<TARGET> <MODIFIER> <KEY> [KEY…]  (or one token: alt+enter)";
    if (verb === "key" ? rest.length !== 3 : rest.length < 3) die(usage(args));
    const keys = rest.slice(2).flatMap((k) => (k.length > 1 ? k.split("+") : [k])).map((k) => k.trim()).filter(Boolean);
    if (!keys.length || (verb === "hotkey" && keys.length < 2)) die(usage(args));
    op = cuWinOp("act", windowOf(rest[1], args), { kind: { action: "hotkey", keys } });
    summary = `hotkey ${keys.join("+")}`;
  } else if (verb === "wait") {
    const args = "<TARGET> --text T [--gone] | --changed | --stable [--timeout MS]";
    if (rest.length !== 2 || [text !== undefined, changed, stable].filter(Boolean).length !== 1) die(usage(args));
    if (gone && text === undefined) die("--gone applies to --text");
    if (timeout !== undefined && (!/^\d+$/.test(timeout) || Number(timeout) < 1 || Number(timeout) > 600_000))
      die(`--timeout must be milliseconds from 1 to 600000 (got '${timeout}')`);
    const condition = text !== undefined ? { kind: gone ? "text_gone" : "text_present", text } : { kind: changed ? "changed" : "stable" };
    op = cuWinOp("wait_change", windowOf(rest[1], args), { condition, ...(timeout !== undefined ? { timeout_ms: Number(timeout) } : {}) });
    deadlineMs = (timeout === undefined ? 5_000 : Number(timeout)) + 5_000;
    summary = `wait ${text !== undefined ? `${gone ? "gone" : "for"} ${JSON.stringify(text)}` : condition.kind}`;
  } else if (verb === "shot-window") {
    const args = "<TARGET> [--out FILE.jpg|.png] [--grid]";
    if (rest.length !== 2) die(usage(args));
    const win = windowOf(rest[1], args);
    imagePath = val("--out") ?? `${target}-${rest[1]!.replace(/[^a-z0-9]+/gi, "_")}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.jpg`;
    op = cuWinOp("capture", win, { format: /\.png$/i.test(imagePath) ? "png" : "jpeg" });
    deadlineMs = 15_000;
  } else if (verb === "open") {
    if (rest.length < 2 || rest.length > 3) die(usage("<APP|PATH> [ARG] [--wait MS] [--json]"));
    if (wait !== undefined && !/^\d+$/.test(wait)) die(`--wait must be milliseconds (got '${wait}')`);
    op = cuWinOp("batch", undefined, { steps: [{ step: "launch", path: rest[1], ...(rest[2] !== undefined ? { args: [rest[2]] } : {}),
      ...(wait !== undefined ? { timeout_ms: Number(wait) } : {}) }] });
    deadlineMs = (wait === undefined ? 10_000 : Number(wait)) + 10_000;
    summary = `open ${rest[1]}`;
  } else {
    const args = "[TARGET] <STEPS-JSON|-> | [TARGET] --file FILE  (daemon steps: act, observe, find, wait, focus_window, launch)";
    if (rest.length > (file ? 2 : 3) || (!file && rest.length < 2)) die(usage(args));
    const q = file || rest.length === 3 ? rest[1] : undefined;
    const last = rest.at(-1)!;
    const text = file ? await readFile(file, "utf8") : last === "-" ? await Bun.stdin.text() : last;
    op = must(() => cuWinBatchOp(text, q === undefined ? undefined : cuWinTarget(q)));
    deadlineMs = 60_000;
  }

  let r;
  try { r = await cuWinCall(cfg, target, op, { deadlineMs, wantBody: imagePath !== undefined }); }
  catch (error) { die(error instanceof Error ? error.message : String(error)); }
  if (r.installed) console.error(A.d(`◎ installed winhand ${r.installed.version} on ${r.host} (${r.installed.reason})`));
  const env = r.reply;
  if (env?.ok && windowFilter !== undefined && Array.isArray(env.result?.windows)) {
    const f = windowFilter.toLowerCase();
    env.result.windows = env.result.windows.filter((w: Record<string, unknown>) => numText(w.hwnd) === windowFilter
      || String(w.title ?? "").toLowerCase().includes(f) || String(w.process_name ?? "").toLowerCase().replace(/\.exe$/, "") === f.replace(/\.exe$/, ""));
  }
  const result = env?.result;
  // A shot-window image is only good for `click X Y` when it is one window's
  // capture: its hwnd is what the click must name.
  const notWindow = imagePath !== undefined && !!env?.ok
    && (result?.kind !== "capture" || result.hwnd === null || result.hwnd === undefined || !cuWinCaptureFrame(result));
  if (imagePath !== undefined && r.body && !notWindow) await writePrivateFile(imagePath, r.body);
  const image = imagePath !== undefined && r.body && !notWindow ? imagePath : undefined;
  // Recorded in both output modes: a later `click <hwnd> X Y` reads this frame.
  if (image) {
    try { saveCuWinShot(target, numText(result?.hwnd), cuWinCaptureFrame(result)!); }
    catch (error) { console.error(A.y(`▲ could not record this shot for click X Y: ${error instanceof Error ? error.message : String(error)}`)); }
  }
  const failed = cuWinFailed(r) || notWindow || (imagePath !== undefined && !image);
  if (json) {
    if (!r.raw) console.log(JSON.stringify({ host: r.host, ok: false, code: r.result.code, stderr: r.result.stderr.trim() || null }));
    else if (imagePath !== undefined) console.log(`{"image":${JSON.stringify(image ?? null)},"reply":${r.raw}}`);
    else console.log(windowFilter !== undefined ? JSON.stringify(env) : r.raw);
    return !r.raw ? r.result.code || 1 : failed ? 1 : 0;
  }
  if (!env) {
    printResult(r.result);
    return r.result.code || 1;
  }
  if (notWindow) {
    console.error(A.r("✗ the daemon returned a capture that is not of one window (no hwnd); it was not saved"));
    return 1;
  }
  if (imagePath !== undefined && env.ok) {
    if (!image) { console.error(A.r("✗ the capture reply carried no image")); return 1; }
    if (given["--grid"] && !await overlayGrid(image, { step: o.gridStep, minorStep: o.gridMinor || undefined, crossLabels: !o.noCross }))
      console.error(A.y("grid overlay skipped (need python3 + Pillow)"));
    const hwnd = numText(result?.hwnd);
    console.log(`${A.g("●")} ${A.d(`hwnd ${hwnd} · ${numText(result?.width)}x${numText(result?.height)} · ${String(result?.backend ?? "?")} →`)} ${image}${given["--grid"] ? A.d(" (grid)") : ""}`);
    // The hwnd, not the selector: a title can match another window by the time of the click.
    console.log(A.d(`click a point of it with: fleet cu ${target} click ${hwnd} X Y`));
    if (!o.noOpen && process.platform === "darwin") Bun.spawn(["open", image], { stdout: "ignore", stderr: "ignore" });
    return 0;
  }
  const lines = formatCuWinReply(env, summary, { ok: A.g, bad: A.r, warn: A.y, dim: A.d });
  for (const l of lines.out) console.log(l);
  for (const l of lines.err) console.error(l);
  const launched = verb === "open" && Array.isArray(result?.steps) ? result.steps[0]?.result : undefined;
  if (launched?.hwnd !== undefined && launched.hwnd !== null) console.log(A.d(`address it as: fleet cu ${target} elements ${numText(launched.hwnd)}`));
  else if (launched) console.log(A.d(`the shell accepted it, but no new window was seen (it may have gone to an app already open); find it with: fleet cu ${target} windows`));
  return failed ? 1 : 0;
}

const androidStateLine = (s: AndroidState) =>
  `${s.pkg || "nothing"} focused` + (s.width ? ` · ${s.width}x${s.height}` : "")
  + (s.awake && s.awake !== "Awake" ? ` · screen ${s.awake}` : "") + (s.locked ? " · locked" : "");

/** `fleet cu` on a host with an "android" block: the phone's own verbs, with the
 *  desktop contracts — explicit target, refusal before input, effect from pixels. */
export async function androidCu(
  cfg: FleetConfig, target: string, sel: string, rest: string[],
  o: { grid: boolean; gridStep: number; out?: string; noOpen: boolean; settle: number; wantShot: boolean;
       label?: string; role?: string; nth?: string },
  deps: AndroidDeps = {},
): Promise<number> {
  const json = pullFlag(rest, "--json");
  const all = pullFlag(rest, "--all");
  const wait = pullVal(rest, "--wait");
  const widthArg = pullVal(rest, "--width");
  const durationArg = pullVal(rest, "--duration");
  const scaleArg = pullVal(rest, "--scale");
  const inPackage = pullVal(rest, "--in");
  const fileArg = pullVal(rest, "--file");
  const gapArg = pullVal(rest, "--gap");
  const timeoutArg = pullVal(rest, "--timeout");
  const focusArg = pullVal(rest, "--focus");
  const gone = pullFlag(rest, "--gone");
  const maxArg = pullVal(rest, "--max");
  const verb = rest[0];
  const inputVerbs = ["tap", "click", "long-press", "swipe", "swipe2", "zoom", "gesture", "scroll", "key", "type"];
  // New options follow the operands. Preserve option-looking literal text and
  // filters, and leave other verbs' arguments untouched.
  const operandCount = verb === "flow" ? (fileArg ? 0 : 1) : verb === "open" ? 1
    : verb === "type" || verb === "key" ? 2
    : ["tap", "click", "long-press"].includes(verb ?? "") ? (o.label !== undefined || o.role !== undefined ? 1 : 3)
    : verb === "swipe" ? 5 : verb === "swipe2" ? 7
    : verb === "zoom" ? (rest[3] && !rest[3].startsWith("--") ? 4 : 2)
    : verb === "scroll" ? (rest[3] && !rest[3].startsWith("--") ? 3 : 2)
    : verb === "gesture" ? rest.findIndex((v, i) => i > 1 && v.startsWith("--")) - 1 : 0;
  const takesRead = verb === "flow" || verb === "open" || inputVerbs.includes(verb ?? "");
  const optionStart = verb === "gesture" && operandCount < 0 ? rest.length : 1 + operandCount;
  const readOptions = takesRead ? rest.slice(optionStart) : [];
  const readArg = pullVal(readOptions, "--read");
  const noRead = pullFlag(readOptions, "--no-read");
  const targetArg = verb === "flow" ? pullVal(readOptions, "--target") : undefined;
  if (takesRead) rest.splice(optionStart, rest.length - optionStart, ...readOptions);
  if (readArg !== undefined && noRead) die("--read and --no-read cannot be combined");
  const args = rest.slice(1);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const open = (p?: string) => {
    if (p && !o.noOpen && !json && process.platform === "darwin") Bun.spawn(["open", p], { stdout: "ignore", stderr: "ignore" });
  };
  const posInt = (v: string | undefined, name: string, max: number) => {
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > max) die(`${name} must be an integer from 1 to ${max} (got '${v}')`);
    return Number(v);
  };
  if (o.nth !== undefined) posInt(o.nth, "--nth", 1000);
  const locator: AndroidLocator | undefined = [o.label, o.role, o.nth].some((v) => v !== undefined)
    ? { label: o.label, role: o.role, nth: o.nth === undefined ? undefined : Number(o.nth) } : undefined;
  const need = (n: number, usage: string) => { if (args.length !== n) die(`usage: fleet cu ${sel} ${usage}`); };
  const num = (v: string | undefined, what: string) => {
    const n = Number(v);
    if (v === undefined || !Number.isFinite(n)) die(`${what} must be a number (got '${v}')`);
    return n;
  };

  const printElements = (elements: AndroidElement[], hideWithin: boolean) => {
    for (const e of elements) {
      const indent = "  ".repeat(Math.min(6, Math.max(0, e.depth - 1)));
      console.log(`${A.d(`@${e.center.x},${e.center.y}`.padEnd(11))} ${indent}${A.b(e.role)} ${JSON.stringify(e.label)}`
        + (e.derived ? A.d(" (from children)") : "")
        + (e.id ? A.d(` #${e.id}`) : "")
        + (e.actions.length ? A.g(` [${e.actions.join(",")}]`) : "")
        + (e.checked !== undefined ? (e.checked ? A.g(" checked") : A.d(" unchecked")) : "")
        + (e.enabled ? "" : A.y(" disabled"))
        + (e.focused ? A.c(" focused") : "")
        + (e.selected ? A.g(" selected") : "")
        + (e.within && !hideWithin ? A.d(` in ${e.within}`) : ""));
    }
  };
  /** What an input changed, read in the same round trip (off with --read or --no-read). */
  const printChanges = (c: AndroidChanges) => {
    const shown = c.added.slice(0, 25);
    console.log(A.d(c.baseline
      ? `changes: ${c.added.length} new, ${c.removed} gone, ${c.total} on screen`
      : `screen now (no earlier read to compare): ${c.total} element(s)`));
    printElements(shown, false);
    if (c.added.length > shown.length) console.log(A.d(`  … ${c.added.length - shown.length} more; fleet cu ${sel} elements [filter]`));
  };
  /** --read FILTER: print the screen after an action, in the same call. */
  const readAfter = async () => {
    if (readArg === undefined || noRead) return {};
    try {
      const r = await androidElementsOf(cfg, target, { filter: readArg === "*" ? undefined : readArg }, deps);
      if (!r.result.ok) return { readError: r.result.stderr || "the read after the action failed" };
      return { read: { state: r.state, elements: r.elements, total: r.total } };
    } catch (error) { return { readError: error instanceof Error ? error.message : String(error) }; }
  };
  const printRead = (r: Awaited<ReturnType<typeof readAfter>>) => {
    if (r.readError) console.error(A.y(`▲ read failed: ${r.readError}`));
    if (r.read) {
      console.log(A.d(`${androidStateLine(r.read.state)} · ${r.read.elements.length} of ${r.read.total} element(s)`));
      printElements(r.read.elements, readArg === "*");
    }
  };

  if (verb === "doctor") {
    need(0, "doctor");
    const r = await androidDoctor(cfg, target);
    if (json) { console.log(JSON.stringify(r)); return r.ok ? 0 : 1; }
    for (const c of r.checks) console.log(`${c.ok ? A.g("●") : A.r("✗")} ${c.check.padEnd(22)} ${A.d(c.detail)}`);
    if (r.state.pkg !== undefined) console.log(A.d(androidStateLine(r.state)));
    return r.ok ? 0 : 1;
  }
  if (verb === "bootstrap") {
    if (args.length !== 0 && args.length !== 2) die(`usage: fleet cu ${sel} bootstrap [PAIR-PORT PAIR-CODE]`);
    const pair = args.length === 2 ? { port: num(args[0], "pairing port"), code: args[1]! } : undefined;
    let r;
    try { r = await androidBootstrap(cfg, target, { pair }); }
    catch (error) { die(error instanceof Error ? error.message : String(error)); }
    if (json) { console.log(JSON.stringify(r)); return r.outcome === "failed" ? 1 : 0; }
    console.log(`${r.outcome === "failed" ? A.r("✗") : A.g("●")} ${r.outcome} ${A.d(r.detail)}`);
    return r.outcome === "failed" ? 1 : 0;
  }
  if (verb === "notifications") {
    if (args.length > 1) die(`usage: fleet cu ${sel} notifications [PACKAGE] [--max N] [--json]`);
    const r = await androidNotifications(cfg, target, { pkg: args[0], limit: posInt(maxArg, "--max", 1000) });
    if (json) { console.log(JSON.stringify(r)); return r.result.ok ? 0 : 1; }
    if (!r.result.ok) { printResult(r.result); return 1; }
    const ago = (ms?: number) => {
      if (!ms) return "";
      const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
      return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
    };
    for (const n of r.notifications)
      console.log(`${A.d(ago(n.when).padStart(4))} ${A.b(n.pkg)} ${JSON.stringify(n.title)}`
        + (n.text ? ` ${n.text.length > 120 ? n.text.slice(0, 117) + "…" : n.text}` : "")
        + (n.subText ? A.d(` (${n.subText})`) : ""));
    console.log(A.d(`${r.notifications.length} notification(s)`));
    return 0;
  }
  if (verb === "release") {
    need(0, "release");
    const r = await androidRelease(cfg, target);
    if (json) { console.log(JSON.stringify(r)); return r.result.ok ? 0 : 1; }
    console.log(`${r.result.ok ? A.g("●") : A.r("✗")} ${r.detail}`);
    return r.result.ok ? 0 : 1;
  }
  if (verb === "state" || verb === "windows") {
    need(0, "state");
    const r = await androidState(cfg, target);
    if (json) { console.log(JSON.stringify(r)); return r.result.ok ? 0 : 1; }
    if (!r.result.ok) { printResult(r.result); return 1; }
    console.log(`${r.state.awake === "Awake" && !r.state.locked ? A.g("●") : A.y("▲")} ${androidStateLine(r.state)}`);
    if (r.state.focus) console.log(A.d(`  ${r.state.focus}`));
    return 0;
  }
  if (verb === "apps") {
    if (args.length > 1) die(`usage: fleet cu ${sel} apps [FILTER] [--all]`);
    const r = await androidApps(cfg, target, { filter: args[0], all });
    if (json) { console.log(JSON.stringify(r)); return r.result.ok ? 0 : 1; }
    if (!r.result.ok) { printResult(r.result); return 1; }
    for (const p of r.packages) console.log(p);
    console.log(A.d(`${r.packages.length} ${all ? "" : "user-installed "}package(s)`));
    return 0;
  }
  if (verb === "elements") {
    if (args.length > 1) die(`usage: fleet cu ${sel} elements [FILTER] [--role R] [--all] [--json]`);
    const r = await androidElementsOf(cfg, target, { all, filter: args[0] ?? o.label, role: o.role }, deps);
    if (json) { console.log(JSON.stringify(r)); return r.result.ok ? 0 : 1; }
    if (!r.result.ok) { printResult(r.result); return 1; }
    console.log(A.d(`${androidStateLine(r.state)} · ${r.elements.length} of ${r.total} element(s)` + (r.via ? ` · via ${r.via}` : "")));
    if (r.state.locked || (r.state.awake && r.state.awake !== "Awake"))
      console.error(A.y("▲ the phone is locked or its screen is off; this is the lock screen, and input is refused"));
    printElements(r.elements, o.label === undefined && args[0] === undefined);
    if (!r.total) console.error(A.y("▲ uiautomator found no elements; this screen needs pixels (shot)"));
    return 0;
  }
  if (verb === "shot" || verb === "screenshot" || verb === "shot-window") {
    if (args.length > (verb === "shot-window" ? 1 : 0)) die(`usage: fleet cu ${sel} shot [--out FILE] [--width N] [--grid]`);
    // A grid labels image pixels, so it needs the full-size frame to label device pixels.
    const width = o.grid ? 100000 : posInt(widthArg, "--width", 100000);
    const local = o.out ?? `${sel}-screen-${stamp}.webp`;
    const r = await androidShot(cfg, target, local, { width });
    if (json) { console.log(JSON.stringify(r)); return r.result.ok ? 0 : 1; }
    if (!r.localImage || !r.image) { printResult(r.result); return 1; }
    if (o.grid && !await overlayGrid(r.localImage, { step: o.gridStep,
      caption: `${sel} · device pixels ${r.image.deviceWidth}x${r.image.deviceHeight} · ${r.state.pkg || "nothing"} focused` }))
      console.error(A.y("grid overlay skipped (need python3 + Pillow)"));
    const scale = r.image.deviceWidth / r.image.width;
    console.log(`${A.g("●")} ${A.d(androidStateLine(r.state) + " →")} ${r.localImage}`);
    console.log(A.d(`  image ${r.image.width}x${r.image.height} ${r.image.format}`
      + (scale !== 1 ? ` · multiply by ${+scale.toFixed(3)} for device pixels (tap takes device pixels)` : " · device pixels")));
    if (r.state.locked || (r.state.awake && r.state.awake !== "Awake"))
      console.error(A.y("▲ the phone is locked or its screen is off"));
    open(r.localImage);
    return 0;
  }
  if (verb === "open") {
    need(1, "open <PACKAGE|URL> [--in PACKAGE] [--wait MS]");
    let r;
    try {
      r = await androidOpen(cfg, target, args[0]!, { waitMs: wait === undefined ? undefined : posInt(wait, "--wait", 60000), inPackage }, deps);
    } catch (error) { die(error instanceof Error ? error.message : String(error)); }
    const reading = r.result.ok && !r.refusal ? await readAfter() : {};
    if (json) { console.log(JSON.stringify({ ...r, ...reading })); return r.result.ok ? 0 : 1; }
    if (r.refusal) { console.log(`${A.r("✗ refused")} ${A.d(r.refusal)}`); return 1; }
    if (!r.result.ok) { printResult(r.result); return 1; }
    console.log(`${A.g("●")} opened ${r.what}: ${A.b(r.state.pkg || "nothing")} ${A.d("focused")}`);
    printRead(reading);
    return 0;
  }

  if (verb === "wait") {
    if (args.length) die(`usage: fleet cu ${sel} wait --label TEXT [--role R] [--gone] | --focus PACKAGE [--gone] [--timeout MS]`);
    let r;
    try {
      r = await androidWait(cfg, target, { label: o.label, role: o.role, gone, focus: focusArg,
        timeoutMs: timeoutArg === undefined ? undefined : posInt(timeoutArg, "--timeout", 120000) }, deps);
    } catch (error) { die(error instanceof Error ? error.message : String(error)); }
    if (json) { console.log(JSON.stringify(r)); return r.satisfied ? 0 : 1; }
    const what = focusArg !== undefined ? `focus ${gone ? "left" : "on"} ${focusArg}`
      : `${[o.role, o.label !== undefined && JSON.stringify(o.label)].filter(Boolean).join(" ")} ${gone ? "gone" : "present"}`;
    console.log(`${r.satisfied ? A.g("● satisfied") : A.r("✗ unsatisfied")} ${what}`
      + A.d(` · ${r.elapsedMs} ms`) + (r.element ? A.d(` · @${r.element.center.x},${r.element.center.y}`) : ""));
    if (r.reason) console.log(A.d(`  ${r.reason}`));
    return r.satisfied ? 0 : 1;
  }
  if (verb === "flow") {
    if (fileArg ? args.length !== 0 : args.length !== 1)
      die(`usage: fleet cu ${sel} flow <JSON-array|-> | flow --file FILE [--target PACKAGE] [--read FILTER | --no-read]`);
    const source = fileArg ? await readFile(fileArg, "utf8") : args[0] === "-" ? await Bun.stdin.text() : args[0]!;
    let steps: AndroidFlowStep[];
    try { steps = JSON.parse(source); } catch { die("flow needs a valid JSON array of steps"); }
    let r;
    try {
      r = await androidFlow(cfg, target, steps!, { target: targetArg, settleMs: o.settle,
        read: noRead ? false : readArg }, deps);
    } catch (error) { die(error instanceof Error ? error.message : String(error)); }
    if (json) { console.log(JSON.stringify(r)); return r.ok ? 0 : 1; }
    const ran = r.steps.filter((s) => s.status === "done").length;
    console.log(`${r.ok ? A.g("● done") : A.r("✗ stopped")} ${A.b(r.state?.pkg || "nothing")} ${A.d("·")} flow ${ran}/${r.steps.length} steps`);
    for (const s of r.steps)
      console.log(`  ${s.index + 1}. ${s.status === "done" ? A.g("done   ") : s.status === "failed" ? A.r("failed ") : A.d("not run")} ${s.summary}`
        + (s.detail ? (s.status === "failed" ? A.r(` — ${s.detail}`) : A.d(` — ${s.detail}`)) : ""));
    if (r.elements) {
      console.log(A.d(`${r.state ? androidStateLine(r.state) + " · " : ""}${r.elements.length} of ${r.total} element(s)`));
      printElements(r.elements, readArg === undefined || readArg === "*");
    }
    if (r.readError) console.error(A.y(`▲ read failed: ${r.readError}`));
    return r.ok ? 0 : 1;
  }
  if (verb === "batch") {
    const app = args[0];
    if (!app || (fileArg ? args.length !== 1 : args.length !== 2))
      die(`usage: fleet cu ${sel} batch <TARGET> <JSON-array|-> | batch <TARGET> --file FILE [--gap MS]`);
    const source = fileArg ? await readFile(fileArg, "utf8") : args[1] === "-" ? await Bun.stdin.text() : args[1]!;
    let steps: AndroidBatchStep[];
    try { steps = JSON.parse(source); } catch { die("batch needs a valid JSON array of steps"); }
    const shotPath = o.wantShot || o.out ? (o.out ?? `${sel}-after-${stamp}.webp`) : undefined;
    let r;
    try {
      r = await androidBatch(cfg, target, app, steps!, { settleMs: o.settle, imageOut: shotPath,
        gapMs: gapArg === undefined ? undefined : Number(gapArg === "0" ? 0 : posInt(gapArg, "--gap", 10000)) });
    } catch (error) { die(error instanceof Error ? error.message : String(error)); }
    if (json) { console.log(JSON.stringify(r)); return r.result.ok ? 0 : 1; }
    const ran = r.steps.filter((s) => s.status === "done").length;
    const badge = r.refusal ? A.r("✗ refused") : !r.result.ok ? A.r(`✗ stopped (${r.effect})`)
      : r.effect === "changed" ? A.g("● changed") : r.effect === "no_change" ? A.y("○ no_change") : A.d("? indeterminate");
    console.log(`${badge} ${A.b(r.state.pkg || "nothing")} ${A.d("·")} batch ${ran}/${r.steps.length} steps`);
    for (const s of r.steps)
      console.log(`  ${s.index + 1}. ${s.status === "done" ? A.g("done   ") : s.status === "failed" ? A.r("failed ") : A.d("not run")} ${s.summary}`
        + (s.detail ? A.r(` — ${s.detail}`) : ""));
    if (r.reason) console.log(A.d(`  ${r.reason}`));
    if (r.localImage) { console.log(`after → ${r.localImage}`); open(r.localImage); }
    return r.result.ok ? 0 : 1;
  }

  const INPUT = inputVerbs;
  if (!verb || !INPUT.includes(verb)) die(verb ? `'${verb}' is not an Android verb\n${ANDROID_USAGE}` : ANDROID_USAGE);
  const app = args[0] ?? die(`usage: fleet cu ${sel} ${verb} <TARGET> …  (TARGET: a package, a word in one, or "any")`);
  const p = args.slice(1);
  const duration = posInt(durationArg, "--duration", 10000);
  let action: AndroidAction;
  if (verb === "tap" || verb === "click" || verb === "long-press") {
    const kind = verb === "long-press" ? "long_press" : "tap";
    if (locator) { if (p.length) die(`give x y or --label, not both`); action = { kind } as AndroidAction; }
    else {
      if (p.length !== 2) die(`usage: fleet cu ${sel} ${verb} <TARGET> <X> <Y> | --label TEXT [--role R] [--nth N]`);
      action = { kind, x: num(p[0], "x"), y: num(p[1], "y") } as AndroidAction;
    }
    if (kind === "long_press" && duration) (action as { ms?: number }).ms = duration;
  } else if (verb === "swipe") {
    if (p.length !== 4) die(`usage: fleet cu ${sel} swipe <TARGET> <X1> <Y1> <X2> <Y2> [--duration MS]`);
    action = { kind: "swipe", x1: num(p[0], "x1"), y1: num(p[1], "y1"), x2: num(p[2], "x2"), y2: num(p[3], "y2"), ms: duration };
  } else if (verb === "swipe2") {
    if (p.length !== 6) die(`usage: fleet cu ${sel} swipe2 <TARGET> <X1> <Y1> <X2> <Y2> <DX> <DY> [--duration MS]`);
    action = { kind: "swipe2", x1: num(p[0], "x1"), y1: num(p[1], "y1"), x2: num(p[2], "x2"), y2: num(p[3], "y2"),
      dx: num(p[4], "dx"), dy: num(p[5], "dy"), ms: duration };
  } else if (verb === "zoom") {
    if ((p.length !== 1 && p.length !== 3) || !["in", "out"].includes(p[0]!))
      die(`usage: fleet cu ${sel} zoom <TARGET> <in|out> [X Y | --label TEXT] [--scale F] [--duration MS]`);
    action = { kind: "zoom", direction: p[0] as "in", ...(p.length === 3 ? { x: num(p[1], "x"), y: num(p[2], "y") } : {}),
      ...(scaleArg !== undefined ? { scale: num(scaleArg, "--scale") } : {}), ms: duration };
  } else if (verb === "gesture") {
    if (!p.length) die(`usage: fleet cu ${sel} gesture <TARGET> <X1,Y1,X2,Y2> [X1,Y1,X2,Y2 …] [--duration MS]  (one stroke per finger)`);
    action = { kind: "gesture", ms: duration, strokes: p.map((v) => {
      const n = v.split(",").map(Number);
      if (n.length !== 4 || n.some((x) => !Number.isFinite(x))) die(`a stroke is X1,Y1,X2,Y2 (got '${v}')`);
      return n as [number, number, number, number];
    }) };
  } else if (verb === "scroll") {
    if (p.length < 1 || p.length > 2 || !["up", "down", "left", "right"].includes(p[0]!))
      die(`usage: fleet cu ${sel} scroll <TARGET> <up|down|left|right> [AMOUNT] [--label TEXT]`);
    action = { kind: "scroll", direction: p[0] as "up", amount: p[1] === undefined ? 1 : posInt(p[1], "amount", 10) };
  } else if (verb === "key") {
    if (p.length !== 1) die(`usage: fleet cu ${sel} key <TARGET> <KEY>   (back, home, enter, recents, … or KEYCODE_*)`);
    action = { kind: "key", key: p[0]! };
  } else {
    if (p.length !== 1) die(`usage: fleet cu ${sel} type <TARGET> <TEXT> [--label TEXT]`);
    action = { kind: "type", text: p[0]! };
  }
  const shotPath = o.wantShot || o.out ? (o.out ?? `${sel}-after-${stamp}.webp`) : undefined;
  let r;
  try {
    r = await androidAct(cfg, target, app, action,
      { settleMs: o.settle, imageOut: shotPath, element: locator, readChanges: readArg === undefined && !noRead }, deps);
  } catch (error) { die(error instanceof Error ? error.message : String(error)); }
  const reading = r.result.ok && !r.refusal ? await readAfter() : {};
  if (json) { console.log(JSON.stringify({ ...r, ...reading })); return r.result.ok ? 0 : 1; }
  const badge = r.refusal ? A.r("✗ refused")
    : !r.result.ok ? A.r(`✗ failed (${r.effect})`)
    : r.effect === "changed" ? A.g("● changed")
    : r.effect === "no_change" ? A.y("○ no_change") : A.d("? indeterminate");
  const el = r.element ? ` → ${r.element.role} ${JSON.stringify(r.element.label)}${r.element.id ? A.d(` #${r.element.id}`) : ""}`
    + (r.element.within ? A.d(` in ${r.element.within}`) : "") : "";
  console.log(`${badge} ${A.b(r.state.pkg || "nothing")} ${A.d("·")} ${r.summary}${el}`);
  if (r.reason) console.log(A.d(`  ${r.reason}`));
  if (!r.refusal && r.result.stderr) console.error(A.d(r.result.stderr.split("\n").map((l) => "  " + l).join("\n")));
  if (r.localImage) { console.log(`after → ${r.localImage}`); open(r.localImage); }
  if (r.changes) printChanges(r.changes);
  printRead(reading);
  return r.result.ok ? 0 : 1;
}

function printResult(r: ExecResult) {
  console.log(`${r.ok ? A.g("●") : A.r("●")} ${A.b(r.host)} ${A.d("· exit " + r.code)}`);
  const stdout = r.stdout.trimEnd();
  if (stdout) console.log(stdout.split("\n").map((l) => "  " + l).join("\n"));
  if (r.stderr) console.error(A.d(r.stderr.split("\n").map((l) => "  " + l).join("\n")));
}

/** A failed connection to one boot of a multi-boot machine says which boot is live. */
async function printBootMismatch(cfg: FleetConfig, results: ExecResult[]): Promise<void> {
  for (const r of results) {
    const note = await bootMismatchNote(cfg, r);
    if (note) console.error(A.y(`▲ ${note}`));
  }
}

function printRaw(r: ExecResult): void {
  process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr.endsWith("\n") ? r.stderr : r.stderr + "\n");
}

const SUBCOMMANDS = [
  "webcam",
  "config",
  "ls", "hosts", "dt", "exec", "spawn", "watch", "jobs", "cp", "read", "edit", "write", "diff", "restart", "reboot", "bios", "boot", "switch", "wait",
  "gpu", "disk", "du", "which", "ps", "ports", "paths", "kill", "status", "top", "logs", "svc", "shot", "remote", "cu", "mcp", "browse", "run", "deploy", "tools", "skills", "proxy", "doctor", "hostkey", "find", "session", "drop", "completion", "ssh", "help",
];
/** Emit a bash/zsh completion script with this config's hosts/groups/recipes/
 *  services baked in. Source it: `eval "$(fleet completion zsh)"`. */
const shellSingle = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
const shellArray = (values: string[]): string => `( ${values.map(shellSingle).join(" ")} )`;
export function completionScript(cfg: FleetConfig, shell: string): string {
  const hosts = Object.keys(cfg.hosts);
  const routes = Object.keys(cfg.routes ?? {});
  const machines = Object.keys(cfg.machines ?? {});
  const groups = ["@linux", "@windows", "@mac", "@gpu", ...Object.keys(cfg.groups ?? {}).map((g) => "@" + g)];
  const recipes = Object.keys(cfg.recipes ?? {});
  const skillSets = ["list", "status", "sync", ...Object.keys(cfg.skills ?? {})];
  const services = [...new Set(Object.values(cfg.hosts).flatMap((h) => Object.keys(h.services ?? {})))];
  const sels = ["all", ...groups, ...hosts, ...routes, ...machines];
  const svcCmds = "restart logs svc";   // commands whose args include service names
  if (shell === "zsh") return `#compdef fleet
_fleet() {
  local -a cmds=${shellArray(SUBCOMMANDS)}
  local -a sels=${shellArray(sels)}
  local -a svcs=${shellArray(services)}
  local -a recipes=${shellArray(recipes)}
  local -a skillsets=${shellArray(skillSets)}
  if (( CURRENT == 2 )); then compadd -- "\${cmds[@]}"; return; fi
  case $words[2] in
    run) compadd -- "\${recipes[@]}";;
    skills) compadd -- "\${skillsets[@]}" "\${sels[@]}";;
    ${svcCmds.split(" ").join("|")}) compadd -- "\${sels[@]}" "\${svcs[@]}";;
    boot|switch|wait|exec|spawn|watch|cp|read|edit|write|diff|reboot|bios|top|shot|webcam|cu|ssh|doctor|status|deploy|proxy|ports|config) compadd -- "\${sels[@]}";;
  esac
}
compdef _fleet fleet`;
  // default: bash
  return `_fleet_matches() {
  local prefix="$1" candidate
  shift
  COMPREPLY=()
  for candidate in "$@"; do
    [[ "$candidate" == "$prefix"* ]] && COMPREPLY+=("$candidate")
  done
}
_fleet() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  local -a cmds=${shellArray(SUBCOMMANDS)}
  local -a sels=${shellArray(sels)}
  local -a svcs=${shellArray(services)}
  local -a recipes=${shellArray(recipes)}
  local -a skillsets=${shellArray(skillSets)}
  if [ "\$COMP_CWORD" -eq 1 ]; then _fleet_matches "$cur" "\${cmds[@]}"; return; fi
  case "\${COMP_WORDS[1]}" in
    run) _fleet_matches "$cur" "\${recipes[@]}";;
    skills) _fleet_matches "$cur" "\${skillsets[@]}" "\${sels[@]}";;
    ${svcCmds.split(" ").join("|")}) _fleet_matches "$cur" "\${sels[@]}" "\${svcs[@]}";;
    boot|switch|wait|exec|spawn|watch|cp|read|edit|write|diff|reboot|bios|top|shot|webcam|cu|ssh|doctor|status|deploy|proxy|ports|config) _fleet_matches "$cur" "\${sels[@]}";;
  esac
}
complete -F _fleet fleet`;
}

const PROXY_LEADING_VALUES: Record<string, readonly string[]> = {
  webcam: ["--device", "--out", "--fps", "--width", "--for", "--vo"],
  exec: ["--cwd", "--timeout", "--script", "--interp"],
  spawn: ["--cwd", "--label"],
  watch: ["-n", "--interval", "--until", "--timeout"],
  jobs: ["-n", "--lines", "--tail", "--until", "--timeout", "--include", "--exclude"],
  read: ["--lines"],
  edit: ["--old", "--new", "--old-file", "--new-file", "--edits", "--anchor", "--lines"],
  write: ["--anchor", "--content", "--content-file"],
  diff: ["-U"],
  logs: ["-n", "--unit", "--type"],
  restart: ["--unit", "--type"],
  svc: ["--unit", "--type"],
  ps: ["--sort", "-n"],
  kill: ["--grace"],
  shot: ["--grid-step", "--out", "-o", "--output", "--monitor", "--region"],
  cu: ["--grid-step", "--grid-minor", "--for", "--probe", "--space", "--button", "--count", "--settle",
    "--out", "--element", "--label", "--role", "--nth", "--region", "--region-at", "--kind", "--context",
    "--exe", "--deadline-ms", "--text"],
  switch: ["--to", "--timeout"],
  reboot: ["--timeout"],
  wait: ["--port", "--http", "--status", "--boot", "--timeout", "--interval"],
  deploy: ["--restart"],
  tools: ["--max-parallel"],
  find: ["--from"],
};

/** Detect owned JSON options without loading config, mutating proxy state, or
 * parsing remote payloads. Keep this boundary aligned with exec flag hoisting. */
export function fleetJsonCommand(command: string | undefined, args: string[]): string | undefined {
  const canonical = command === "job" ? "jobs" : command === "service" ? "svc" : command === "push" || command === "pull" ? "cp" : command;
  if (!canonical || !["exec", "spawn", "jobs", "cp", "edit", "write", "tools", "skills", "restart", "logs", "svc", "webcam", "config"].includes(canonical)) return undefined;
  const values = new Set([...(PROXY_LEADING_VALUES[canonical] ?? []), "--proxy"]);
  const payload = canonical === "exec" || canonical === "spawn";
  const bools = new Set(canonical === "exec"
    ? ["--argv", "--json", "--wsl", "--raw", "--sudo", "--confirm-reboot", "--fresh"]
    : ["--json", "--wsl", "--elevated", "--confirm-reboot", "--fresh"]);
  let selector = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") break;
    const equal = token.indexOf("=");
    const name = equal > 0 && token.startsWith("--") ? token.slice(0, equal) : token;
    if (payload && selector && (name === "--proxy" || (!bools.has(name) && !values.has(name)))) break;
    if (token === "--json") return canonical;
    if (values.has(name)) {
      // A following option is a missing-value error, not an option value.
      if (equal < 0 && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) i++;
      continue;
    }
    if (payload && !token.startsWith("-")) {
      if (selector) break;
      selector = true;
    }
  }
  return undefined;
}

/**
 * Pull `--proxy NAME|URL` / `--no-proxy` out of the LEADING flag run — the same
 * position every other fleet flag takes — and publish the choice through the
 * environment, which is also how it reaches `fleet __proxy-connect`.
 *
 * `--proxy` uses its own variable rather than FLEET_PROXY so it still wins when
 * FLEET_NO_PROXY=1 is exported in the shell. Only the command's known value
 * options may consume the next token; an arbitrary option must not hide a selector.
 */
export function applyProxyFlags(
  rest: string[], env: Record<string, string | undefined> = process.env, command?: string,
): string[] {
  const aliases: Record<string, string> = { job: "jobs", service: "svc", screenshot: "shot", computer: "cu" };
  const valueFlags = PROXY_LEADING_VALUES[aliases[command ?? ""] ?? command ?? ""] ?? [];
  const out: string[] = [];
  let explicit: string | undefined;
  let off = false;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (!token.startsWith("-")) { out.push(...rest.slice(i)); break; }
    if (token === "--") { out.push(...rest.slice(i)); break; }
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const name = eq > 0 ? token.slice(0, eq) : token;
    if (name === "--no-proxy") {
      if (eq > 0) throw new Error("--no-proxy does not take a value");
      off = true; continue;
    }
    if (name === "--proxy") {
      const value = eq > 0 ? token.slice(eq + 1) : rest[++i];
      if (!value || value.startsWith("--")) die("--proxy needs a proxy name or URL (or use --no-proxy)");
      explicit = value; continue;
    }
    out.push(token);
    if (eq < 0 && valueFlags.includes(name)) {
      const value = rest[i + 1];
      // Leave a missing value to the command parser, without stealing the next flag.
      if (value === undefined || value.startsWith("--")) { out.push(...rest.slice(i + 1)); break; }
      out.push(value);
      i++;
    }
  }
  if (explicit && off) die("--proxy and --no-proxy cannot be combined");
  if (explicit) { env.FLEET_PROXY_OVERRIDE = explicit; delete env.FLEET_NO_PROXY; }
  if (off) { env.FLEET_NO_PROXY = "1"; delete env.FLEET_PROXY_OVERRIDE; delete env.FLEET_PROXY; }
  return out;
}

async function dispatch(command: string | undefined, rest0: string[], cfg: FleetConfig): Promise<number> {
  let rest = applyProxyFlags(rest0, process.env, command);
  switch (command) {
    case undefined: case "help": case "-h": case "--help":
      console.log(helpText(["help", ...rest], COLOR));
      return 0;

    case "ls": case "hosts": {
      const { flags, rest: pos } = parseFlags(rest, ["--json"], []);
      if (pos.length) die(`usage: fleet ${command} [--json]`);
      const json = flags["--json"] === true;
      const anyProxy = Object.values(cfg.hosts).some((h) => h.proxy) || !!cfg.defaultProxy
        || !!process.env.FLEET_PROXY || !!process.env.FLEET_PROXY_OVERRIDE;
      const row = (h: { up: boolean; httpUp?: boolean; name: string; os: string; ssh: string; services: string[]; proxy: string | null; proxyDown?: boolean; disabled?: string[] }) => {
        const dot = h.up ? A.g("●") : h.proxyDown ? A.y("◌") : h.httpUp ? A.y("◍") : A.r("○");
        // "proxy down" and "host down" are different facts. Conflating them sends
        // someone to power-cycle a box that was never contacted.
        const note = h.proxyDown ? A.y(`proxy down          `)
          : !h.up && h.httpUp ? A.y("ssh-down · http ok  ") : "";
        const via = anyProxy ? A.d((h.proxy ?? "-").padEnd(16)) + " " : "";
        const off = h.disabled ? A.y(`${h.services.length ? "  " : ""}disabled: ${h.disabled.join(", ")}`) : "";
        return `${dot} ${A.b(h.name.padEnd(10))} ${A.d(h.os.padEnd(8))} ${A.d(h.ssh.padEnd(16))} ${via}${note}${A.d(h.services.join(", "))}${off}`;
      };
      if (json) { console.log(JSON.stringify(await lsHosts(cfg), null, 2)); return 0; }
      // stream each host as it resolves (fastest first) — don't block on the slowest/dead host
      await lsHosts(cfg, (h) => console.log(row(h)));
      return 0;
    }

    case "config": {
      const { flags, rest: pos } = parseFlags(rest, ["--json"], []);
      if (pos.length > 1) die("usage: fleet config [<host>] [--json]");
      const view = configView(cfg, pos[0]);
      if (flags["--json"] === true) { console.log(JSON.stringify(view, null, 2)); return 0; }
      // A null value means fleet decides at run time; say what it decides.
      const rows = (settings: SettingRow[]) => settings.forEach((r) => {
        const value = r.value !== null ? String(r.value)
          : r.key === "parallel.exec" ? "all" : r.key === "shot.format" ? "auto" : r.key === "webcam.device" ? "first" : "-";
        console.log(`  ${r.key.padEnd(24)} ${value.padEnd(12)} ${A.d(r.source + (r.env ? ` ${r.env}` : ""))}`);
      });
      const p = view.policy;
      const verdict = !p.present ? A.d("(not present)")
        : p.protected === undefined ? "" : p.protected ? A.g("(protected)") : A.y(`(NOT protected: ${p.reason})`);
      console.log(`${A.b("policy:")} ${p.path} ${verdict}`.trimEnd());
      if (p.error !== undefined) console.log(A.r(`  invalid: ${p.error}; every gated feature is refused on every host`));
      if (p.unknownHosts.length) console.log(A.y(`  ▲ names hosts the config does not define: ${p.unknownHosts.join(", ")}`));
      console.log(A.b("fleet-wide"));
      rows(view.global);
      for (const h of view.hosts) {
        console.log(A.b(h.host));
        rows(h.settings);
        if (h.refused.length) console.log(`  ${"refused".padEnd(24)} ${h.refused.map((r) =>
          `${r.feature} ${A.d(r.source === "host" ? "(host disable)" : r.source === "top-level" ? "(top-level disable)" : `(${r.source})`)}`).join(", ")}`);
      }
      return 0;
    }

    case "dt": {
      const { flags, rest: pos } = parseFlags(rest, ["--json"], []);
      if (pos.length) die("usage: fleet dt [--json]");
      const json = flags["--json"] === true;
      const { listSandboxes } = await import("./daytona.ts");
      const boxes = await listSandboxes();
      if (json) { console.log(JSON.stringify(boxes, null, 2)); return 0; }
      if (!boxes.length) { console.log(A.d("no live sandboxes")); return 0; }
      for (const s of boxes) {
        const dot = s.state === "started" ? A.g("●") : s.state === "stopped" ? A.d("○") : A.y("◍");
        const labels = s.labels ? Object.entries(s.labels).map(([k, v]) => `${k}=${v}`).join(" ") : "";
        console.log(`${dot} ${A.b((s.name ?? s.id).padEnd(28))} ${A.d(s.state.padEnd(10))} ${A.d(s.id.padEnd(38))} ${A.d(labels)}`);
      }
      console.log(A.d(`\n  use:  fleet exec dt:<name|id|prefix> "<cmd>"   |   fleet cp <file> dt:<name>:<path>`));
      return 0;
    }

    case "exec": {
      // Flags are parsed from the LEADING tokens only, so a --wsl/--json/… inside
      // the remote command is passed through verbatim instead of being hijacked.
      const EXEC_BOOLS = ["--argv", "--json", "--wsl", "--raw", "--sudo", "--confirm-reboot", "--fresh"];
      const EXEC_VALUES = ["--cwd", "--timeout", "--script", "--interp"];
      const { flags, rest: lead } = parseLeadingFlags(rest, EXEC_BOOLS, EXEC_VALUES);
      const sel = lead.shift();
      const { pos, separated } = hoistFlags(flags, lead, EXEC_BOOLS, EXEC_VALUES);
      const json = flags["--json"] === true;
      const wsl = flags["--wsl"] === true;
      const sudo = flags["--sudo"] === true;          // run as root; a password comes from hosts.<h>.sudo
      const confirmReboot = flags["--confirm-reboot"] === true;
      const fresh = flags["--fresh"] === true;        // a new ssh login: no shared master, no kept-open session
      const raw = flags["--raw"] === true; // print ONLY remote stdout — no header, no indent (for piping/backup)
      if (raw && json) die("choose either --raw or --json");
      const cwd = homeRelativeCwd(typeof flags["--cwd"] === "string" && flags["--cwd"] ? flags["--cwd"] : undefined); // run in this dir (fails fast if missing)
      const timeout = numFlag(flags, "--timeout", 0, 0);  // wall-clock cap in seconds; 0 = none (FLEET_EXEC_TIMEOUT env also works)
      const timeoutMs = flags["--timeout"] === undefined ? undefined : timeout * 1000;
      // --script ships a LOCAL file (or stdin) as the program: no cp to /tmp, no
      // remote leftovers, and the source never touches a shell command line.
      const scriptPath = typeof flags["--script"] === "string" && flags["--script"] ? flags["--script"] : undefined;
      const interp = typeof flags["--interp"] === "string" && flags["--interp"] ? flags["--interp"] : undefined;
      const argv = flags["--argv"] === true;
      if (argv && (scriptPath || interp)) die("--argv cannot be combined with --script or --interp");
      if (argv && !separated) die("--argv requires -- before the program");
      const interpConflict = interp ? psInterpConflict(interp) : undefined;
      if (interpConflict)
        die(`--interp ${interp!.trim().split(/\s+/, 1)[0]} cannot take ${interpConflict}; fleet runs it as <exe> [flags] -NoProfile -NonInteractive -File <temp .ps1>, so pass the PowerShell executable and options such as -ExecutionPolicy only`);
      const cmd = pos.join(" ");
      if (scriptPath) {
        if (!sel) die("usage: fleet exec --script <file|-> [--interp cmd] [--cwd dir] [--timeout S] [--wsl] [--sudo] [--raw] [--json] <sel> [--] [ARG…]");
        const script = await readScriptSource(scriptPath);
        const refusal = confirmReboot ? null : rebootRefusal(script.source, "--confirm-reboot");
        if (refusal) die(refusal);
        const results = await runScript(cfg, await routeSelector(cfg, sel!), script, { wsl, cwd, timeoutMs, interp, sudo, fresh, args: pos });
        if (json) console.log(JSON.stringify(results, null, 2));
        else if (raw) results.forEach(printRaw);
        else { results.forEach(printResult); await printBootMismatch(cfg, results); }
        return execStatus(results, raw);
      }
      if (interp) die("--interp requires --script");
      if (!sel || !cmd) die("usage: fleet exec [--cwd dir] [--timeout S] [--wsl] [--sudo] [--fresh] [--confirm-reboot] [--raw] [--json] <sel> <cmd…>   |   fleet exec --script <file|-> <sel>");
      // A remote command starting with a fleet flag means the flag was written
      // AFTER <sel>, where it is treated as part of the command and shipped to
      // the remote shell verbatim — which fails far away from the real cause.
      // (`--shell wsl` is a common invention; the real flag is `--wsl`.)
      const strayFlag = !separated && pos[0]?.startsWith("--") ? pos[0] : undefined;
      if (strayFlag === "--shell")
        die(`there is no --shell flag; use --wsl, and put it BEFORE the host: fleet exec --wsl ${sel} <cmd…>`);
      const trailing = separated ? undefined : trailingFleetFlag(pos, EXEC_BOOLS, EXEC_VALUES);
      if (trailing)
        die(`'${trailing}' must come BEFORE the host selector: fleet exec ${trailing} ${sel} <cmd…>  (quote the whole command if it really ends in ${trailing})`);
      // a bare machine name (dual-boot box) auto-routes to whichever boot is live
      const refusal = confirmReboot ? null : rebootRefusal(cmd, "--confirm-reboot");
      if (refusal) die(refusal);
      const dropped = droppedStdinCheck(cmd);
      if (dropped.refuse) die(dropped.refuse);
      if (dropped.warn) console.error(A.y(dropped.warn));
      const target = await routeSelector(cfg, sel!);
      // Kept boundaries reach the outer shell single-quoted, so the double
      // parse the note warns about cannot happen.
      const words = argv || keepsArgvBoundaries(pos);
      const nested = words ? undefined : nestedShellNote(cmd, resolveHosts(cfg, target), wsl);
      if (nested) console.error(A.y(nested));
      const results = await runExec(cfg, target, words ? pos : cmd, { wsl, cwd, timeoutMs, sudo, fresh });
      if (json) console.log(JSON.stringify(results, null, 2));
      else if (raw) results.forEach(printRaw);
      else { results.forEach(printResult); await printBootMismatch(cfg, results); }
      return execStatus(results, raw);
    }

    case "watch": {
      const WATCH_BOOLS = ["--diff", "--wsl"];
      const WATCH_VALUES = ["-n", "--interval", "--until", "--timeout"];
      const { flags, rest: lead } = parseLeadingFlags(rest, WATCH_BOOLS, WATCH_VALUES);
      const sel = lead.shift();
      const { pos, separated } = hoistFlags(flags, lead, WATCH_BOOLS, WATCH_VALUES);
      if (flags["--interval"] !== undefined) {
        if (flags["-n"] !== undefined) die("duplicate option: -n and --interval");
        flags["-n"] = flags["--interval"]!;
      }
      const interval = parseWatchInterval(flags["-n"]);
      if (typeof interval === "string") die(interval);
      const untilSrc = flags["--until"];
      if (untilSrc === true || untilSrc === "") die("--until needs a regex");
      let until: RegExp | undefined;
      // Multiline, like grep: ^ and $ anchor each output line.
      try { until = untilSrc === undefined ? undefined : new RegExp(untilSrc, "m"); }
      catch (e) { die(`--until: ${(e as Error).message}`); }
      if (flags["--timeout"] !== undefined && !until) die("--timeout requires --until");
      const timeoutS = flags["--timeout"] === undefined ? undefined : numFlag(flags, "--timeout", 0, 1);
      const diff = flags["--diff"] === true;
      const wsl = flags["--wsl"] === true;
      const cmd = pos.join(" ");
      if (!sel || !cmd) die("usage: fleet watch [-n SECONDS] [--diff] [--until REGEX [--timeout S]] [--wsl] <host> [--] <cmd…>");
      const trailing = separated ? undefined : trailingFleetFlag(pos, WATCH_BOOLS, WATCH_VALUES);
      if (trailing) die(`'${trailing}' must come BEFORE the host selector: fleet watch ${trailing} ${sel} <cmd…>`);
      const refusal = rebootRefusal(cmd, "--confirm-reboot to fleet exec; watch never repeats one");
      if (refusal) die(refusal);
      const target = await routeSelector(cfg, sel!);
      const hosts = resolveHosts(cfg, target);
      if (hosts.length !== 1) die(`fleet watch takes one host; '${sel}' selects ${hosts.length}`);
      assertFeature(hosts, "exec", cfg);
      const words = keepsArgvBoundaries(pos);
      const tty = Boolean(process.stdout.isTTY);
      const restore = () => { if (tty) process.stdout.write("\x1b[?25h\x1b[?1049l"); };
      // Ctrl-C ends the watch at once, even with a run in flight, and is not a failure.
      const onSignal = () => { restore(); process.exit(0); };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      if (tty) process.stdout.write("\x1b[?1049h\x1b[?25l");
      const render = (run: WatchRun) => {
        const r = run.result;
        const status = r.code === 0 ? A.g("exit 0") : A.r(`exit ${r.code}`);
        if (!tty) {
          console.log(A.d(`── ${new Date().toISOString()} · ${r.host} · run ${run.n} · `) + status + A.d(" ──"));
          if (r.stdout) process.stdout.write(r.stdout.endsWith("\n") ? r.stdout : r.stdout + "\n");
          if (r.stderr) process.stderr.write(r.stderr.endsWith("\n") ? r.stderr : r.stderr + "\n");
          return;
        }
        const marks = new Set(diff ? run.changed : []);
        const when = new Date().toLocaleTimeString([], { hour12: false });
        const body = r.stdout.replace(/\n$/, "").split("\n")
          .map((line, i) => (marks.has(i) && COLOR ? `\x1b[7m${line}\x1b[27m` : line));
        if (r.stderr) body.push(...r.stderr.replace(/\n$/, "").split("\n").map(A.y));
        const head = `${A.b(r.host)}  ${A.d(`every ${interval}s:`)} ${cmd}  ${A.d(when)}  ${status}`;
        // Like watch(1), show what fits: a redraw that scrolls leaves a torn screen.
        const room = Math.max(1, (process.stdout.rows || 24) - 2);
        process.stdout.write(`\x1b[H\x1b[2J${head}\n\n${body.slice(0, room).join("\n")}`);
      };
      const outcome = await watchLoop({ intervalMs: interval * 1000, until, timeoutMs: timeoutS === undefined ? undefined : timeoutS * 1000 }, {
        exec: async (timeoutMs) => (await runExec(cfg, target, words ? pos : cmd, { wsl, timeoutMs }))[0]!,
        now: Date.now,
        sleep: Bun.sleep,
        render,
        stopped: () => false,
      });
      restore();
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      // The alternate screen is gone; leave the final run in the scrollback.
      if (tty && outcome.last?.result.stdout) {
        const out = outcome.last.result.stdout;
        process.stdout.write(out.endsWith("\n") ? out : out + "\n");
      }
      if (outcome.reason === "timeout") {
        console.error(A.r(`✗ --until '${untilSrc}' did not match within ${timeoutS}s (${outcome.runs} runs)`));
        return 1;
      }
      if (outcome.reason === "matched") console.error(A.g(`✓ matched --until after ${outcome.runs} run${outcome.runs === 1 ? "" : "s"}`));
      return 0;
    }

    case "spawn": {
      const SPAWN_BOOLS = ["--json", "--wsl", "--elevated", "--confirm-reboot", "--fresh"];
      const SPAWN_VALUES = ["--cwd", "--label"];
      const { flags, rest: lead } = parseLeadingFlags(rest, SPAWN_BOOLS, SPAWN_VALUES);
      const sel = lead.shift();
      const { pos, separated } = hoistFlags(flags, lead, SPAWN_BOOLS, SPAWN_VALUES);
      const json = flags["--json"] === true;
      const wsl = flags["--wsl"] === true;
      const elevated = flags["--elevated"] === true;
      const cwd = homeRelativeCwd(typeof flags["--cwd"] === "string" && flags["--cwd"] ? flags["--cwd"] : undefined);
      const label = typeof flags["--label"] === "string" && flags["--label"] ? flags["--label"] : undefined;
      const cmd = pos.join(" ");
      if (!sel || !cmd) die("usage: fleet spawn [--wsl] [--elevated] [--fresh] [--cwd dir] [--label name] [--json] <sel> <cmd…>");
      const misplaced = separated ? undefined : pos[0] === "--name" ? pos[0]
        : trailingFleetFlag(pos, SPAWN_BOOLS, [...SPAWN_VALUES, "--name"]);
      if (misplaced === "--name")
        die("there is no --name flag; use --label, and put it BEFORE the host: fleet spawn --label <name> " + sel + " <cmd…>");
      if (misplaced)
        die("'" + misplaced + "' must come BEFORE the host selector: fleet spawn " + misplaced + " <value> " + sel + " <cmd…>  (quote the whole command if it really ends in " + misplaced + ")");
      const refusal = flags["--confirm-reboot"] === true ? null : rebootRefusal(cmd, "--confirm-reboot");
      if (refusal) die(refusal);
      const dropped = droppedStdinCheck(cmd);
      if (dropped.refuse) die(dropped.refuse);
      if (dropped.warn) console.error(A.y(dropped.warn));
      const results = await spawnJob(cfg, await routeSelector(cfg, sel!), keepsArgvBoundaries(pos) ? pos : cmd, { cwd, label, wsl, elevated, fresh: flags["--fresh"] === true });
      if (json) { console.log(JSON.stringify(results, null, 2)); return results.some((r) => !r.ok) ? 1 : 0; }
      for (const r of results) {
        if (r.ok) console.log(`${A.g("●")} ${A.b(r.host)} ${A.d("job")} ${A.c(r.id!)} ${A.d("· pid " + r.pid)}  ${A.d("fleet jobs tail " + r.address)}`);
        else console.error(`${A.r("●")} ${A.b(r.host + ":" + r.id)} ${A.y(r.error ?? "spawn failed")}\nInspect with fleet jobs log ${r.address} before retrying.`);
      }
      return results.some((r) => !r.ok) ? 1 : 0;
    }

    case "jobs": {
      // Normalize only owned aliases, then validate before resolving any host.
      const parsed = parseFlags(rest, ["--json", "-f", "--follow", "--all"], ["-n", "--lines", "--tail", "--until", "--timeout", "--include", "--exclude"]);
      rest = parsed.rest;
      const flags = parsed.flags;
      for (const [alias, canonical] of [["--lines", "-n"], ["--tail", "-n"], ["--follow", "-f"]] as const) {
        if (flags[alias] === undefined) continue;
        if (flags[canonical] !== undefined) die(`duplicate option: ${canonical} and ${alias}`);
        flags[canonical] = flags[alias]!;
        delete flags[alias];
      }
      const json = flags["--json"] === true;
      const verb = rest[0];
      const allowed: Record<string, string[]> = {
        list: ["--json"], log: ["--json", "-n"], tail: ["--json", "-n", "-f", "--include", "--exclude"],
        kill: ["--json"], rm: ["--json"], wait: ["--json", "--until", "--timeout"], prune: ["--json", "--all"],
      };
      const action = verb && Object.hasOwn(allowed, verb) ? verb : "list";
      for (const flag of Object.keys(flags))
        if (!allowed[action]!.includes(flag)) die(`${flag} is not valid for jobs ${action}`);
      const ADDRESSED = new Set(["log", "tail", "kill", "rm", "wait"]);
      if (verb && ADDRESSED.has(verb)) {
        rest.shift();
        if (rest.length < 1 || rest.length > 2 || (rest[0]!.includes(":") && rest.length > 1))
          die(`usage: fleet jobs ${verb} <host:id> (or <host> <id>, or fleet://<host>/job/<id>); try fleet jobs ${verb} --help`);
        if (verb === "log") {
          // `jobs log --tail N` (also -n/--lines) is the guess agents make for a bounded log.
          const a = rest[0] ?? die("usage: fleet jobs log <host:id> [--tail N]");
          const { host, output } = flags["-n"] === undefined
            ? await jobLog(cfg, a, rest[1]) : await jobTail(cfg, a, rest[1], numFlag(flags, "-n", 40));
          if (json) console.log(JSON.stringify({ host, output }, null, 2));
          else process.stdout.write(output.endsWith("\n") || !output ? output : output + "\n");
          return 0;
        }
        if (verb === "tail") {
          const follow = flags["-f"] === true;
          if (follow && json) die("--json cannot be combined with --follow");
          const include = typeof flags["--include"] === "string" ? flags["--include"] : undefined;
          const exclude = typeof flags["--exclude"] === "string" ? flags["--exclude"] : undefined;
          if (follow && (include !== undefined || exclude !== undefined)) die("filters cannot be combined with --follow");
          const n = numFlag(flags, "-n", 40);
          const a = rest[0] ?? die("usage: fleet jobs tail <host:id> [-n N] [-f]");
          if (follow) return await jobFollow(cfg, a, rest[1], n);
          const result = await jobTail(cfg, a, rest[1], n, { include, exclude });
          if (!json && result.truncated) console.error("fleet: job output truncated at 65536 bytes");
          if (json) console.log(JSON.stringify(result, null, 2));
          else process.stdout.write(result.output.endsWith("\n") || !result.output ? result.output : result.output + "\n");
          return 0;
        }
        if (verb === "kill") {
          const r = await killJob(cfg, rest[0] ?? die("usage: fleet jobs kill <host:id>"), rest[1]);
          if (json) console.log(JSON.stringify(r, null, 2));
          else printResult(r);
          return r.ok ? 0 : 1;
        }
        if (verb === "rm") {
          const r = await removeJob(cfg, rest[0]!, rest[1]);
          if (json) console.log(JSON.stringify(r, null, 2));
          else printResult(r);
          return r.ok ? 0 : 1;
        }
        if (verb === "wait") {
          const until = typeof flags["--until"] === "string" ? flags["--until"] : undefined;
          const timeout = numFlag(flags, "--timeout", 0, 0) * 1000;
          const a = rest[0] ?? die("usage: fleet jobs wait <host:id> [--until regex] [--timeout S]");
          const label = until ? `match /${until}/` : "exit";
          const progress = process.stderr;
          const r = await waitJob(cfg, a, rest[1], {
            until, timeoutMs: timeout,
            onTick: progress.isTTY ? (s, ms) => progress.write(A.d(`\r◎ ${a} ${label}: ${s} ${Math.round(ms / 1000)}s   `)) : undefined,
          });
          if (progress.isTTY) progress.write("\r\x1b[K");
          // exit code is scriptable: matched → 0, timeout → 124 (timeout(1) convention),
          // exited → the job's own code (so `fleet jobs wait X && deploy` works).
          const exitCode = r.outcome === "matched" ? 0 : r.outcome === "timeout" ? 124 : (r.code ?? 1);
          if (json) { console.log(JSON.stringify(r, null, 2)); return exitCode; }
          const tag = r.outcome === "matched" ? A.g("● matched") : r.outcome === "exited"
            ? (r.code === 0 ? A.g("● exit 0") : A.r("● exit " + r.code)) : A.y("○ " + r.outcome);
          console.log(`${tag} ${A.b(r.host + ":" + r.id)} ${A.d(`(${Math.round(r.elapsedMs / 1000)}s)`)}  ${A.d(r.address)}`);
          if (r.detail) console.log(r.detail);
          return exitCode;
        }
      }
      if (verb === "prune") {
        rest.shift();
        if (rest.length > 1) die("usage: fleet jobs prune [<sel>] [--all] [--json]");
        const all = flags["--all"] === true;
        const out = await pruneJobs(cfg, await routeSelector(cfg, rest[0] ?? "all"), all);
        if (json) { console.log(JSON.stringify(out, null, 2)); return out.some((o) => o.error) ? 1 : 0; }
        for (const o of out) {
          if (o.error) console.log(`${A.r("✗")} ${A.b(o.host)} ${A.y("prune failed: " + o.error)}`);
          else console.log(`${A.d("⌫")} ${A.b(o.host)} ${A.d("pruned " + o.removed + " job(s)")}`);
        }
        return out.some((o) => o.error) ? 1 : 0;
      }
      // bare list (optional selector)
      if (verb === "list") rest.shift();
      if (rest.length > 1) die("usage: fleet jobs [list] [<sel>] [--json]");
      const listErrors: string[] = [];
      const rows = await listJobs(cfg, await routeSelector(cfg, rest[0] ?? "all"),
        (h, e) => listErrors.push(`${h}: ${e}`));
      for (const e of listErrors) console.error(`${A.r("✗")} ${A.y("jobs list failed on " + e)}`);
      if (json) { console.log(JSON.stringify(rows, null, 2)); return listErrors.length ? 1 : 0; }
      if (!rows.length) { console.log(A.d(listErrors.length ? "no jobs (some hosts failed)" : "no jobs")); return listErrors.length ? 1 : 0; }
      const dot = (s: JobRow["status"]) => s === "starting" ? A.y("○") : s === "running" ? A.g("●") : s === "exited" ? A.d("○") : A.r("✗");
      const ago = (t: number | null) => t == null ? "" : `${Math.max(0, Math.round((Date.now() / 1000 - t) / 60))}m`;
      for (const r of rows)
        console.log(`${dot(r.status)} ${A.b((r.host + ":" + r.id).padEnd(22))} ${A.d(r.status.padEnd(8))} ${A.d((r.status === "exited" ? "exit " + r.code : ago(r.started)).padEnd(8))} ${A.d("pid " + (r.pid ?? "—")).padEnd(14)} ${A.d(r.address)}  ${r.cmd}`);
      return listErrors.length ? 1 : 0;
    }

    case "cp": case "push": case "pull": {
      const parsed = parseFlags(rest, ["--json", "-r", "--recursive", "--resume"], []);
      rest = parsed.rest;
      const json = parsed.flags["--json"] === true;
      const recursive = parsed.flags["-r"] === true || parsed.flags["--recursive"] === true;
      const resume = parsed.flags["--resume"] === true;
      const usage = "usage: fleet cp [-r] [--resume] <local...> <sel>:<remote-dir>   |   fleet cp [-r] [--resume] <sel>:<remote...> <local-dir>";
      // Everything but the last token is a source; the last token is the destination.
      // With >1 source the destination must be a directory (scp enforces that).
      const dest = rest[rest.length - 1];
      const srcs = rest.slice(0, -1);
      if (!dest || !srcs.length) die(usage);
      const push = parseRemoteSpec(cfg, dest!);          // local → remote (destination is remote)
      const srcSpecs = srcs.map((s) => parseRemoteSpec(cfg, s));
      if (push) {
        if (srcSpecs.some(Boolean)) die("remote → remote copy is not supported (pull to a local file first)");
        const sel = await routeSelector(cfg, push.sel);
        // One meter per terminal: parallel copies to several hosts would overwrite each other's line.
        const progress = !json && !!process.stdout.isTTY && resolveHosts(cfg, sel).length === 1;
        const results = await pushFile(cfg, srcs, sel, push.path, recursive, { resume, progress });
        if (json) console.log(JSON.stringify(results, null, 2));
        else for (const r of results)
          console.log(`${r.ok ? A.g("●") : A.r("●")} ${A.b(r.host)} ${A.d(srcs.join(" ") + " → " + push.path)}${r.stderr ? "\n  " + A.d(r.stderr) : ""}`);
        return results.some((r) => !r.ok) ? 1 : 0;
      }
      if (srcSpecs.every(Boolean)) {
        const specs = srcSpecs as { sel: string; path: string }[];
        // One local destination means one source host — a mixed-selector pull would
        // race two hosts into the same directory with no way to tell them apart.
        if (new Set(specs.map((s) => s.sel)).size > 1)
          die(`fleet cp pulls from one host at a time (got ${[...new Set(specs.map((s) => s.sel))].join(", ")})`);
        const r = await pullFile(cfg, await routeSelector(cfg, specs[0]!.sel), specs.map((s) => s.path), dest!, recursive,
          { resume, progress: !json && !!process.stdout.isTTY });
        if (json) console.log(JSON.stringify(r, null, 2));
        else console.log(`${r.ok ? A.g("●") : A.r("●")} ${A.b(r.host)} ${A.d(specs.map((s) => s.path).join(" ") + " → " + dest)}${r.stderr ? "\n  " + A.d(r.stderr) : ""}`);
        return r.ok ? 0 : 1;
      }
      if (srcSpecs.some(Boolean)) die("mix of local and remote sources — every source must be on the same side");
      return die(usage);
    }

    case "diff": {
      // diff(1) exit codes: 0 identical, 1 different, 2 trouble — usage errors included.
      let flags: Record<string, string | true>, pos: string[];
      const usage = "usage: fleet diff [-U N] [--json] <A> <B>   (each side is <sel>:<path> or a local path)";
      const json = rest.includes("--json");
      const fail = (message: string) => {
        if (json) console.log(JSON.stringify({ ok: false, error: message }));
        else console.error(A.r("✗ " + message));
        return 2;
      };
      try { ({ flags, rest: pos } = parseFlags(rest, ["--json"], ["-U"])); }
      catch (e) { return fail(e instanceof Error ? e.message : String(e)); }
      if (pos.length !== 2) return fail(usage);
      const u = flags["-U"] === undefined ? 3 : Number(flags["-U"]);
      if (!Number.isSafeInteger(u) || u < 0) return fail(`-U needs an integer ≥ 0 (got '${flags["-U"]}')`);
      try {
        const sides = await Promise.all(pos.map(async (token) => {
          const spec = parseRemoteSpec(cfg, token);
          return spec ? { label: token, sel: await routeSelector(cfg, spec.sel), path: spec.path } : { label: token, path: token };
        }));
        const r = await diffFiles(cfg, sides[0]!, sides[1]!, u);
        if (json) console.log(JSON.stringify(r, null, 2));
        else for (const [k, line] of r.diff.split("\n").slice(0, -1).entries())
          console.log(k < 2 ? A.b(line) : line.startsWith("@@") ? A.c(line) : line.startsWith("-") ? A.r(line)
            : line.startsWith("+") ? A.g(line) : line.startsWith("\\") ? A.d(line) : line);
        return r.identical ? 0 : 1;
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }

    case "read": {
      // Like diff: --json failures emit {ok:false, error}; host messages never quote file content.
      let flags: Record<string, string | true>, pos: string[];
      const usage = "usage: fleet read [--lines N[-M]|N-] [--raw] [--sudo] [--wsl] [--json] <sel>:<path>";
      const json = rest.includes("--json");
      const fail = (message: string) => {
        if (json) console.log(JSON.stringify({ ok: false, error: message }));
        else console.error(A.r("✗ " + message));
        return 1;
      };
      try {
        ({ flags, rest: pos } = parseFlags(rest, ["--json", "--raw", "--wsl", "--sudo"], ["--lines"]));
        const raw = flags["--raw"] === true;
        if (raw && flags["--json"] === true) return fail("choose either --raw or --json");
        if (pos.length !== 1) return fail(usage);
        const spec = parseRemoteSpec(cfg, pos[0]!);
        if (!spec) return fail(`fleet read needs a <sel>:<path> target (got '${pos[0]}')`);
        const range = flags["--lines"] === undefined ? {} : parseLineRange(flags["--lines"] as string, "--lines", true);
        const r = await readRemoteText(cfg, await routeSelector(cfg, spec.sel), spec.path,
          { ...range, wsl: flags["--wsl"] === true, sudo: flags["--sudo"] === true, ...(raw ? { maxLines: Infinity } : {}) });
        if (json) { console.log(JSON.stringify(r, null, 2)); return 0; }
        if (raw) { process.stdout.write(r.text); return 0; }
        const [head, ...rows] = formatRead(r).split("\n");
        console.log(A.b(head!));
        for (const row of rows)
          console.log(row.startsWith("… ") ? A.d(row) : row.replace(/^( *\d+)\t/, (_, n: string) => A.d(n) + "\t"));
        return 0;
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }

    case "edit": {
      // Unlike exec there is no free-form remote command here, so flags are safe
      // to accept anywhere — `fleet edit host:/path --old X --new Y` reads best.
      const { flags, rest: pos } = parseFlags(rest,
        ["--json", "--wsl", "--all", "--dry-run", "--sudo", "--escapes"],
        ["--old", "--new", "--old-file", "--new-file", "--edits", "--anchor", "--lines"], false, ["--new"], ["--old", "--new"]);
      const json = flags["--json"] === true;
      const wsl = flags["--wsl"] === true;
      const all = flags["--all"] === true;
      const dryRun = flags["--dry-run"] === true;
      const sudo = flags["--sudo"] === true;
      const anchor = flags["--anchor"] as string | undefined;
      // Multi-line text is easiest from a file or stdin: the shell never gets a
      // chance to keep `\n` literal. --old/--new stay byte-exact (JSON values hold
      // a literal `\n`) unless --escapes asks for \n, \t and \\ to be interpreted.
      const unescape = flags["--escapes"] === true
        ? (s: string) => s.replace(/\\([nt\\])/g, (_, c: string) => c === "n" ? "\n" : c === "t" ? "\t" : "\\")
        : (s: string) => s;
      const fromFile = async (flag: "--old-file" | "--new-file", inline: "--old" | "--new") => {
        const src = flags[flag] as string | undefined;
        if (src === undefined) {
          const text = flags[inline] as string | undefined;
          return text === undefined ? undefined : unescape(text);
        }
        return src === "-" ? await Bun.stdin.text() : await readFile(src, "utf8");
      };
      const usage = "usage: fleet edit [--anchor A] [--all] [--dry-run] [--sudo] [--wsl] [--json] [--escapes] <sel>:<path> --old <str>|--old-file <file|-> [--new <str>|--new-file <file|->]\n"
        + "       fleet edit --anchor A [--dry-run] [--sudo] [--wsl] [--json] [--escapes] <sel>:<path> --lines N[-M] [--new <str>|--new-file <file|->]\n"
        + "       fleet edit [--anchor A] [--dry-run] [--sudo] [--wsl] [--json] <sel>:<path> --edits <file|->";
      const [target] = pos;
      if (!target || pos.length !== 1) die(usage);
      for (const [inline, file] of [["--old", "--old-file"], ["--new", "--new-file"]] as const)
        if (flags[inline] !== undefined && flags[file] !== undefined)
          die(`fleet edit: pass ${inline} or ${file}, not both`);
      let edits: EditSpec[] | LineEdit[];
      if (flags["--edits"] !== undefined) {
        const clash = ["--old", "--new", "--old-file", "--new-file", "--all", "--lines"].filter((f) => flags[f] !== undefined);
        if (clash.length) die(`fleet edit: --edits replaces ${clash.join(", ")}; put old, new and all (or lines and new) inside each edit`);
        if (flags["--escapes"]) die("fleet edit: --escapes applies to --old/--new; JSON strings in --edits already decode \\n");
        const src = flags["--edits"] as string;
        edits = parseEditList(src === "-" ? await Bun.stdin.text() : await readFile(src, "utf8"), src === "-" ? "stdin" : src);
      } else if (flags["--lines"] !== undefined) {
        const clash = ["--old", "--old-file", "--all"].filter((f) => flags[f] !== undefined);
        if (clash.length) die(`fleet edit: --lines replaces whole lines and cannot be combined with ${clash.join(", ")}`);
        let range: { from: number; to?: number };
        try { range = parseLineRange(flags["--lines"] as string, "--lines"); }
        catch (e) { die((e as Error).message); }
        edits = [{ from: range.from, to: range.to!, new: (await fromFile("--new-file", "--new")) ?? "" }];
      } else {
        if (flags["--old-file"] === "-" && flags["--new-file"] === "-") die("fleet edit: only one of --old-file/--new-file can read stdin");
        const old = await fromFile("--old-file", "--old");
        if (old === undefined) die(usage);
        if (!old) die("fleet edit: --old cannot be empty");
        edits = [{ old: old!, new: (await fromFile("--new-file", "--new")) ?? "", all }];
      }
      const spec = parseRemoteSpec(cfg, target!);
      if (!spec) die(`fleet edit needs a <sel>:<path> target (got '${target}')`);
      const results = await editRemoteFile(
        cfg, await routeSelector(cfg, spec!.sel), spec!.path, edits, { wsl, dryRun, sudo, anchor });
      if (json) { console.log(JSON.stringify(results, null, 2)); return results.some((r) => !r.ok) ? 1 : 0; }
      for (const r of results) {
        if (!r.ok) { console.log(`${A.r("●")} ${A.b(r.host)} ${A.d(r.path)}  ${A.y(r.error ?? "edit failed")}`); continue; }
        const what = `${r.replacements} replacement${r.replacements === 1 ? "" : "s"}`
          + (r.lineEndings ? A.d(` · newlines written as ${r.lineEndings.toUpperCase()} to match the file`) : "")
          + (r.anchor ? A.d(` · anchor ${r.anchor}`) : "")
          + (dryRun ? A.y(" (dry run — nothing written)") : "");
        console.log(`${A.g("●")} ${A.b(r.host)} ${A.d(r.path)}  ${what}`);
        // always show what landed: a remote edit is the case you can least easily eyeball afterwards
        for (const line of r.diff.split("\n").filter(Boolean))
          console.log("  " + (line.startsWith("-") ? A.r(line) : line.startsWith("+") ? A.g(line) : A.d(line)));
      }
      return results.some((r) => !r.ok) ? 1 : 0;
    }

    case "write": {
      const { flags, rest: pos } = parseFlags(rest,
        ["--json", "--wsl", "--sudo"], ["--anchor", "--content", "--content-file"], false, ["--content"], ["--content"]);
      const usage = "usage: fleet write [--anchor A] [--sudo] [--wsl] [--json] <sel>:<path> --content <str>|--content-file <file|->";
      const [target] = pos;
      if (!target || pos.length !== 1) die(usage);
      if ((flags["--content"] === undefined) === (flags["--content-file"] === undefined))
        die("fleet write: pass exactly one of --content or --content-file");
      const src = flags["--content-file"] as string | undefined;
      const text = src === undefined ? flags["--content"] as string : src === "-" ? await Bun.stdin.text() : await readFile(src, "utf8");
      const spec = parseRemoteSpec(cfg, target!);
      if (!spec) die(`fleet write needs a <sel>:<path> target (got '${target}')`);
      const results = await writeRemoteText(cfg, await routeSelector(cfg, spec!.sel), spec!.path, text, {
        anchor: flags["--anchor"] as string | undefined, wsl: flags["--wsl"] === true, sudo: flags["--sudo"] === true,
      });
      if (flags["--json"] === true) { console.log(JSON.stringify(results, null, 2)); return results.some((r) => !r.ok) ? 1 : 0; }
      for (const r of results) {
        if (!r.ok) { console.log(`${A.r("●")} ${A.b(r.host)} ${A.d(r.path)}  ${A.y(r.error ?? "write failed")}`); continue; }
        const what = `${r.created ? "created" : r.diff ? "replaced" : "unchanged"} · ${r.bytes} bytes`
          + (r.lineEndings ? A.d(` · newlines written as ${r.lineEndings.toUpperCase()} to match the file`) : "")
          + A.d(` · anchor ${r.anchor}`);
        console.log(`${A.g("●")} ${A.b(r.host)} ${A.d(r.path)}  ${what}`);
        for (const line of r.diff.split("\n").filter(Boolean))
          console.log("  " + (line.startsWith("-") ? A.r(line) : line.startsWith("+") ? A.g(line) : A.d(line)));
      }
      return results.some((r) => !r.ok) ? 1 : 0;
    }

    case "restart": {
      const { flags, rest: pos } = parseFlags(rest, ["--json"], ["--unit", "--type"]);
      const [sel, alias] = pos;
      const target = serviceTarget(alias, flags["--unit"] as string | undefined, flags["--type"] as string | undefined);
      if (!sel || pos.length > 2) die("usage: fleet restart <sel> <service> | <sel> --unit NAME --type TYPE [--json]");
      const actions = await restartService(cfg, await routeSelector(cfg, sel), target);
      if (flags["--json"]) console.log(JSON.stringify(actions, null, 2));
      else for (const a of actions) {
        console.log(A.d(`↻ ${a.host} :: ${a.service} (${a.type})`));
        printResult(a.result);
      }
      return actions.some((a) => !a.result.ok) ? 1 : 0;
    }

    case "reboot": {
      const { flags, rest: pos } = parseFlags(rest, ["--yes", "-y", "--wait"], ["--timeout"]);
      const yes = flags["--yes"] === true || flags["-y"] === true;
      const wait = flags["--wait"] === true;
      const timeout = numFlag(flags, "--timeout", 300);
      if (flags["--timeout"] !== undefined && !wait) die("--timeout requires --wait");
      const [sel] = pos;
      if (!sel || pos.length !== 1) die("usage: fleet reboot <sel> [--yes] [--wait [--timeout S]]");
      if (!yes && !process.stdin.isTTY) die("reboot requires --yes non-interactively");
      const routed = await routeSelector(cfg, sel);
      const targets = resolveHosts(cfg, routed);
      assertFeature(targets, "power", cfg);   // refuse before asking
      const hosts = targets.map((h) => h.name);
      if (!await confirm(`reboot ${A.b(hosts.join(", "))} (this drops the connection)`, yes)) return 1;
      const actions = await rebootHosts(cfg, routed, { wait, ...(wait ? { timeoutMs: timeout * 1000 } : {}) });
      for (const a of actions) {
        const detail = a.lifecycle ? a.lifecycle.phase : a.result.ok ? "rebooting" : "exit " + a.result.code;
        console.log(`${a.result.ok ? A.g("↻") : A.r("✗")} ${A.b(a.host)} ${A.d("· " + a.os + " · " + detail)}${a.result.stderr ? "\n  " + A.d(a.result.stderr) : ""}`);
      }
      return actions.some((a) => !a.result.ok) ? 1 : 0;
    }

    case "bios": {
      const { flags, rest: pos } = parseFlags(rest, ["--yes", "-y"], []);
      const yes = flags["--yes"] === true || flags["-y"] === true;
      const [sel] = pos;
      if (!sel || pos.length !== 1) die("usage: fleet bios <sel> [--yes]");
      const routed = await routeSelector(cfg, sel!);
      const targets = resolveHosts(cfg, routed);
      assertFeature(targets, "power", cfg);   // refuse before asking
      const hosts = targets.map((h) => h.name);
      if (!await confirm(`reboot ${hosts.join(", ")} into BIOS/UEFI setup (drops the connection)`, yes)) return 1;
      const actions = await firmwareRebootHosts(cfg, routed);
      for (const a of actions)
        console.log(`${a.result.ok ? A.g("↻") : A.r("✗")} ${A.b(a.host)} ${A.d("· " + a.os + (a.result.ok ? " · entering firmware" : " · " + (a.result.stderr || "exit " + a.result.code)))}`);
      return actions.some((a) => !a.result.ok) ? 1 : 0;
    }

    case "logs": {
      const { flags, rest: pos } = parseFlags(rest, ["--json", "--raw", "-f", "--follow"], ["-n", "--unit", "--type"]);
      if (flags["--json"] && flags["--raw"]) die("choose either --raw or --json");
      if (flags["-f"] && flags["--follow"]) die("duplicate option: -f and --follow");
      const follow = flags["-f"] === true || flags["--follow"] === true;
      if (follow && flags["--json"]) die("--json cannot be combined with --follow");
      const n = numFlag(flags, "-n", 30);
      const [sel, alias] = pos;
      const target = serviceTarget(alias, flags["--unit"] as string | undefined, flags["--type"] as string | undefined);
      if (!sel || pos.length > 2) die("usage: fleet logs <sel> <service> | <sel> --unit NAME --type TYPE [-n N] [-f] [--raw | --json]");
      if (follow) {
        const { host, cmd } = serviceLogsFollow(cfg, await routeSelector(cfg, sel), target, n);
        return await execStream(host, cmd);
      }
      const actions = await serviceLogs(cfg, await routeSelector(cfg, sel), target, n);
      if (flags["--json"]) console.log(JSON.stringify(actions, null, 2));
      else if (flags["--raw"]) actions.forEach((a) => printRaw(a.result));
      else for (const a of actions) {
        if (actions.length > 1) console.log(A.d(`— ${a.host} :: ${a.service}`));
        printResult(a.result);
      }
      return actions.some((a) => !a.result.ok) ? 1 : 0;
    }

    case "svc": case "service": {
      const { flags, rest: pos } = parseFlags(rest, ["--json"], ["--unit", "--type"]);
      const json = flags["--json"] === true;
      const explicit = flags["--unit"] !== undefined || flags["--type"] !== undefined;
      const target = serviceTarget(explicit ? undefined : pos[0], flags["--unit"] as string | undefined, flags["--type"] as string | undefined);
      const sel = (explicit ? pos[0] : pos[1]) ?? "all";
      if (pos.length > (explicit ? 1 : 2)) die("choose either a service alias or an explicit unit");
      const rows = await svcStatus(cfg, await routeSelector(cfg, sel), target);
      if (json) { console.log(JSON.stringify(rows, null, 2)); return rows.some((r) => !r.up) ? 1 : 0; }
      for (const r of rows)
        console.log(`${r.up ? A.g("●") : A.r("○")} ${A.b(r.host.padEnd(10))} ${A.d(r.service.padEnd(16))} ${r.up ? A.g(r.detail) : A.y(r.detail)} ${A.d("(" + r.type + ")")}`);
      return rows.some((r) => !r.up) ? 1 : 0;
    }

    case "gpu": {
      const { flags, rest: pos } = parseFlags(rest, ["--json"], []);
      if (pos.length) die("usage: fleet gpu [--json]");
      const json = flags["--json"] === true;
      const rows = await gpuRows(cfg);
      if (!rows.length) die("no GPUs reported by the dashboard");
      if (json) { console.log(JSON.stringify(rows, null, 2)); return 0; }
      for (const r of rows)
        console.log(`${A.b(r.host.padEnd(9))} ${A.c(r.gpu.padEnd(22))} ${A.d("util")} ${heat(r.util, (((r.util ?? 0) | 0) + "%").padEnd(5))} ${A.d("free")} ${A.g((r.free_gb?.toFixed(1) ?? "—") + "g").padEnd(16)} ${A.d("temp")} ${((r.temp ?? 0) | 0)}°c   ${r.model ? A.y(r.model) : A.d("idle")}`);
      return 0;
    }

    case "disk": {
      const { flags, rest: pos } = parseFlags(rest, ["--json"], []);
      if (pos.length > 1) die("usage: fleet disk [<sel>] [--json]");
      const json = flags["--json"] === true;
      const sel = pos[0] ?? "all";
      const { rows, failed } = await diskRows(cfg, await routeSelector(cfg, sel));
      for (const f of failed) console.error(`${A.r("✗")} ${A.b(f.host)}: ${f.reason}`);
      // A named selector fails on any missing host; the implicit `all` only when nothing answered.
      const status = failed.length && (pos[0] !== undefined || !rows.length) ? 1 : 0;
      if (json) { console.log(JSON.stringify(rows, null, 2)); return status; }
      if (!rows.length) return 1;
      const w = Math.max(...rows.map((r) => r.mount.length));
      let last = "";
      for (const r of rows) {
        const head = r.host === last ? " ".repeat(9) : A.b(r.host.padEnd(9));
        last = r.host;
        const bar = heat(r.pct, (r.pct.toFixed(0) + "%").padStart(4));
        const size = A.d(`${r.free_gb.toFixed(1)}g free of ${r.total_gb.toFixed(0)}g`);
        console.log(`${head} ${A.c(r.mount.padEnd(w))} ${bar} used  ${size}${r.label ? "  " + A.d(r.label) : ""}`);
      }
      return status;
    }

    case "du": {
      const usage = "usage: fleet du <sel>:<dir> [-n N] [--timeout S] [--json]";
      const { flags, rest: pos } = parseFlags(rest, ["--json"], ["-n", "--timeout"]);
      if (pos.length !== 1) die(usage);
      const json = flags["--json"] === true;
      let limit = 15;
      try { if (flags["-n"] !== undefined) limit = duLimit(flags["-n"] === true ? NaN : Number(flags["-n"])); }
      catch (e) { die((e as Error).message); }
      const timeoutMs = flags["--timeout"] === undefined ? undefined : numFlag(flags, "--timeout", 0, 0) * 1000;
      const spec = parseRemoteSpec(cfg, pos[0]!);
      if (!spec) die(`fleet du needs a <sel>:<dir> target (got '${pos[0]}')\n${usage}`);
      const results = await duRows(cfg, await routeSelector(cfg, spec!.sel), spec!.path, { limit, timeoutMs });
      if (json) { console.log(JSON.stringify(results, null, 2)); return results.some((r) => !r.ok) ? 1 : 0; }
      for (const r of results) renderDu(r);
      return results.some((r) => !r.ok) ? 1 : 0;
    }

    case "which": {
      const { flags, rest: pos } = parseFlags(rest, ["--json", "--version"], []);
      if (pos.length < 1 || pos.length > 2) die("usage: fleet which <cmd> [<sel>] [--version] [--json]");
      const [name, given] = pos as [string, string | undefined];
      try { assertProgramName(name); } catch (e) { die((e as Error).message); }
      const json = flags["--json"] === true;
      const version = flags["--version"] === true;
      const { rows, skipped } = await whichRows(cfg, given ? await routeSelector(cfg, given) : "all", name,
        { version, reachableOnly: !given });
      if (skipped.length) console.error(A.d(`skipped unreachable: ${skipped.join(", ")}`));
      const status = !rows.length || rows.some((r) => !r.ok) || !rows.some((r) => r.path) ? 1 : 0;
      if (json) { console.log(JSON.stringify(rows, null, 2)); return status; }
      if (!rows.length) die(`no reachable hosts for ${given ?? "all"}`);
      const cell = (r: WhichRow) => !r.ok ? `error: ${r.error}` : r.path === null ? "missing"
        : r.kind && r.kind !== "file" ? `${r.path} (${r.kind})` : r.path;
      const hw = Math.max(4, ...rows.map((r) => r.host.length));
      const pw = Math.max(4, ...rows.map((r) => cell(r).length));
      console.log(A.d(`${"host".padEnd(hw)}  ${version ? "path".padEnd(pw) + "  version" : "path"}`));
      for (const r of rows) {
        const text = cell(r);
        const shown = !r.ok ? A.r(text) : r.path === null ? A.y(text) : A.c(text);
        const ver = !version || !r.ok || r.path === null ? ""
          : "  " + " ".repeat(pw - text.length) + (r.version ?? A.d(r.version_timeout ? "timed out" : "—"));
        console.log(`${A.b(r.host.padEnd(hw))}  ${shown}${ver}`);
      }
      return status;
    }

    case "ps": {
      // FILTER always ignores case; -i/--ignore-case is accepted for grep/pgrep habits.
      const { flags, rest: pos } = parseFlags(rest, ["--json", "-i", "--ignore-case", "--full", "--cmdline"], ["--sort", "-n"]);
      if (pos.length < 1 || pos.length > 2) die("usage: fleet ps <sel> [FILTER] [--sort cpu|mem] [-n N] [--full] [--json]  (FILTER already ignores case)");
      const [sel, filter] = pos as [string, string | undefined];
      const sort = flags["--sort"] as "cpu" | "mem" | undefined;
      const n = flags["-n"] === undefined ? (filter ? undefined : 20) : Number(flags["-n"]);
      const full = flags["--full"] === true || flags["--cmdline"] === true;
      const lists = await processList(cfg, await routeSelector(cfg, sel), { filter, sort, limit: n });
      if (flags["--json"] === true) { console.log(JSON.stringify(lists, null, 2)); return lists.some((l) => !l.ok) ? 1 : 0; }
      for (const l of lists) {
        if (!l.ok) { console.log(`${A.r("✗")} ${A.b(l.host)} ${A.d(l.error ?? "")}`); continue; }
        console.log(`${A.b(l.host)} ${A.d(`· ${l.rows.length} process${l.rows.length === 1 ? "" : "es"}`)}`);
        for (const r of l.rows) {
          const cpu = r.cpu === null ? "   —" : r.cpu.toFixed(1).padStart(5);
          const mem = r.mem_mb >= 1024 ? `${(r.mem_mb / 1024).toFixed(1)}g` : `${Math.round(r.mem_mb)}m`;
          const tags = [r.job ? A.c(`job:${r.job}`) : "", r.protected ? A.y("protected") : "",
            r.session === 0 ? A.d("session 0") : ""].filter(Boolean).join(" ");
          const cmd = full ? r.cmd : r.cmd.slice(0, 90);
          console.log(`  ${String(r.pid).padStart(7)} ${A.b(r.name.slice(0, 22).padEnd(22))} ${heat(r.cpu ?? 0, cpu + "%")} ${mem.padStart(6)} ${A.d(ageText(r.age_s).padStart(5))} ${A.d((r.user ?? "").slice(0, 10).padEnd(10))} ${tags ? tags + " " : ""}${A.d(cmd)}`);
        }
      }
      return lists.some((l) => !l.ok) ? 1 : 0;
    }

    case "ports": {
      const { flags, rest: pos } = parseFlags(rest, ["--json", "--udp"], []);
      if (pos.length < 1 || pos.length > 2) die("usage: fleet ports <sel> [FILTER] [--udp] [--json]");
      const [sel, filter] = pos as [string, string | undefined];
      if (filter !== undefined && !filter.trim()) die("fleet ports: FILTER must be a port number or a process name");
      const lists = await portList(cfg, await routeSelector(cfg, sel), { filter, udp: flags["--udp"] === true });
      if (flags["--json"] === true) { console.log(JSON.stringify(lists, null, 2)); return lists.some((l) => !l.ok) ? 1 : 0; }
      const proto = flags["--udp"] === true ? "udp" : "tcp";
      for (const l of lists) {
        if (!l.ok) { console.log(`${A.r("✗")} ${A.b(l.host)} ${A.d(l.error ?? "")}`); continue; }
        console.log(`${A.b(l.host)} ${A.d(`· ${l.rows.length} ${proto} port${l.rows.length === 1 ? "" : "s"}`)}`);
        const w = Math.max(4, ...l.rows.map((r) => r.addr.length));
        for (const r of l.rows) {
          const pid = r.pid === null ? "—" : String(r.pid);
          console.log(`  ${A.c(String(r.port).padStart(5))} ${r.addr.padEnd(w)} ${pid.padStart(7)} ${r.name === null ? A.d("— (owner hidden; needs root)") : A.b(r.name)}`);
        }
      }
      return lists.some((l) => !l.ok) ? 1 : 0;
    }

    case "paths": {
      const { flags, rest: pos } = parseFlags(rest, ["--json", "--no-ping"], ["--timeout"]);
      if (pos.length) die("usage: fleet paths [--no-ping] [--timeout S] [--json]");
      const timeoutS = numFlag(flags, "--timeout", 3);
      let report;
      try { report = await tailscalePaths(cfg, { ping: flags["--no-ping"] !== true, timeoutS }); }
      catch (e) { die((e as Error).message); }
      const status = report.rows.some((r) => r.flag) ? 1 : 0;
      if (flags["--json"] === true) { console.log(JSON.stringify(report, null, 2)); return status; }
      const { self, rows } = report;
      console.log(`${A.b(self.name)} ${A.d(`· router WAN ${report.router_wan.join(", ") || "—"} · public ${report.public_ip.join(", ") || "—"} · ${rows.length} online, ${report.offline} offline`)}`);
      const paint: Record<PathKind, (s: string) => string> = { lan: A.g, hairpin: A.y, public: A.c, derp: A.r, "peer-relay": A.r, unknown: A.d };
      const cells = rows.map((r) => [r.name, r.fleet.join(",") || "—", r.os, r.kind, r.via || r.error || "—",
        r.latency_ms === undefined ? "—" : `${Math.round(r.latency_ms)}ms`, r.source === "none" ? "—" : r.source]);
      const head = ["peer", "fleet", "os", "path", "via", "rtt", "from"];
      const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i]!.length)));
      console.log(A.d(head.map((h, i) => h.padEnd(w[i]!)).join("  ").trimEnd()));
      rows.forEach((r, n) => {
        const c = cells[n]!.map((s, i) => s.padEnd(w[i]!));
        const from = r.flag ? c[6]! : c[6]!.trimEnd();
        console.log([A.b(c[0]!), A.d(c[1]!), c[2], paint[r.kind](c[3]!), r.error && !r.via ? A.d(c[4]!) : c[4], A.d(c[5]!), A.d(from)].join("  ")
          + (r.flag ? "  " + A.y(`▲ ${r.flag}`) : ""));
      });
      if (report.hint) console.log(A.y("▲ ") + report.hint);
      return status;
    }

    case "kill": {
      const { flags, rest: pos } = parseFlags(rest,
        ["--tree", "--force", "--all", "--system", "--dry-run", "--sudo", "--yes", "-y", "--json"], ["--grace"]);
      if (pos.length !== 2) die("usage: fleet kill <sel> <PID[,PID…]|NAME> [--tree] [--force] [--all] [--system] [--grace S] [--dry-run] [--sudo] [--yes] [--json]");
      const [sel, spec] = pos as [string, string];
      const json = flags["--json"] === true;
      const opts = { tree: flags["--tree"] === true, force: flags["--force"] === true, all: flags["--all"] === true,
        system: flags["--system"] === true, graceS: flags["--grace"] === undefined ? undefined : Number(flags["--grace"]) };
      const routed = await routeSelector(cfg, sel);
      const wrap = flags["--sudo"] === true ? (h: Host, cmd: string) => sudoWrap(h, cmd, false) : undefined;
      // Plan first, show it, confirm, then kill exactly the planned pids.
      const plans = await processKill(cfg, routed, spec, { ...opts, dryRun: true });
      if (flags["--dry-run"] === true || plans.every((p) => !p.ok)) {
        if (json) console.log(JSON.stringify(plans, null, 2));
        else for (const p of plans) renderKill(p);
        return plans.some((p) => !p.ok) ? 1 : 0;
      }
      const foreign = plans.flatMap((p) => p.targets.filter((t) => !t.job));
      if (!json) for (const p of plans) renderKill(p);
      if (foreign.length && !await confirm(`kill ${foreign.length} process${foreign.length === 1 ? "" : "es"} no fleet job started`,
        flags["--yes"] === true || flags["-y"] === true)) return 1;
      const results = await Promise.all(plans.map(async (p) => {
        if (!p.ok) return p;
        const [r] = await processKill(cfg, p.host, p.targets.map((t) => t.pid).join(","), { ...opts, tree: false, all: true }, { wrap });
        return r!;
      }));
      if (json) console.log(JSON.stringify(results, null, 2));
      else for (const r of results) renderKill(r);
      return results.some((r) => !r.ok) ? 1 : 0;
    }

    case "status": {
      const { flags, rest: pos } = parseFlags(rest, ["--json"], []);
      if (pos.length > 1) die("usage: fleet status [<host>] [--json]");
      const json = flags["--json"] === true;
      const filter = pos[0];
      if (json) {
        // preserve the old `--json` shape: the full raw dashboard payload
        console.log(JSON.stringify(await fetchDashboard(cfg), null, 2));
        return 0;
      }
      const { nodes, uptime } = await hostStatus(cfg, filter);
      for (const [k, n] of Object.entries<any>(nodes)) {
        const mem = n.mem ?? {}, disk = (n.disks ?? [])[0] ?? {}, gpu = (n.gpu ?? [])[0];
        const g = gpu ? `  ${A.d("gpu")} ${heat(gpu.util, (gpu.util | 0) + "%")} ${(gpu.temp | 0)}°c` : "";
        console.log(`${n.stale ? A.y("●") : A.g("●")} ${A.b(k.padEnd(9))} ${A.d("cpu")} ${heat(n.cpu_pct, ((n.cpu_pct ?? "—") + "%").padEnd(5))} ${A.d("mem")} ${heat(mem.pct, ((mem.pct ?? "—") + "%").padEnd(5))} ${A.d("disk")} ${heat(disk.pct, ((disk.pct ?? "—") + "%").padEnd(5))}${g}`);
      }
      for (const e of uptime) {
        const up = e.code && e.code < 400;
        console.log(`${up ? A.g("●") : A.r("○")} ${A.b(e.label.padEnd(16))} ${A.d((e.ms ?? "—") + "ms")} ${A.d("code " + (e.code ?? "down"))}`);
      }
      return 0;
    }

    case "top": {
      const { rest: pos } = parseFlags(rest, [], []);
      const [sel] = pos;
      if (!sel || pos.length !== 1) die("usage: fleet top <host>");
      const host = resolveHosts(cfg, await routeSelector(cfg, sel))[0]!.name;
      return await topLoop(cfg, host);
    }

    case "webcam": {
      const { flags, rest: pos0 } = parseFlags(
        rest,
        ["--list", "--json", "--stream", "--live", "--window", "-W"],
        ["--device", "--out", "--fps", "--width", "--for", "--vo"],
      );
      const pos = [...pos0];
      let verbStream = false;
      if (pos.length === 2 && (pos[0] === "stream" || pos[0] === "live")) { pos.shift(); verbStream = true; }
      else if (pos.length === 2 && (pos[1] === "stream" || pos[1] === "live")) { pos.pop(); verbStream = true; }
      const usage = "usage: fleet webcam <host|local> [--device DEVICE] [--out photo.png] [--list] [--json]\n"
        + "       fleet webcam <host|local> --stream [--device DEVICE] [--fps N] [--width PX] [--for S] [--vo kitty|text] [--window|-W]";
      if (pos.length !== 1) die(usage);
      const streaming = flags["--stream"] === true || flags["--live"] === true || verbStream;
      const windowMode = flags["--window"] === true || flags["-W"] === true;
      const hasStreamOpts = Boolean(flags["--fps"] || flags["--width"] || flags["--for"] || flags["--vo"] || windowMode);
      if (flags["--list"] && (flags["--device"] || flags["--out"] || streaming || hasStreamOpts))
        die("--list cannot be combined with --device, --out, or stream options");
      if (streaming && (flags["--out"] || flags["--json"]))
        die("--stream cannot be combined with --out or --json");
      if (!streaming && hasStreamOpts)
        die("each of --fps, --width, --for, --vo, and --window requires --stream");
      const fps = flags["--fps"] !== undefined ? numFlag(flags, "--fps", 15, 1) : undefined;
      const width = flags["--width"] !== undefined ? numFlag(flags, "--width", 640, 16) : undefined;
      const durationS = flags["--for"] !== undefined ? numFlag(flags, "--for", 10, 1) : undefined;
      validateWebcamStreamOptions({ fps, width, durationS });
      const vo = streaming ? detectWebcamVo({ vo: flags["--vo"] as string | undefined, window: windowMode }) : undefined;
      if (streaming && vo !== "window" && !process.stdout.isTTY && !flags["--vo"] && !process.env.FLEET_WEBCAM_VO)
        die("webcam --stream requires a terminal (or pass --window)");
      if (flags["--out"] && !(flags["--out"] as string).toLowerCase().endsWith(".png")) die("webcam --out requires a PNG file");
      const sel = pos[0]!;
      const routed = sel === "local" ? sel : await routeSelector(cfg, sel);
      if (streaming) {
        const prepared = await prepareWebcamStream(cfg, routed, {
          device: flags["--device"] as string | undefined,
          fps, width, durationS, vo, window: windowMode, viewport: currentViewport(),
        });
        await runWebcamStream(prepared.meta, prepared.startProducer);
        return 0;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const r = await captureWebcam(cfg, routed, flags["--out"] as string ?? `webcam-${stamp}.png`,
        { device: flags["--device"] as string | undefined, list: flags["--list"] === true });
      if (flags["--json"]) console.log(JSON.stringify(r));
      else if (flags["--list"]) {
        for (const camera of r.cameras) console.log(`${camera.device}\t${camera.name}`);
        if (!r.cameras.length) console.log("No cameras found");
      } else console.log(`${r.host} → ${r.localPath}`);
      return 0;
    }

    case "shot": case "screenshot": {
      const { flags, rest: pos } = parseFlags(rest, ["--no-open", "--grid", "--list", "--json", "--wake"], ["--grid-step", "--out", "-o", "--output", "--monitor", "--region"]);
      const noOpen = flags["--no-open"] === true;
      const grid = flags["--grid"] === true;
      const gridStepFlag = numFlag(flags, "--grid-step", 0);   // 0: absent; a given value is ≥ 1
      if (flags["--out"] !== undefined && flags["-o"] !== undefined) die("-o is another name for --out; pass one");
      const out = (flags["--out"] ?? flags["-o"]) as string | undefined;
      if (flags["--output"] !== undefined && flags["--monitor"] !== undefined) die("--monitor is another name for --output; pass one");
      const output = (flags["--output"] ?? flags["--monitor"]) as string | undefined;
      const region = flags["--region"] as string | undefined;
      const [sel] = pos;
      if (!sel || pos.length !== 1)
        die("usage: fleet shot <host> [--output NAME|main|focused|N] [--region top-right|…|X,Y,W,H] [--wake] [--out|-o file.png] [--grid [--grid-step N]] [--no-open]\n       fleet shot <host> --list [--json]");
      const routed = await routeSelector(cfg, sel);
      const host = resolveHosts(cfg, routed)[0]!;
      assertFeature([host], "shot", cfg);
      if (flags["--list"] === true) {
        const l = await listMonitors(cfg, routed);
        if (flags["--json"] === true) { console.log(JSON.stringify(l, null, 2)); return 0; }
        console.log(`${A.b(l.host)} ${A.d(`monitors from ${l.source}`)}`);
        l.monitors.forEach((m, i) => console.log(`  ${A.d(String(i + 1).padStart(2))} ${A.b(m.name.padEnd(10))} `
          + `${m.width}x${m.height}@${m.x},${m.y} ${A.d(`scale ${m.scale}`)}`
          + `${m.name === l.main ? A.g(" main") : ""}${m.focused ? A.c(" focused") : ""}${m.on === false ? A.y(" off") : ""}`
          + `${m.description ? A.d("  " + m.description) : ""}`));
        return 0;
      }
      const gridStep = gridStepFlag || (captureSetting(host, "gridStep") ?? 100);
      const shown = [output ?? captureSetting(host, "output"), region ?? captureSetting(host, "region")];
      const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const local = out ?? `${host.name}-${ts}.${await preferredImageExt(host)}`;
      process.stdout.write(A.d(`◎ capturing ${host.name}${shown[0] || shown[1] ? ` (${[shown[0] ?? "main", shown[1]].filter(Boolean).join(", ")})` : ""} …\r`));
      const r = await captureScreenshot(cfg, routed, local, {}, { output, region, wake: flags["--wake"] === true });
      if (grid && !await overlayGrid(r.localPath, gridStep)) console.error(A.y("grid overlay skipped (need python3 + Pillow)"));
      console.log(`${A.g("●")} ${A.b(r.host)} ${A.d("→")} ${r.localPath}${grid ? A.d(" (grid)") : ""}`);
      if (!noOpen && process.platform === "darwin")
        Bun.spawn(["open", r.localPath], { stdout: "ignore", stderr: "ignore" });
      return 0;
    }

    case "remote": {
      const { flags, rest: pos } = parseFlags(remoteListenDefault(rest), ["--no-open", "--view-only", "--json"], ["--listen", "--port"]);
      const usage = "usage: fleet remote <host> [--view-only] [--listen [ADDR]] [--port N] [--no-open]\n       fleet remote <host> install|stop [--json]";
      const [sel, action, ...extra] = pos;
      if (!sel || extra.length || (action !== undefined && action !== "install" && action !== "stop")) die(usage);
      const viewOnly = flags["--view-only"] === true;
      const json = flags["--json"] === true;
      const listen = flags["--listen"] as string | undefined;
      const port = flags["--port"] !== undefined ? numFlag(flags, "--port", 0, 1) : undefined;
      if (port !== undefined && port > 65535) die("--port must be 1-65535");
      const sessionFlags = listen !== undefined || port !== undefined || flags["--no-open"] === true || viewOnly;
      if (action && sessionFlags) die(`fleet remote ${sel} ${action} takes only --json`);
      if (!action && json) die("--json applies to install and stop");
      // An Android host (or a route of them) opens in a scrcpy window here,
      // through this machine's adb, like `fleet cu <phone> watch`.
      const names = cfg.routes?.[sel]?.prefer ?? [sel];
      const android = names.map((n) => cfg.hosts[n]).filter((h): h is Host => !!h?.android);
      if (android.length && android.length === names.length) {
        if (action || listen !== undefined || port !== undefined)
          die(`${sel} is an Android host: fleet remote opens it in a scrcpy window here and takes only --view-only`);
        assertFeature(android, "remote", cfg);
        const r = await androidWatch(android, { viewOnly });
        console.log(`${r.ok ? A.g("●") : A.r("✗")} ${r.detail}`);
        return r.ok ? 0 : 1;
      }
      const routed = await routeSelector(cfg, sel);
      if (action) {
        if (!json) process.stdout.write(A.d(`◎ ${action === "install" ? "installing the VNC server on" : "stopping the VNC server on"} ${routed} …\r`));
        let r;
        try { r = action === "install" ? await installRemote(cfg, routed) : await stopRemote(cfg, routed); }
        catch (error) { die(error instanceof Error ? error.message : String(error)); }
        if (json) { console.log(JSON.stringify(r)); return r.ok ? 0 : 1; }
        console.log(`${r.ok ? A.g("●") : A.r("✗")} ${A.b(r.host)}${r.kind ? A.d(` ${r.kind}`) : ""} ${r.detail}`);
        return r.ok ? 0 : 1;
      }
      process.stdout.write(A.d(`◎ starting a remote session on ${routed} …\r`));
      let s;
      try { s = await startRemote(cfg, routed, { listen, port, viewOnly }); }
      catch (error) { die(error instanceof Error ? error.message : String(error)); }
      const shown = s.screens && s.screens.monitors.length > 1 ? A.d(` ${s.screens.monitors.length} screens`) : "";
      console.log(`${A.g("●")} ${A.b(s.host)} ${A.d(s.kind)}${shown} ${s.url}`);
      // Over ssh, the address this login came in on is the one the other
      // device can reach, so it goes first.
      const sshServer = process.env.SSH_CONNECTION?.split(" ")[2];
      const lan = s.lanUrls.toSorted((a, b) => Number(new URL(b).hostname === sshServer) - Number(new URL(a).hostname === sshServer));
      for (const u of lan) console.log(`  ${u}`);
      if (listen !== undefined && !/^(127\.|::1$|localhost$)/.test(listen))
        console.log(A.y(`  listening on ${listen}: anyone who can reach it and holds this URL controls ${s.host}`));
      console.log(A.d("  Ctrl-C ends the session and stops the server on the host"));
      // From an ssh login the person is at another computer, not this screen.
      if (flags["--no-open"] !== true && process.platform === "darwin" && !process.env.SSH_CONNECTION)
        Bun.spawn(["open", s.url], { stdout: "ignore", stderr: "ignore" });
      let stopped = false;
      const stop = () => { stopped = true; s.stop(); };
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      for (const sig of signals) process.on(sig, stop);
      const r = await s.done;
      for (const sig of signals) process.off(sig, stop);
      if (!stopped) {
        console.error(`${A.r("✗")} ${s.host}: the session ended${r.stderr ? `: ${r.stderr}` : ` (ssh exit ${r.code})`}`);
        return 1;
      }
      console.log(A.d(`○ ${s.host} session ended`));
      return 0;
    }

    case "browse": {
      const { rest: pos } = parseFlags(rest, [], []);
      const [sel, url] = pos;
      if (!sel || pos.length > 2) die("usage: fleet browse <host> [url]");
      const result = await browseHost(cfg, await routeSelector(cfg, sel), url);
      console.log(result.endpoint);
      console.log(JSON.stringify(result.targets, null, 2));
      return 0;
    }

    case "cu": case "computer": {
      // Keep literal operands out of both the shared and per-verb option parsers.
      const separator = rest.indexOf("--");
      const literal = separator < 0 ? undefined : rest.splice(separator);
      // Which numeric flags were written, kept apart from their parsed values:
      // `--count 1` equals the default but is still a flag the verb may refuse.
      const numericGiven = new Set(["--count", "--settle", "--grid-step", "--grid-minor"].filter((f) => rest.includes(f)));
      const noOpen = pullFlag(rest, "--no-open");
      const grid = pullFlag(rest, "--grid");
      const gridStepFlag = numVal(rest, "--grid-step", 0);   // 0: absent; a given value is ≥ 1
      const gridMinor = numVal(rest, "--grid-minor", 0, 0);
      const noCross = pullFlag(rest, "--no-cross-labels");
      const noComposite = pullFlag(rest, "--no-composite");
      const full = pullFlag(rest, "--full");
      const brief = pullFlag(rest, "--brief");
      const forApp = pullVal(rest, "--for");
      const probeArg = pullVal(rest, "--probe");
      const spaceArg = pullVal(rest, "--space");
      const button = pullVal(rest, "--button");
      const clickCount = numVal(rest, "--count", 1);
      const settle = numVal(rest, "--settle", 400, 0);
      const foreground = pullFlag(rest, "--foreground");
      const wantShot = pullFlag(rest, "--shot");
      const out = pullVal(rest, "--out");
      const elementToken = pullVal(rest, "--element");
      const elementLabel = pullVal(rest, "--label");
      const elementRole = pullVal(rest, "--role");
      const elementNth = pullVal(rest, "--nth");
      const regionText = pullVal(rest, "--region");
      const regionAt = pullVal(rest, "--region-at");
      const regionKind = pullVal(rest, "--kind");
      const diffTree = pullFlag(rest, "--diff");
      const contextEq = rest.findIndex((a) => a.startsWith("--context="));
      const contextArg = contextEq >= 0 ? rest.splice(contextEq, 1)[0]!.slice("--context=".length) : pullVal(rest, "--context");
      const submit = pullFlag(rest, "--submit");
      const sel = rest.shift();
      if (literal && ["install", "revive", "watch", "record", "daemon"].includes(rest[0] ?? "")) rest.push(...literal);
      if (!sel) die("usage: fleet cu <host> <cua-driver args…> [--out f.png] [--grid]  |  fleet cu <sel> install");
      // Installer pin options belong to `install` alone; anywhere else they are
      // cua-driver arguments. Checked before the selector is routed.
      let installPin: CuInstallerPin | undefined;
      if (rest[0] === "install") {
        const ref = pullVal(rest, "--ref");
        const sha256 = pullVal(rest, "--sha256");
        if (rest.length !== 1) die(`usage: fleet cu ${sel} install [--ref REF --sha256 HEX]`);
        try { installPin = cuInstallerPin({ ref, sha256 }); }
        catch (error) { die(error instanceof Error ? error.message : String(error)); }
      }
      // watch, record and revive run on this machine through its own adb, and
      // revive runs precisely when SSH to the phone is down, so none of them
      // probes the route first.
      if (["revive", "watch", "record"].includes(rest[0] ?? "")) {
        if (diffTree || contextArg !== undefined || submit)
          die("--diff, --context, and --submit do not apply to Android watch/record/revive");
        const names = cfg.routes?.[sel]?.prefer ?? [sel];
        const hosts = names.map((n) => cfg.hosts[n]).filter((h): h is NonNullable<typeof h> => !!h?.android);
        if (!hosts.length) die(`${sel} is not an Android host or a route of Android hosts`);
        assertFeature(hosts, "cu", cfg);
        const json = pullFlag(rest, "--json");
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        if (rest[0] === "revive") {
          const restart = pullFlag(rest, "--restart");
          if (rest.length !== 1) die(`usage: fleet cu ${sel} revive [--restart]`);
          const r = await androidRevive(hosts, { restart });
          if (json) { console.log(JSON.stringify(r)); return r.ok ? 0 : 1; }
          for (const s of r.steps) console.log(A.d(`  ${s}`));
          console.log(`${r.ok ? A.g("●") : A.r("✗")} ${r.detail}`);
          return r.ok ? 0 : 1;
        }
        if (rest[0] === "watch") {
          const viewOnly = pullFlag(rest, "--view-only");
          if (rest.length !== 1) die(`usage: fleet cu ${sel} watch [--view-only]`);
          const r = await androidWatch(hosts, { viewOnly });
          if (json) { console.log(JSON.stringify(r)); return r.ok ? 0 : 1; }
          console.log(`${r.ok ? A.g("●") : A.r("✗")} ${r.detail}`);
          return r.ok ? 0 : 1;
        }
        const limitArg = pullVal(rest, "--limit");
        const rateArg = pullVal(rest, "--bit-rate");
        const action = rest[1];
        if (rest.length !== 2 || !["start", "stop", "status"].includes(action ?? ""))
          die(`usage: fleet cu ${sel} record start [--out FILE.mp4] [--limit S] [--bit-rate MBPS] | record stop | record status`);
        if (limitArg !== undefined && (!/^\d+$/.test(limitArg) || Number(limitArg) < 1)) die(`--limit must be a positive integer (got '${limitArg}')`);
        if (rateArg !== undefined && !Number.isFinite(Number(rateArg))) die(`--bit-rate must be a number (got '${rateArg}')`);
        let r;
        try {
          r = action === "start"
            ? await androidRecordStart(hosts, out ?? `${sel}-rec-${stamp}.mp4`,
                { limitS: limitArg === undefined ? undefined : Number(limitArg), bitRateMbps: rateArg === undefined ? undefined : Number(rateArg) })
            : action === "status" ? await androidRecordStatus(hosts) : await androidRecordStop(hosts);
        } catch (error) { die(error instanceof Error ? error.message : String(error)); }
        if (json) { console.log(JSON.stringify(r)); return r.ok ? 0 : 1; }
        console.log(`${!r.ok ? A.r("✗") : r.recording ? A.g("● recording") : A.d("○")} ${r.detail}`);
        if (action === "stop" && r.ok && r.localVideo && !noOpen && process.platform === "darwin")
          Bun.spawn(["open", r.localVideo], { stdout: "ignore", stderr: "ignore" });
        return r.ok ? 0 : 1;
      }
      let target: string;
      try { target = await routeSelector(cfg, sel); }
      catch (error) {
        const names = cfg.routes?.[sel]?.prefer ?? [];
        const phone = names.length > 0 && names.every((n) => cfg.hosts[n]?.android);
        die((error instanceof Error ? error.message : String(error))
          + (phone ? `\nif Termux's SSH server died, try: fleet cu ${sel} revive` : ""));
      }
      const desktops = resolveHosts(cfg, target);
      assertFeature(desktops, "cu", cfg);
      const winhand = desktops[0]?.cuBackend === "winhand";
      if (desktops.some(h => (h.cuBackend === "winhand") !== winhand))
        die("mixed cuBackend selector: run separate commands for winhand and cua hosts");
      const gridStep = gridStepFlag || (captureSetting(cfg.hosts[target], "gridStep") ?? 100);
      // Every cu flag that was given, so a verb can refuse the ones that do not apply to it.
      const given = Object.fromEntries(([
        ["--element", elementToken], ["--label", elementLabel], ["--role", elementRole], ["--nth", elementNth],
        ["--region", regionText], ["--region-at", regionAt], ["--kind", regionKind], ["--out", out], ["--for", forApp],
        ["--probe", probeArg], ["--space", spaceArg], ["--button", button], ["--context", contextArg],
        ["--count", numericGiven.has("--count") ? String(clickCount) : undefined], ["--settle", numericGiven.has("--settle") ? String(settle) : undefined],
        ["--grid-step", numericGiven.has("--grid-step") ? String(gridStepFlag) : undefined], ["--grid-minor", numericGiven.has("--grid-minor") ? String(gridMinor) : undefined],
        ["--grid", grid], ["--no-cross-labels", noCross], ["--no-composite", noComposite], ["--full", full], ["--brief", brief],
        ["--foreground", foreground], ["--shot", wantShot], ["--diff", diffTree], ["--submit", submit],
      ] as [string, string | boolean | undefined][]).filter((e): e is [string, string | true] => e[1] !== undefined && e[1] !== false));
      if (rest[0] !== "daemon" && winhand)
        return cuWinCommand(cfg, target, rest, given, { noOpen, gridStep, gridMinor, noCross, literal: literal?.slice(1) });
      if (literal && rest[0] !== "daemon" && rest[0] !== "install") rest.push(...literal);
      if (rest[0] === "task") {
        const stray = [["--element", elementToken], ["--label", elementLabel], ["--role", elementRole], ["--nth", elementNth],
          ["--region", regionText], ["--region-at", regionAt], ["--kind", regionKind], ["--out", out], ["--shot", wantShot || undefined],
          ["--grid", grid || undefined], ["--space", spaceArg], ["--button", button], ["--probe", probeArg],
          ["--diff", diffTree || undefined], ["--context", contextArg], ["--submit", submit || undefined]]
          .filter(([, v]) => v !== undefined).map(([f]) => f);
        if (stray.length) die(`${stray.join(", ")} ${stray.length === 1 ? "does" : "do"} not apply to task; Jev picks the controls`);
        return cuTaskCommand(cfg, target, sel, rest, { settle, foreground, android: isAndroidHost(cfg, target) });
      }
      if (isAndroidHost(cfg, target)) {
        const desktopOnly = [["--space", spaceArg], ["--button", button], ["--probe", probeArg], ["--element", elementToken],
          ["--region", regionText], ["--region-at", regionAt], ["--kind", regionKind],
          ["--for", forApp], ["--foreground", foreground || undefined], ["--count", clickCount !== 1 || undefined],
          ["--no-composite", noComposite || undefined], ["--full", full || undefined], ["--brief", brief || undefined],
          ["--diff", diffTree || undefined], ["--context", contextArg], ["--submit", submit || undefined]]
          .filter(([, v]) => v !== undefined).map(([f]) => f);
        if (desktopOnly.length) die(`${desktopOnly.join(", ")} ${desktopOnly.length === 1 ? "does" : "do"} not apply to an Android host`);
        return androidCu(cfg, target, sel, rest, {
          grid, gridStep, out, noOpen, settle, wantShot, label: elementLabel, role: elementRole, nth: elementNth,
        });
      }

      if (spaceArg && spaceArg !== "window" && spaceArg !== "screen")
        die(`--space must be window or screen (got '${spaceArg}')`);
      const space = (spaceArg ?? "window") as "window" | "screen";
      const probe = (() => {
        if (!probeArg) return undefined;
        const m = probeArg.match(/^\s*(-?\d+)\s*[, ]\s*(-?\d+)\s*$/);
        if (!m) die(`--probe needs X,Y (got '${probeArg}')`);
        return { x: Number(m![1]), y: Number(m![2]) };
      })();

      const autoName = (q: string) =>
        `${sel}-${q.replace(/[^a-z0-9]+/gi, "_")}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
      const openImg = (p?: string) => {
        if (p && !noOpen && process.platform === "darwin")
          Bun.spawn(["open", p], { stdout: "ignore", stderr: "ignore" });
      };
      /** Grid options carrying the frame the numbers are in, plus whatever is
       *  sitting above the window — the two things a bare capture never said. */
      const gridOpts = (t?: CuTarget, banner?: string, mark?: { x: number; y: number }): GridOptions => ({
        step: gridStep,
        minorStep: gridMinor || undefined,
        crossLabels: !noCross,
        caption: t ? cuGridCaption(t) : undefined,
        banner,
        probe: mark ? { ...mark, label: `probe -> ${mark.x},${mark.y}` } : undefined,
      });
      const applyGrid = async (p: string | undefined, opts: GridOptions) => {
        if (!p || !grid) return;
        if (!await overlayGrid(p, opts)) console.error(A.y("grid overlay skipped (need python3 + Pillow)"));
      };
      const verb = rest[0];
      if ((diffTree || contextArg !== undefined) && verb !== "elements")
        die("--diff and --context apply only to fleet cu <host> elements");
      if (submit && verb !== "set")
        die("--submit applies only to fleet cu <host> set");

      if (verb === "install") {
        const pin = installPin!;
        console.log(A.d(`◎ installing cua-driver release ${pin.driverVersion} on ${target}; installer source ${CUA_INSTALLER.repo}@${pin.ref} (sha256 ${pin.sha256.slice(0, 12)}) …`));
        const actions = await cuInstall(cfg, target, { ref: pin.ref, sha256: pin.sha256 });
        actions.forEach((a) => printResult(a.result));
        const failed = actions.filter((a) => !a.result.ok);
        if (actions.length > 1)
          console.log(A.d(`${actions.length - failed.length}/${actions.length} host(s) installed`));
        return failed.length ? 1 : 0;
      }
      if (verb === "daemon") {
        const json = pullFlag(rest, "--json");
        const exe = pullVal(rest, "--exe");
        const deadlineArg = pullVal(rest, "--deadline-ms");
        const action = rest[1] ?? "status";
        const strayDaemon = Object.keys(given).filter((f) => f !== "--out");
        if (noOpen && (action !== "call" || !out)) strayDaemon.push("--no-open");
        if (exe !== undefined && action !== "install") die("--exe applies only to daemon install");
        if (strayDaemon.length) die(`${strayDaemon.join(", ")} ${strayDaemon.length === 1 ? "does" : "do"} not apply to daemon`);
        const usage = "usage: fleet cu <sel> daemon [status] | daemon install [--exe PATH] | daemon restart | daemon remove"
          + " | daemon call <json|-> [--out FILE] [--deadline-ms N] [--json]";
        if (action === "call") {
          if (rest.length !== 3) die(usage);
          if (deadlineArg !== undefined && (!/^\d+$/.test(deadlineArg) || Number(deadlineArg) < 1 || Number(deadlineArg) > 600_000))
            die(`--deadline-ms must be an integer from 1 to 600000 (got '${deadlineArg}')`);
          const opJson = rest[2] === "-" ? await new Response(Bun.stdin.stream()).text() : rest[2]!;
          let r;
          try {
            r = await cuDaemonCall(cfg, target, opJson,
              { deadlineMs: deadlineArg === undefined ? undefined : Number(deadlineArg), wantBody: out !== undefined });
          } catch (error) { die(error instanceof Error ? error.message : String(error)); }
          if (out !== undefined && r.body) await writePrivateFile(out, r.body);
          if (json) {
            console.log(JSON.stringify({ host: r.host, code: r.result.code, reply: r.reply ?? null,
              body: out !== undefined && r.body ? out : null, stderr: r.result.stderr.trim() || null }));
            return r.result.code;
          }
          if (r.result.stdout.trim()) console.log(r.result.stdout.trim());
          if (r.result.stderr.trim()) console.error(r.result.stderr.trim());
          if (out !== undefined) {
            if (r.body) { console.log(A.d(`body → ${out} (${r.body.length} bytes)`)); openImg(out); }
            else if (r.result.ok) console.error(A.y("the reply carried no binary body; nothing written to --out"));
          }
          return r.result.code;
        }
        if (rest.length > 2 || !["status", "install", "restart", "remove"].includes(action)) die(usage);
        if (deadlineArg !== undefined) die("--deadline-ms applies only to daemon call");
        if (out !== undefined) die("--out applies only to daemon call");
        if (action === "install" && !json) console.log(A.d(`◎ installing winhand on ${target} …`));
        let results;
        try { results = await cuDaemon(cfg, target, action as CuDaemonAction, { exe }); }
        catch (error) { die(error instanceof Error ? error.message : String(error)); }
        if (json) {
          console.log(JSON.stringify(results.map((r) => ({ host: r.host, action: r.action, ok: r.result.ok, code: r.result.code,
            status: r.status ?? null, stderr: r.result.stderr.trim() || null }))));
          return results.every((r) => r.result.ok) ? 0 : 1;
        }
        for (const r of results) {
          if (r.status) {
            console.log(`${r.result.ok ? A.g("●") : A.r("✗")} ${A.b(r.host)} ${describeCuDaemonStatus(r.status)}`);
            if (!r.result.ok && r.result.stderr.trim()) console.error(A.r(r.result.stderr.trim()));
          } else printResult(r.result);
        }
        return results.every((r) => r.result.ok) ? 0 : 1;
      }
      if (verb === "perception") {
        const json = pullFlag(rest, "--json");
        const version = pullVal(rest, "--version");
        const action = rest[1] ?? "status";
        if (rest.length > 2 || !["status", "install", "remove"].includes(action))
          die("usage: fleet cu <sel> perception [status] | perception install [--version V] | perception remove");
        if (version !== undefined && action !== "install") die("--version applies to perception install");
        if (action === "install" && !json)
          console.log(A.d(`◎ installing cua-perception on ${target} (≈420 MB download on the host; `
            + "includes the AGPL-3.0 OmniParser detector) …"));
        let actions;
        try { actions = await cuPerception(cfg, target, action as "install" | "status" | "remove", { version }); }
        catch (error) { die(error instanceof Error ? error.message : String(error)); }
        if (json) { console.log(JSON.stringify(actions)); return actions.every((a) => a.result.ok) ? 0 : 1; }
        actions.forEach((a) => printResult(a.result));
        return actions.every((a) => a.result.ok) ? 0 : 1;
      }
      if (verb === "regions") {
        const json = pullFlag(rest, "--json");
        const max = pullVal(rest, "--max");
        const minConf = pullVal(rest, "--min-confidence");
        const q = rest[1];
        const usage = "usage: fleet cu <host> regions <target> [filter] [--kind text|icon] [--min-confidence F] [--max N] [--out FILE] [--json]";
        if (!q || rest.length > 3) die(usage);
        if (regionText !== undefined || regionAt !== undefined) die("--region/--region-at address a click; filter regions with a positional filter");
        if (regionKind !== undefined && regionKind !== "text" && regionKind !== "icon") die(`--kind must be text or icon (got '${regionKind}')`);
        if (max !== undefined && (!/^\d+$/.test(max) || Number(max) < 1)) die(`--max must be a positive integer (got '${max}')`);
        if (minConf !== undefined && !(Number(minConf) >= 0 && Number(minConf) <= 1)) die(`--min-confidence must be from 0 to 1 (got '${minConf}')`);
        const imageOut = out ?? (wantShot ? `${autoName(q)}-regions.${await preferredImageExt()}` : undefined);
        let r;
        try {
          r = await cuRegions(cfg, target, q, {
            filter: rest[2], kinds: regionKind ? [regionKind as "text" | "icon"] : undefined,
            minConfidence: minConf === undefined ? undefined : Number(minConf), maxRegions: max ? Number(max) : undefined, imageOut,
          });
        } catch (error) { die(error instanceof Error ? error.message : String(error)); }
        if (json) { console.log(JSON.stringify(r)); return r.result.ok ? 0 : 1; }
        const w = r.target.window;
        if (!r.result.ok) {
          console.error(A.r(`✗ ${r.target.name} w${w.window_id}: ${r.error ? `${r.error.code}: ${r.error.message}` : "regions failed"}`));
          if (r.hint) console.error(A.y(`▲ ${r.hint}`));
          else if (r.result.stderr) console.error(A.d(r.result.stderr));
          return 1;
        }
        console.log(A.d(`${r.target.name} · pid ${r.target.pid} · w${w.window_id} · ${w.title || "(untitled)"} · capture ${r.width}x${r.height}`
          + ` · ${r.regions.length} of ${r.total} region(s)` + (r.durationMs !== undefined ? ` · parsed in ${(r.durationMs / 1000).toFixed(1)}s` : "")));
        for (const g of r.regions) {
          const name = g.kind === "text" ? JSON.stringify(g.text ?? "") : A.d(g.label ?? "icon");
          console.log(`${A.d(g.id.padEnd(9))} ${g.kind === "text" ? A.b("text") : A.c("icon")} ${name}`
            + A.d(` ${g.bounds.width}x${g.bounds.height}@${g.bounds.x},${g.bounds.y} @${g.center.x},${g.center.y} conf ${g.confidence.toFixed(2)}`));
        }
        for (const warning of r.warnings) console.error(A.y(`▲ ${warning}`));
        console.log(A.d(`click one with: fleet cu ${target} click ${JSON.stringify(q)} --region TEXT | --region-at X,Y (re-parses a fresh capture; ids and OCR text can change between parses)`));
        if (r.localImage) { console.log(`${A.g("●")} ${A.d("capture →")} ${r.localImage}`); openImg(r.localImage); }
        return 0;
      }
      if (verb === "tools") {
        if (rest.length > 2) die("usage: fleet cu <host> tools [filter]");
        const r = await cuTools(cfg, target, rest[1]);
        printResult(r.result);
        return r.result.ok ? 0 : 1;
      }
      if (verb === "describe") {
        const tool = rest[1] ?? die("usage: fleet cu <host> describe <tool> [--brief] [--for <app>]");
        if (rest.length > 2) die("usage: fleet cu <host> describe <tool> [--brief] [--for <app>]");
        // --for grounds the advice in the window actually in front of the caller:
        // "prefer element_index" is wrong guidance for a window with no UIA tree.
        let elementsAvailable: boolean | undefined;
        if (forApp) {
          const support = await cuElementSupport(cfg, target, forApp);
          elementsAvailable = support.available;
          console.log(`${support.available ? A.g("●") : A.y("▲")} ${support.note}`);
        }
        const r = await cuDescribe(cfg, target, tool!);
        if (!r.result.ok) { printResult(r.result); return 1; }
        if (brief) console.log(briefDescribe(r.result.stdout, { elementsAvailable }));
        else printResult(r.result);
        return 0;
      }
      if (verb === "record") {
        const action = rest[1];
        if (!action || rest.length > 2)
          die("usage: fleet cu <host> record start|stop|status [--out dir]");
        if (action === "start") {
          const r = await cuRecordStart(cfg, target, out);
          printResult(r.result);
          return r.result.ok ? 0 : 1;
        }
        if (action === "status") {
          if (out) die("--out is only valid with record start or record stop");
          const r = await cuRecordStatus(cfg, target);
          printResult(r.result);
          return r.result.ok ? 0 : 1;
        }
        if (action === "stop") {
          const r = await cuRecordStop(cfg, target, out);
          printResult(r.result);
          for (const path of r.localPaths) console.log(path);
          return r.result.ok ? 0 : 1;
        }
        die("usage: fleet cu <host> record start|stop|status [--out dir]");
      }
      // convenience verbs — cut the list→list→build-JSON loop
      if (verb === "apps") {
        const all = rest.includes("--all");
        const words = rest.slice(1).filter((w) => w !== "--all");
        if (words.length > 1) die("usage: fleet cu <host> apps [filter] [--all]");
        const { apps, result, hidden } = await cuApps(cfg, target, words[0], { all });
        if (!result.ok) { printResult(result); return 1; }
        for (const a of apps)
          console.log(`${A.d((a.pid + "").padStart(7))}  ${A.b(a.name)}${a.active ? A.g(" •active") : ""}`);
        console.log(A.d(`${apps.length} app(s)${hidden ? ` · ${hidden} windowless process(es) hidden; --all shows them` : ""}`));
        return 0;
      }
      if (verb === "windows") {
        if (rest.length > 2) die("usage: fleet cu <host> windows [pid|process|app|title]");
        const snapshot = await cuSnapshot(cfg, target);
        if (!snapshot.result.ok) { printResult(snapshot.result); return 1; }
        const q = rest[1];
        if (!q) {
          for (const w of [...snapshot.windows].sort((a, b) => b.z_index - a.z_index))
            console.log(`${A.d((w.window_id + "").padStart(9))} ${A.d((w.pid + "").padStart(7))}  `
              + `${A.b((w.app_name ?? "?").padEnd(24))} ${w.title || A.d("(untitled)")}`
              + A.d(`  ${w.width}x${w.height}@${w.x},${w.y}${w.minimized ? " min" : ""}${w.on_screen ? "" : " offscreen"}`));
          console.log(A.d(`${snapshot.windows.length} top-level window(s)`));
          return 0;
        }
        const t = cuResolveTargetFrom(snapshot, q);
        const mark = (w: { window_id: number }) => w.window_id === t.window.window_id
          ? A.g("→ target")
          : t.blockers.some((b) => b.window_id === w.window_id) ? A.r("▲ above target") : A.d("  sibling");
        for (const w of snapshot.windows.filter((w) => w.pid === t.pid).sort((a, b) => b.z_index - a.z_index))
          console.log(`${mark(w)} ${A.d((w.window_id + "").padStart(9))}  ${w.title || A.d("(untitled)")}`
            + A.d(`  ${w.width}x${w.height}@${w.x},${w.y} z${w.z_index}`));
        console.log(A.d(`${t.name} · pid ${t.pid} · matched on ${t.matched}`
          + ` · click space ${t.capture.width}x${t.capture.height}`));
        const note = cuBlockerNote(t);
        if (note) console.error(A.r(`▲ ${note}`));
        return 0;
      }
      if (verb === "open") {
        // fleet cu <host> open <app> [url] | open browser <url> | open <url>
        const json = pullFlag(rest, "--json");
        const wait = pullVal(rest, "--wait");
        const [, first, second] = rest;
        if (!first || rest.length > 3) die("usage: fleet cu <host> open <app> [url] | open <url> [--wait MS] [--json]");
        const looksUrl = (v: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(v);
        const [app, url] = second !== undefined ? [first, second] : looksUrl(first!) ? [undefined, first] : [first, undefined];
        if (wait !== undefined && !/^\d+$/.test(wait)) die(`--wait must be milliseconds (got '${wait}')`);
        const r = await cuOpen(cfg, target, app, url, { waitMs: wait ? Number(wait) : undefined });
        if (json) { console.log(JSON.stringify(r)); return r.result.ok ? 0 : 1; }
        if (!r.result.ok) { printResult(r.result); return 1; }
        if (!r.window) { console.log(`${A.y("●")} opened ${r.what}; ${r.windowReason} (fleet cu ${target} windows lists them)`); return 0; }
        const w = r.window;
        console.log(`${A.g("●")} opened ${r.what}: ${A.b(w.title || "(untitled)")} ${A.d(`pid ${w.pid} · w${w.window_id} · ${w.width}x${w.height}@${w.x},${w.y}`)}`);
        console.log(A.d(`address it as: fleet cu ${target} elements ${JSON.stringify(r.targetName)}`));
        return 0;
      }
      if (verb === "elements") {
        const json = pullFlag(rest, "--json");
        const max = pullVal(rest, "--max");
        const task = pullVal(rest, "--task");
        const q = rest[1];
        if (!q || rest.length > 3)
          die("usage: fleet cu <host> elements <target> [filter] [--role R] [--max N] [--context 0..6] [--diff] [--task TEXT] [--json]");
        if (max !== undefined && (!/^\d+$/.test(max) || Number(max) < 1)) die(`--max must be a positive integer (got '${max}')`);
        if (task && (diffTree || contextArg !== undefined))
          die("--diff and --context cannot be combined with --task");
        const filterText = rest[2] ?? elementLabel;
        let context: number | undefined;
        if (contextArg !== undefined) {
          if (!/^\d+$/.test(contextArg) || Number(contextArg) > CU_TREE_MAX_CONTEXT)
            die(`--context must be an integer from 0 to ${CU_TREE_MAX_CONTEXT} (got '${contextArg}')`);
          if (!filterText && !elementRole)
            die("--context requires a filter or --role");
          context = Number(contextArg);
        }
        const maxElements = max ? Number(max) : undefined;
        // With --context we need the full tree so enclosing ancestors exist around matches.
        const r = await cuElements(cfg, target, q, {
          filter: context !== undefined ? undefined : filterText,
          maxElements,
        });
        if (!r.result.ok) { printResult(r.result); return 1; }
        const rawPaths = buildParentPaths(r.elements);
        const pathByElement = new Map(r.elements.map((e, i) => [e, rawPaths[i]!]));
        let shown = r.elements;
        let matchCount: number | undefined;
        if (context !== undefined) {
          const projected = projectCuElements(shown, { query: filterText, role: elementRole, context });
          shown = projected.elements;
          matchCount = projected.matches;
        } else if (elementRole) {
          shown = shown.filter((e) => sameRole(e.role, elementRole));
        }
        const shownParentPaths = shown.map((e) => pathByElement.get(e) ?? "");
        let focusNote: string | undefined;
        let hiddenCount = 0;
        if (task && r.available) {
          const f = await focusElements(shown, task, `${r.target.name} · ${r.target.window.title || "(untitled)"}`,
            { host: resolveHosts(cfg, target)[0], cfg });
          shown = f.elements; focusNote = f.note; hiddenCount = f.hidden.length;
        }
        const cacheScope: CuTreeCacheScope = {
          host: r.host,
          pid: r.target.pid,
          windowId: r.target.window.window_id,
          filter: filterText ?? "",
          role: elementRole ?? "",
          context: context ?? null,
          maxElements: maxElements ?? null,
        };
        const prevSnap = diffTree && r.available ? loadCuTreeSnapshot(cacheScope) : undefined;
        if (r.available && !task) saveCuTreeSnapshot(cacheScope, r.target.window.title, shown, { parentPaths: shownParentPaths });
        let diff: CuTreeDiff | undefined;
        if (diffTree && r.available) {
          const flatFiltered = context === undefined && Boolean(elementRole || filterText);
          diff = prevSnap
            ? diffCuElements(prevSnap.elements, shown, {
                prevParentPaths: prevSnap.parentPaths,
                currParentPaths: shownParentPaths,
                includeAncestors: !flatFiltered,
              })
            : {
                full: true, unchanged: false, elements: shown,
                added: shown.map((e) => e.index), changed: [], removed: [], removedItems: [],
                marks: shown.map(() => "added" as const),
              };
        }
        const displayElements = diff && !diff.full ? diff.elements : shown;
        if (json) {
          const compactResult = (diff || context !== undefined) ? { ...r.result, stdout: "" } : r.result;
          console.log(JSON.stringify({
            ...r,
            result: compactResult,
            elements: displayElements,
            ...(matchCount !== undefined ? { matches: matchCount, context } : {}),
            ...(diff ? { diff: { full: diff.full, unchanged: diff.unchanged, added: diff.added, changed: diff.changed, removed: diff.removed, removedItems: diff.removedItems } } : {}),
            ...(task ? { hidden: hiddenCount, focus: focusNote } : {}),
          }));
          return r.available ? 0 : 1;
        }
        const w = r.target.window;
        const countNote = matchCount !== undefined
          ? `${matchCount} match(es) · ${shown.length} of ${r.total} element(s) (context ${context})`
          : `${shown.length} of ${r.total} element(s)`;
        console.log(A.d(`${r.target.name} · pid ${r.target.pid} · w${w.window_id} · ${w.title || "(untitled)"}`
          + (r.snapshotId ? ` · snapshot ${r.snapshotId}` : "") + ` · ${countNote}`));
        if (!r.available) {
          console.error(A.y(r.bounded
            ? `▲ --max ${max} stopped the walk before it reached a control (cua-driver counts every node, containers included) — raise --max or drop it`
            : "▲ the accessibility walk found nothing here — address this window with pixels (shot-window --grid)"));
          return 1;
        }
        if (diff && !diff.full) {
          if (diff.unchanged) {
            console.log(A.d("No change since previous tree."));
            return 0;
          }
          console.log(A.d(`Changed since previous tree (+${diff.added.length} added, ~${diff.changed.length} changed, -${diff.removed.length} removed):`));
        }
        for (const [idx, e] of displayElements.entries()) {
          const indent = "  ".repeat(Math.min(6, Math.max(0, (e.depth ?? 0))));
          const mark = diff && !diff.full ? diff.marks[idx] : undefined;
          const prefix = mark === "added" ? A.g("+ ") : mark === "changed" ? A.y("~ ") : mark === "context" ? A.d("  ") : "";
          const idStr = (e.token ?? `#${e.index}`).padEnd(13);
          const line = `${A.d(idStr)} ${indent}${mark === "context" ? A.d(e.role) : A.b(e.role)} ${JSON.stringify(e.label)}`
            + (e.value !== undefined && e.value !== null && e.value !== e.label ? A.d(` = ${JSON.stringify(e.value.slice(0, 60))}`) : "")
            + (e.actions.length ? A.g(` [${e.actions.join(",")}]`) : "")
            + (e.enabled === false ? A.y(" disabled") : "")
            + (e.selected ? A.g(" selected") : "")
            + (e.center ? A.d(` @${e.center.x},${e.center.y}`) : "");
          console.log(prefix + line);
        }
        if (diff && !diff.full && diff.removed.length > 0) {
          console.log(A.r(`Removed: ${formatIndexRanges(diff.removed)}`));
        } else if (diff && diff.full) {
          console.log(A.d("(first snapshot cached; next --diff shows changes only)"));
        }
        if (focusNote) console.log(A.d(`(${focusNote})`));
        return 0;
      }
      if (verb === "verify") {
        const json = pullFlag(rest, "--json");
        const value = pullVal(rest, "--value");
        const timeout = pullVal(rest, "--timeout");
        const samples = pullVal(rest, "--samples");
        const q = rest[1];
        const usage = "usage: fleet cu <host> verify <target> <JSON-predicates> | verify <target> --label L [--role R] [--value V] [--timeout MS] [--samples N] [--json]";
        if (!q || rest.length > 3) die(usage);
        let predicates: unknown[];
        if (rest[2] !== undefined) {
          if (elementLabel !== undefined || elementRole !== undefined || value !== undefined)
            die("pass predicates as JSON or as --label/--role/--value, not both");
          try { const parsed = JSON.parse(rest[2]!); predicates = Array.isArray(parsed) ? parsed : [parsed]; }
          catch { die("verify needs a JSON predicate or array of predicates"); }
        } else {
          if (elementLabel === undefined && elementRole === undefined) die(usage);
          const selector: Record<string, string> = {};
          if (elementLabel !== undefined) selector.label_contains = elementLabel;
          if (elementRole !== undefined) selector.role = elementRole;
          predicates = [{ element: { selector, exists: true, ...(value !== undefined ? { value_equals: value } : {}) } }];
        }
        const int = (v: string | undefined, name: string) => {
          if (v === undefined) return undefined;
          if (!/^\d+$/.test(v)) die(`${name} must be a non-negative integer (got '${v}')`);
          return Number(v);
        };
        const r = await cuVerify(cfg, target, q, predicates!, { timeoutMs: int(timeout, "--timeout"), stableSamples: int(samples, "--samples") });
        if (json) { console.log(JSON.stringify(r)); return r.result.ok ? 0 : 1; }
        const badge = r.status === "satisfied" ? A.g("● satisfied") : r.status === "unsatisfied" ? A.r("✗ unsatisfied") : A.y("? unknown");
        console.log(`${badge} ${A.b(r.target.name)} ${A.d(`pid ${r.target.pid} w${r.target.window.window_id}`)}`
          + (r.elapsedMs !== undefined ? A.d(` · ${r.elapsedMs} ms`) : ""));
        for (const p of r.predicates)
          console.log(`  ${p.index}: ${p.status}${p.reason ? A.d(` (${p.reason})`) : ""}`
            + (p.observed !== undefined ? A.d(` observed ${JSON.stringify(p.observed)}`) : ""));
        if (r.result.stderr) console.error(A.d(r.result.stderr));
        return r.result.ok ? 0 : 1;
      }
      if (verb === "shot-window" || verb === "win") {
        const q = rest[1] ?? die("usage: fleet cu <host> shot-window <pid|process|app|title> [--out f.png]");
        if (rest.length > 2) die("usage: fleet cu <host> shot-window <pid|process|app|title> [--out f.png]");
        const local = out ?? `${autoName(q!)}.${await preferredImageExt()}`;
        const r = await cuShotWindow(cfg, target, q!, local, {}, { composite: !noComposite });
        if (!r.localImage) {
          printResult(r.result);
          if (r.result.ok) console.error(A.r("capture did not produce a local image"));
          return 1;
        }
        if (r.result.stderr) console.error(A.d(r.result.stderr));
        const mark = probe ? cuResolvePoint(r.target, probe.x, probe.y, space) : undefined;
        await applyGrid(r.localImage, gridOpts(r.target, r.warning, mark));
        console.log(`${A.g("●")} ${A.d(`${r.target.name} pid ${r.target.pid} w${r.target.window.window_id} →`)}`
          + ` ${r.localImage}${grid ? A.d(" (grid)") : ""}`);
        if (r.composited.length)
          console.error(A.y(`▲ composited ${r.composited.length} owned window(s) onto the capture: `
            + r.composited.map((w) => w.title || `w${w.window_id}`).join(", ")));
        if (r.warning) console.error(A.r(`▲ ${r.warning}`));
        if (mark) console.log(A.d(`  probe ${probe!.x},${probe!.y} (${space}) → window-local ${mark.x},${mark.y}`));
        openImg(r.localImage);
        return 0;
      }

      if (verb === "batch") {
        const json = pullFlag(rest, "--json");
        const file = pullVal(rest, "--file");
        const q = rest[1];
        if (!q || (file ? rest.length !== 2 : rest.length !== 3))
          die("usage: fleet cu <host> batch <target> <JSON-array|-> [--json] [--shot] | batch <target> --file FILE");
        const source = file ? await readFile(file, "utf8") : rest[2] === "-" ? await Bun.stdin.text() : rest[2]!;
        let actions;
        try { actions = JSON.parse(source); }
        catch { die("batch needs a valid JSON array"); }
        if (foreground && Array.isArray(actions)) actions = actions.map((step) =>
          step?.tool === "verify_state" ? step : { ...step, args: { ...step?.args, delivery_mode: "foreground" } });
        const imageOut = wantShot || out ? (out ?? `${autoName(q)}.${await preferredImageExt()}`) : undefined;
        const r = await cuBatch(cfg, target, q, actions, { settleMs: settle, imageOut, space });
        const note = cuBlockerNote(r.target);
        if (r.localImage) await applyGrid(r.localImage, gridOpts(r.target, note));
        if (json) console.log(JSON.stringify(r));
        else {
          console.log(`${r.result.ok ? A.g("●") : A.r("✗")} ${A.b(r.target.name)} · batch effect: ${r.effect}`);
          for (const step of r.actions) {
            console.log(`  ${step.index + 1}. ${step.tool}: ${step.status}${step.code === null ? "" : ` (exit ${step.code})`}`);
            if (step.refusal) console.error(A.d(`     ${step.refusal}`));
            if (step.driverOutput) console.log(step.driverOutput.split("\n").map((line) => "     " + line).join("\n"));
          }
          if (r.reason) console.log(A.d(r.reason));
          if (r.result.stderr) console.error(r.result.stderr);
          if (note) console.error(A.r(note));
          if (r.localImage) { console.log(`after → ${r.localImage}`); openImg(r.localImage); }
        }
        return r.result.ok ? 0 : 1;
      }

      // ── verified input: resolve → act → prove the pixels moved ─────────────
      const ACT_VERBS = ["click", "right-click", "double-click", "drag", "scroll", "hotkey", "key", "type", "set", "menu", "act"] as const;
      const rawInput = ["click", "drag", "scroll", "hotkey"].includes(verb ?? "") && /^\s*\{/.test(rest[1] ?? "");
      const isAct = !rawInput && ACT_VERBS.includes(verb as typeof ACT_VERBS[number]);
      const regionLocating = regionText !== undefined || regionAt !== undefined;
      if (regionKind !== undefined && !regionLocating && verb !== "regions") die("--kind narrows --region or --region-at, or filters fleet cu <host> regions");
      if (regionLocating && !["click", "right-click", "double-click"].includes(verb ?? ""))
        die("--region/--region-at address click, right-click, and double-click; list regions with: fleet cu <host> regions <target>");
      const regionPoint = (() => {
        if (regionAt === undefined) return undefined;
        const m = regionAt.match(/^\s*(\d+)\s*[, ]\s*(\d+)\s*$/);
        if (!m) die(`--region-at needs X,Y in the capture's pixels (got '${regionAt}')`);
        return { x: Number(m![1]), y: Number(m![2]) };
      })();
      if (regionLocating && (elementToken !== undefined || elementLabel !== undefined || elementRole !== undefined))
        die("address the click by --region or by --label/--element, not both");
      if (regionKind !== undefined && regionKind !== "text" && regionKind !== "icon") die(`--kind must be text or icon (got '${regionKind}')`);
      const regionLoc: CuRegionLocator | undefined = regionLocating ? {
        ...(regionText !== undefined ? { text: regionText } : {}), ...(regionPoint ? { at: regionPoint } : {}),
        ...(regionKind ? { kind: regionKind as "text" | "icon" } : {}),
        ...(elementNth !== undefined ? { nth: Number(elementNth) } : {}),
      } : undefined;
      const locating = !regionLocating && [elementToken, elementLabel, elementRole, elementNth].some((v) => v !== undefined);
      if (locating && (!isAct || verb === "drag" || verb === "menu"))
        die("--element/--label/--role/--nth address a control for click, right-click, double-click, type, set, key, hotkey, scroll, and act; list them with: fleet cu <host> elements <target>");
      if (elementNth !== undefined && (!/^\d+$/.test(elementNth) || Number(elementNth) < 1)) die(`--nth must be a positive integer (got '${elementNth}')`);
      const element: CuElementLocator | undefined = locating
        ? { token: elementToken, label: elementLabel, role: elementRole, nth: elementNth === undefined ? undefined : Number(elementNth) }
        : undefined;
      if (isAct) {
        const json = pullFlag(rest, "--json");
        const q = rest[1] ?? die(`usage: fleet cu <host> ${verb} <pid|process|app|title> …`);
        const shotPath = wantShot || out ? (out ?? `${autoName(q)}.${await preferredImageExt()}`) : undefined;

        let tool = verb!;
        let payload: Record<string, unknown> = {};
        let point: { x: number; y: number; space: "window" | "screen" } | undefined;
        let summary = "";
        if (["click", "right-click", "double-click"].includes(verb!)) {
          if (button && !["left", "right", "middle"].includes(button))
            die(`--button must be left, right, or middle (got '${button}')`);
          if (clickCount > 3) die("--count must be 1, 2, or 3");
          tool = verb === "right-click" ? "right_click" : verb === "double-click" ? "double_click" : "click";
          payload = tool === "click" ? { count: clickCount, ...(button ? { button } : {}) } : {};
          if (regionLoc) {
            if (rest.length !== 2) die(`usage: fleet cu <host> ${verb} <app> --region TEXT | --region-at X,Y [--kind text|icon] [--nth N]`);
            summary = tool;
          } else if (element) {
            if (rest.length !== 2) die(`usage: fleet cu <host> ${verb} <app> --label TEXT [--role R] [--nth N] | --element TOKEN`);
            summary = tool;
          } else {
            const [xs, ys] = [rest[2], rest[3]];
            if (rest.length !== 4) die(`usage: fleet cu <host> ${verb} <app> <x> <y> [--space window|screen]  |  ${verb} <app> --label TEXT`);
            const [x, y] = [Number(xs), Number(ys)];
            if (!Number.isFinite(x) || !Number.isFinite(y)) die(`click needs numeric x y (got '${xs} ${ys}')`);
            point = { x, y, space };
            summary = `${tool} ${x},${y}`;
          }
        } else if (verb === "drag") {
          const duration = numVal(rest, "--duration", 500, 0);
          if (duration > 10000) die("--duration must be at most 10000 ms");
          if (rest.length !== 6) die("usage: fleet cu <host> drag <app> <from-x> <from-y> <to-x> <to-y> [--duration MS]");
          const coords = rest.slice(2).map(Number);
          if (coords.some((n) => !Number.isFinite(n))) die("drag needs four finite coordinates");
          if (button && !["left", "right", "middle"].includes(button)) die("--button must be left, right, or middle");
          payload = { from_x: coords[0], from_y: coords[1], to_x: coords[2], to_y: coords[3], duration_ms: duration,
            ...(button ? { button } : {}) };
          summary = `drag ${coords[0]},${coords[1]} → ${coords[2]},${coords[3]}`;
        } else if (verb === "scroll") {
          const by = pullVal(rest, "--by") ?? "line";
          if (by !== "line" && by !== "page") die("--by must be line or page");
          if (rest.length < 3 || rest.length > 4 || !["up", "down", "left", "right"].includes(rest[2]!))
            die("usage: fleet cu <host> scroll <app> <up|down|left|right> [amount] [--by line|page]");
          const amount = rest[3] === undefined ? 3 : Number(rest[3]);
          if (!Number.isInteger(amount) || amount < 1 || amount > 50) die("scroll amount must be an integer from 1 to 50");
          payload = { direction: rest[2], amount, by };
          summary = `scroll ${rest[2]} ${amount} ${by}`;
        } else if (verb === "hotkey" || (verb === "key" && rest.length === 3 && /\w\+\w/.test(rest[2]!))) {
          // `alt enter`, `alt+enter` and `ctrl+shift s` all name the same chord.
          const keys = rest.slice(2).flatMap((k) => (k.length > 1 ? k.split("+") : [k])).map((k) => k.trim()).filter(Boolean);
          if (keys.length < 2) die("usage: fleet cu <host> hotkey <app> <modifier> <key> [key…]  (or one token: alt+enter)");
          tool = "hotkey";
          payload = { keys };
          summary = `hotkey ${keys.join("+")}`;
        } else if (verb === "key") {
          if (rest.length !== 3) die("usage: fleet cu <host> key <app> <key>  (a chord such as ctrl+s goes through hotkey)");
          tool = "press_key";
          payload = { key: rest[2] };
          summary = `press_key ${rest[2]}`;
        } else if (verb === "type") {
          if (rest.length !== 3) die("usage: fleet cu <host> type <app> <text>");
          tool = "type_text";
          payload = { text: rest[2] };
          summary = `type_text ${JSON.stringify(rest[2]!.slice(0, 40))}`;
        } else if (verb === "set") {
          if (rest.length !== 3 || !element) die("usage: fleet cu <host> set <app> <value> --label TEXT [--role R] [--nth N] [--submit] | --element TOKEN");
          tool = "set_value";
          payload = { value: rest[2] };
          summary = `set_value ${JSON.stringify(rest[2]!.slice(0, 40))}${submit ? " + Return" : ""}`;
        } else if (verb === "menu") {
          if (rest.length < 3) die("usage: fleet cu <host> menu <app> <item> [item…]   e.g. menu notepad File \"Save As...\"");
          tool = "invoke_menu";
          payload = { path: rest.slice(2) };
          summary = `invoke_menu ${rest.slice(2).join(" › ")}`;
        } else {
          if (rest.length < 3 || rest.length > 4) die("usage: fleet cu <host> act <app> <tool> [JSON]");
          tool = rest[2]!;
          if (rest[3]) {
            try { payload = JSON.parse(rest[3]!); }
            catch { die(`act needs valid JSON for ${tool} (got '${rest[3]}')`); }
          }
          summary = tool;
        }
        if (foreground) payload.delivery_mode = "foreground";

        if (verb === "set" && submit) {
          const targetHost = resolveHosts(cfg, target)[0]!;
          if (targetHost.os === "windows" && !element?.token) {
            const namedLoc = { label: element?.label, role: element?.role, nth: element?.nth };
            const batchActions: CuBatchAction[] = [
              { tool: "set_value", args: payload, element: namedLoc },
              { tool: "press_key", args: { key: "Return", ...(foreground ? { delivery_mode: "foreground" } : {}) }, element: namedLoc },
            ];
            const br = await cuBatch(cfg, target, q, batchActions, { settleMs: settle, imageOut: shotPath, space });
            const submitted = br.actions[1]?.status === "completed";
            const note = cuBlockerNote(br.target);
            if (br.localImage) await applyGrid(br.localImage, gridOpts(br.target, note));
            if (json) { console.log(JSON.stringify({ ...br, submitted })); return br.result.ok ? 0 : 1; }
            console.log(`${br.result.ok ? A.g("●") : A.r("✗")} ${A.b(br.target.name)} ${A.d(`pid ${br.target.pid} w${br.target.window.window_id}`)} ${A.d("·")} ${summary} ${A.d(`(${br.effect})`)}`);
            for (const step of br.actions) {
              console.log(`  ${step.index + 1}. ${step.tool}: ${step.status}${step.code === null ? "" : ` (exit ${step.code})`}`);
              if (step.refusal) console.error(A.d(`     ${step.refusal}`));
            }
            if (br.reason) console.log(A.d(`  ${br.reason}`));
            if (br.result.stderr) console.error(br.result.stderr);
            if (note) console.error(A.r(note));
            if (br.localImage) { console.log(`after → ${br.localImage}`); openImg(br.localImage); }
            return br.result.ok ? 0 : 1;
          }
          const setRes = await cuAct(cfg, target, q, tool, payload,
            { settleMs: settle, imageOut: undefined, point, space, element, region: regionLoc });
          let keyRes: CuActResult | undefined;
          const setOk = setRes.result.ok && !setRes.refusal && !setRes.unconfirmed;
          if (setOk) {
            // Pin the exact window_id and re-target the same element so Return never lands in a different window or control.
            const pinnedWin = String(setRes.target.window.window_id);
            const keyElement = element?.token ? { ...element } : { label: element?.label, role: element?.role, nth: element?.nth };
            keyRes = await cuAct(cfg, target, pinnedWin, "press_key",
              { key: "Return", ...(foreground ? { delivery_mode: "foreground" } : {}) },
              { settleMs: settle, imageOut: shotPath, space, element: keyElement });
          }
          const submitted = Boolean(keyRes && keyRes.result.ok && !keyRes.refusal && !keyRes.unconfirmed);
          const finalRes = keyRes ?? setRes;
          const stepSummary = (stepRes: CuActResult, idx: number, stepTool: string) => ({
            index: idx,
            tool: stepTool,
            payload: stepRes.payload,
            status: stepRes.unconfirmed ? "unconfirmed" : (stepRes.result.ok && !stepRes.refusal ? "completed" : "failed"),
            code: stepRes.result.code,
            driverOutput: stepRes.driverOutput,
            ...(stepRes.refusal ? { refusal: stepRes.refusal } : {}),
          });
          const actions = [
            stepSummary(setRes, 0, "set_value"),
            keyRes
              ? stepSummary(keyRes, 1, "press_key")
              : { index: 1, tool: "press_key", payload: { key: "Return" }, status: "not_run", code: null, driverOutput: "" },
          ];
          const note = cuBlockerNote(finalRes.target);
          if (finalRes.localImage) await applyGrid(finalRes.localImage, gridOpts(finalRes.target, note));
          if (json) {
            console.log(JSON.stringify({ ...finalRes, element: setRes.element, valueAfter: setRes.valueAfter, actions, submitted }));
            return finalRes.result.ok && submitted ? 0 : 1;
          }
          console.log(`${submitted ? A.g("●") : A.r("✗")} ${A.b(finalRes.target.name)} ${A.d(`pid ${finalRes.target.pid} w${finalRes.target.window.window_id}`)} ${A.d("·")} ${summary} ${A.d(`(${finalRes.effect})`)}`);
          for (const step of actions) {
            console.log(`  ${step.index + 1}. ${step.tool}: ${step.status}${step.code === null ? "" : ` (exit ${step.code})`}`);
            if ("refusal" in step && step.refusal) console.error(A.d(`     ${step.refusal}`));
          }
          if (finalRes.reason) console.log(A.d(`  ${finalRes.reason}`));
          if (finalRes.result.stderr) console.error(finalRes.result.stderr);
          if (note) console.error(A.r(note));
          if (finalRes.localImage) { console.log(`after → ${finalRes.localImage}`); openImg(finalRes.localImage); }
          return finalRes.result.ok && submitted ? 0 : 1;
        }
        let r;
        try {
          r = await cuAct(cfg, target, q, tool, payload,
            { settleMs: settle, imageOut: shotPath, point, space, element, region: regionLoc });
        } catch (error) {
          if (!regionLoc) throw error;
          die(error instanceof Error ? error.message : String(error));
        }
        if (json) {
          if (r.localImage) await applyGrid(r.localImage, gridOpts(r.target, cuBlockerNote(r.target)));
          console.log(JSON.stringify(r));
          return r.result.ok ? 0 : 1;
        }
        if (point && typeof r.payload.x === "number")
          summary = `${tool} ${r.payload.x},${r.payload.y}`
            + (space === "screen" ? A.d(` (from screen ${point.x},${point.y})`) : "")
            + (clickCount > 1 ? ` x${clickCount}` : "");
        if (r.region)
          summary += ` → ${r.region.kind} ${r.region.kind === "text" ? JSON.stringify(r.region.text ?? "") : r.region.label ?? ""}`
            + A.d(` ${r.region.id} @${r.region.center.x},${r.region.center.y} (capture-bound)`);
        if (element)
          summary += r.element ? ` → ${r.element.role} ${JSON.stringify(r.element.label)} ${A.d(r.element.token ?? "")}`
            : ` → ${A.d(element.label ?? element.role ?? element.token ?? "control")}`;
        // A refusal exits 1, so it leads the line; the pixel effect alone read as a soft pass.
        const badge = r.unconfirmed ? A.r("✗ unconfirmed") : r.refusal ? A.r(`✗ refused (${r.effect})`)
          : r.effect === "changed" ? A.g("● changed")
          : r.effect === "no_change" ? A.y("○ no_change") : A.d("? indeterminate");
        console.log(`${badge} ${A.b(r.target.name)} ${A.d(`pid ${r.target.pid} w${r.target.window.window_id}`)} `
          + `${A.d("·")} ${summary}`);
        if (r.reason) console.log(A.d(`  ${r.reason}`));
        if (r.driverOutput) console.log(r.driverOutput.split("\n").map((l) => "  " + l).join("\n"));
        if (r.result.stderr) console.error(A.d(r.result.stderr.split("\n").map((l) => "  " + l).join("\n")));
        if (r.refusal && !r.result.stderr.includes(r.refusal)) console.error(A.d(`  ${r.refusal}`));
        const note = cuBlockerNote(r.target);
        if (note) console.error(A.r(`▲ ${note}`));
        if (r.localImage) {
          await applyGrid(r.localImage, gridOpts(r.target, note));
          console.log(`${A.g("●")} ${A.d("after →")} ${r.localImage}${grid ? A.d(" (grid)") : ""}`);
          openImg(r.localImage);
        }
        return r.result.ok ? 0 : 1;
      }

      const r = await cuRun(cfg, target, rest, out);   // pull an image only when --out is given
      // get_window_state ships its whole envelope even when the UIA walk found
      // nothing; --full opts back into the raw body.
      const shaped = full ? { result: r.result } : compactCuOutput(rest, r.result);
      printResult(shaped.result);
      if (out && !r.localImage) {
        if (r.result.ok) console.error(A.r("capture did not produce a local image"));
        return 1;
      }
      if (r.localImage) {
        await applyGrid(r.localImage, gridOpts());
        console.log(`${A.g("●")} ${A.d("image →")} ${r.localImage}${grid ? A.d(" (grid)") : ""}`);
        openImg(r.localImage);
      }
      return r.result.ok ? 0 : 1;
    }

    case "boot": {
      const { flags, rest: pos } = parseFlags(rest, ["--json", "--entries"], []);
      const json = flags["--json"] === true;
      const [sel] = pos;
      if (!sel || pos.length !== 1) die("usage: fleet boot <machine> [--entries] [--json]");
      if (flags["--entries"] === true) {
        const r = await firmwareEntries(cfg, sel);
        if (json) { console.log(JSON.stringify(r, null, 2)); return 0; }
        console.log(`${A.b(r.machine)}  ${A.d(`firmware entries read from ${r.live} (${r.host})`)}`);
        r.esps.forEach((p, i) => console.log(A.d(`  EFI partition #${i + 1}: ${p.path ?? p.device ?? ""} ${p.uuid}`)));
        const pos = (id: string) => { const i = r.order.findIndex((o) => o.toLowerCase() === id.toLowerCase()); return i < 0 ? "-" : String(i + 1); };
        for (const e of r.entries) {
          const tag = e.boots.length ? A.g(` ← ${e.boots.join(", ")}`) : "";
          console.log(`  ${A.d(pos(e.id).padStart(2))} ${e.label.padEnd(22)} ${A.d(e.id.padEnd(40))} ${A.d(e.path ?? "")}${tag}`);
          if (e.warning) console.log(`     ${A.y("⚠ " + e.warning)}`);
        }
        for (const miss of r.missing) console.log(`  ${A.r("✗")} no entry matches boot ${miss}`);
        return r.missing.length || r.entries.some((e) => e.warning && e.boots.length) ? 1 : 0;
      }
      const st = await bootState(cfg, sel);
      if (json) { console.log(JSON.stringify(st, null, 2)); return st.live ? 0 : 1; }
      const tag = st.live
        ? `${A.g("● " + st.live)} ${A.d("via " + st.transport + " (" + st.liveHost + ")")}`
        : A.r("○ powered off / unreachable");
      console.log(`${A.b(st.machine)}  ${tag}`);
      for (const b of st.boots)
        console.log(`  ${b.reachable ? A.g("●") : A.d("○")} ${b.os.padEnd(10)} ${A.d(b.host)}${b.via ? A.d(" · " + b.via) : ""}`);
      return st.live ? 0 : 1;
    }

    case "switch": {
      const { flags, rest: pos } = parseFlags(rest, ["--yes", "-y", "--no-wait", "--dry-run", "--json"], ["--to", "--timeout"]);
      const to = flags["--to"] as string | undefined;
      const yes = flags["--yes"] === true || flags["-y"] === true;
      const noWait = flags["--no-wait"] === true;
      const dryRun = flags["--dry-run"] === true;
      const json = flags["--json"] === true;
      const timeout = numFlag(flags, "--timeout", 300) * 1000;
      const [sel] = pos;
      if (!sel || !to || pos.length !== 1) die("usage: fleet switch <machine> --to <os> [--yes] [--dry-run] [--no-wait] [--timeout S] [--json]");
      // switch reboots the box into another OS — same destructive gate as reboot
      if (!dryRun && !await confirm(`switch ${A.b(sel)} → ${A.b(to)} (reboots into the other OS)`, yes)) return 1;
      const icon: Record<string, string> = { probe: "◎", plan: "▸", trigger: "⚡", reboot: "↻", wait: "…", done: "■" };
      // Progress goes to stderr so --json keeps stdout to one value.
      const onProgress = (p: { phase: string; detail: string; elapsedMs: number }) =>
        console.error(`${A.d(String(Math.round(p.elapsedMs / 1000)).padStart(4) + "s")} ${icon[p.phase] ?? "·"} ${A.d(p.phase.padEnd(8))} ${p.detail}`);
      const r = await switchMachine(cfg, sel, to!, { timeoutMs: timeout, wait: !noWait, dryRun, onProgress });
      if (json) console.log(JSON.stringify(r, null, 2));
      if (dryRun || noWait) return 0;
      if (!json) {
        if (r.arrived) console.log(`${A.g("●")} ${A.b(sel)} ${A.d("now in")} ${A.b(to!)} ${A.d(`(${Math.round(r.waitedMs / 1000)}s)`)}`);
        else if (!r.wentDown) console.log(`${A.r("✗")} ${sel} never went down; the switch did not reboot it${r.landedIn ? ` (still in ${r.landedIn})` : ""}`);
        else console.log(`${A.r("✗")} ${sel} did not reach ${to} within ${timeout / 1000}s; `
          + (r.landedIn ? `it is in ${A.b(r.landedIn)} now` : "it answers in no boot yet"));
      }
      return r.arrived ? 0 : 1;
    }

    case "wait": {
      const { flags, rest: pos } = parseFlags(rest, ["--json", "--ssh"],
        ["--port", "--http", "--status", "--boot", "--timeout", "--interval"]);
      const primaryFlags = ["--ssh", "--port", "--http", "--boot"];
      const requestedConditions = primaryFlags.filter((flag) => flags[flag] !== undefined);
      if (requestedConditions.length > 1)
        die(`fleet wait accepts one condition, got ${requestedConditions.join(", ")}`);
      if (flags["--status"] !== undefined && flags["--http"] === undefined) die("--status requires --http");
      const json = flags["--json"] === true;
      const port = numFlag(flags, "--port", 0);
      if (port > 65535) die("--port needs a TCP port from 1 to 65535");
      const http = flags["--http"] as string | undefined;
      const status = numFlag(flags, "--status", 0, 100);
      if (status > 599) die(`--status needs an HTTP status from 100 to 599 (got '${status}')`);
      const boot = flags["--boot"] as string | undefined;
      const timeout = numFlag(flags, "--timeout", 120) * 1000;
      const interval = numFlag(flags, "--interval", 3) * 1000;
      const [sel] = pos;
      if (!sel || pos.length !== 1) die("usage: fleet wait <host|machine> [--ssh | --port N | --http URL [--status N] | --boot OS] [--timeout S] [--interval S]");
      const cond: Parameters<typeof waitFor>[2] = { timeoutMs: timeout, intervalMs: interval };
      if (boot) cond.boot = boot;
      else if (http) { cond.http = http; if (status) cond.status = status; }
      else if (port) cond.port = port;
      else cond.ssh = true;
      const label = boot ? `boot=${boot}` : http ? `http ${http}` : port ? `:${port}` : "ssh";
      const progress = json ? process.stderr : process.stdout;
      progress.write(A.d(`◎ waiting for ${sel} ${label} (≤${timeout / 1000}s) …`));
      const r = await waitFor(cfg, sel, { ...cond, onTick: (d, ms) => progress.write(A.d(`\r◎ ${sel} ${label}: ${d} ${Math.round(ms / 1000)}s   `)) });
      progress.write("\r\x1b[K");
      if (json) { console.log(JSON.stringify(r, null, 2)); return r.ok ? 0 : 1; }
      if (r.ok) console.log(`${A.g("●")} ${A.b(sel)} ${A.d(label + " ready")} ${A.d(`(${Math.round(r.elapsedMs / 1000)}s, ${r.attempts} tries)`)}`);
      else console.log(`${A.r("✗")} ${A.b(sel)} ${A.d(label + " not ready")} ${A.d(`after ${Math.round(r.elapsedMs / 1000)}s — last: ${r.lastDetail}`)}`);
      return r.ok ? 0 : 1;
    }

    case "run": {
      const { rest: pos } = parseFlags(rest, [], [], true);
      const [name] = pos;
      // `fleet run <host> <cmd>` and `fleet run <host> <script>` are the commonest wrong guesses: name exec.
      let hostFirst = false;
      if (name && !cfg.recipes?.[name]) try { resolveHosts(cfg, name); hostFirst = true; } catch { /* not a selector */ }
      if (!name || pos.length !== 1 || hostFirst) {
        const scriptExt = /\.(sh|bash|py|ps1|js|ts|rb|pl)$/i;
        // After a host only the program word counts, so `tasklist /v` is not a script.
        const program = pos[1];
        const script = hostFirst && program !== undefined && (scriptExt.test(program) || await Bun.file(program).exists()) ? program : undefined;
        die("usage: fleet run <recipe>" + (hostFirst
          ? `\n  run executes a named recipe, and '${name}' is a host. To run a command on it: fleet exec ${name} -- ${pos.length > 1 ? pos.slice(1).join(" ") : "<cmd…>"}`
            + (script ? `\n  To run a local script on it: fleet exec --script ${script} ${name}` : "")
          : pos.some((p) => scriptExt.test(p) || p.includes("/")) ? "\n  run executes a named recipe. To run a local script on a host: fleet exec --script <file> <host>" : ""));
      }
      const steps = cfg.recipes?.[name!];
      if (!steps) die(`unknown recipe '${name}' (have: ${Object.keys(cfg.recipes ?? {}).join(", ") || "none"})${didYouMean(name!, Object.keys(cfg.recipes ?? {}))}`
        + (await Bun.file(name!).exists() ? `\n  run executes a named recipe. To run this local script on a host: fleet exec --script ${name} <host>` : ""));
      console.log(A.c(`▶ recipe ${name} (${steps!.length} steps)`));
      const run = await runRecipe(cfg, name!, {
        onStepStart: (i, total, step) => console.log(A.d(`\n[${i + 1}/${total}] fleet ${step}`)),
        onStepDone: (sr) => sr.results.forEach(printResult),
      });
      if (!run.ok) { console.error(A.r(`step failed — stopping`)); return 1; }
      console.log(A.g(`\n✓ ${name} complete`));
      return 0;
    }

    case "deploy": {
      const { flags, rest: pos } = parseFlags(rest, ["--json", "--no-restart"], ["--restart"]);
      const json = flags["--json"] === true;
      const restartSvc = flags["--restart"] as string | undefined;
      const noRestart = flags["--no-restart"] === true;
      if (restartSvc && noRestart)
        die("choose either --restart <svc> or --no-restart, not both");
      const [sel] = pos;
      if (!sel || pos.length !== 1) die("usage: fleet deploy <sel> [--restart <svc> | --no-restart]");
      const restart = noRestart ? false : (restartSvc ?? true);
      (json ? console.error : console.log)(A.d(`◎ building + shipping fleet → ${sel} …`));
      const results = await deployHosts(cfg, await routeSelector(cfg, sel!), { restart });
      if (json) { console.log(JSON.stringify(results, null, 2)); return results.some((r) => !r.ok) ? 1 : 0; }
      for (const r of results) {
        if (r.ok) console.log(`${A.g("●")} ${A.b(r.host)} ${A.d("→ " + r.result.stdout.trimEnd().split("\n").pop())}${r.unlocked ? " " + A.y("unlocked (no bun.lock shipped)") : ""}`);
        else { console.log(`${A.r("✗")} ${A.b(r.host)} ${A.d("deploy failed")}`); printResult(r.result); }
        for (const a of r.restarted ?? [])
          console.log(`  ${a.result.ok ? A.g("↻") : A.r("✗")} ${A.d("restarted " + a.service + " (" + a.type + ")")}`);
      }
      return results.some((r) => !r.ok) ? 1 : 0;
    }

    case "tools": {
      const options = parseFlags(rest, ["--json", "--no-skill", "--all"], ["--max-parallel"]);
      const json = options.flags["--json"] === true;
      const sub = options.rest.shift() ?? "status";
      if (!["list", "status", "sync", "stamp"].includes(sub)) die("usage: fleet tools [status|sync|list|stamp] …");
      for (const flag of Object.keys(options.flags))
        if (flag !== "--json" && sub !== "sync") die(`${flag} is only valid with tools sync`);
      const maxArgs = sub === "list" ? 0 : sub === "stamp" || (sub === "sync" && options.flags["--all"]) ? 1 : 2;
      if (options.rest.length > maxArgs) die(`too many arguments for tools ${sub}; try fleet tools --help`);
      const known = Object.keys(cfg.tools ?? {});
      if (!known.length) die("no `tools` block in fleet.config.json — nothing to track");

      if (sub === "list") {
        const fingerprints = await fingerprintTools(cfg, known);
        if (json) {
          console.log(JSON.stringify(fingerprints.map((fp, index) => fp instanceof Error
            ? { name: known[index], error: fp.message } : fp), null, 2));
          return fingerprints.some((fp) => fp instanceof Error) ? 1 : 0;
        }
        let failed = 0;
        for (let index = 0; index < known.length; index++) {
          const name = known[index]!;
          const fp = fingerprints[index]!;
          if (fp instanceof Error) { failed++; console.log(`${A.r("✗")} ${A.b(name.padEnd(12))} ${A.d(fp.message)}`); continue; }
          console.log(`${A.g("●")} ${A.b(name.padEnd(12))} ${A.c(fp.version.padEnd(9))} ${A.d(fp.hash)} ${A.d(`${fp.files} files · ${fp.root}${fp.skillPath ? " · skill" : ""}`)}${fp.unlocked ? " " + A.y("· unlocked (no bun.lock)") : ""}`);
        }
        return failed ? 1 : 0;
      }

      if (sub === "status") {
        // `fleet tools status [tool] [sel]` — both optional. With two words the
        // first must be a tool. A lone word is a tool if it names one, else a
        // selector; a word that names both a tool and a host/route/machine is ambiguous.
        const args = options.rest;
        const toolList = "(tools: " + known.join(", ") + ")";
        if (args.length > 1 && !known.includes(args[0]!))
          die("unknown tool '" + args[0] + "' in 'fleet tools status <tool> <sel>' " + toolList + didYouMean(args[0]!, known));
        if (args.length === 1) {
          const word = args[0]!;
          const selector = word.split(",").map((t) => t.trim()).filter(Boolean).every((t) => t === "all" || t === "*"
            || t.startsWith("@") || t.startsWith("dt:") || !!cfg.hosts[t] || !!cfg.routes?.[t] || !!cfg.machines?.[t]);
          if (known.includes(word) && selector)
            die(`'${word}' names both a tool and a host; use 'fleet tools status ${word} <sel>' for the tool or 'fleet tools status ${word},' for the host`);
          if (!known.includes(word) && !selector)
            die(`'${word}' is neither a tool ${toolList} nor a host, group, route or machine`);
        }
        const tools = args[0] && known.includes(args[0]) ? [args.shift()!] : known;
        // No selector → each tool checks its own configured hosts (see toolsStatus).
        const rows = await toolsStatus(cfg, tools, args[0] ? await routeSelector(cfg, args[0]) : undefined);
        if (json) { console.log(JSON.stringify(rows, null, 2)); return rows.some((r) => r.state !== "current") ? 1 : 0; }
        for (const tool of tools) {
          const mine = rows.filter((r) => r.tool === tool);
          const local = mine[0]?.local;
          if (!local) continue;
          console.log(`${A.b(tool.padEnd(12))} ${A.c(local.version.padEnd(9))} ${A.d(local.hash)}`);
          for (const r of mine) {
            const mark = r.state === "current" ? A.g("✓") : r.state === "stale" ? A.y("✗") : r.state === "missing" ? A.d("·") : A.r("?");
            const detail = r.state === "current" ? A.d("in sync" + (r.remote?.syncedAt ? ` · ${r.remote.syncedAt.slice(0, 10)}` : ""))
              : r.state === "stale" ? A.y(`stale — has ${r.remote!.version}/${r.remote!.hash}${r.remote!.syncedAt ? ` from ${r.remote!.syncedAt.slice(0, 10)}` : ""}`)
              : r.state === "missing" ? A.d("not installed")
              : A.r(`unreachable — ${(r.error ?? "").split("\n")[0]}`);
            console.log(`  ${mark} ${A.b(r.host.padEnd(14))} ${detail}`);
          }
        }
        return rows.some((r) => r.state !== "current") ? 1 : 0;
      }

      if (sub === "sync") {
        const noSkill = options.flags["--no-skill"] === true;
        const all = options.flags["--all"] === true;
        const requestedMaxParallel = options.flags["--max-parallel"] as string | undefined;
        const args = options.rest;
        const tools = all ? known : (args[0] && known.includes(args[0]) ? [args.shift()!] : null);
        if (!tools) die(`usage: fleet tools sync <tool|--all> <sel> [--no-skill] [--max-parallel N]   (tools: ${known.join(", ")})`);
        const sel = args[0] ?? (!all && tools.length === 1 ? cfg.tools?.[tools[0]!]?.hosts : undefined);
        if (!sel) die("fleet tools sync needs a selector (or a `hosts` default on the tool)");
        const maxParallel = toolSyncParallelism(tools.length, requestedMaxParallel, cfg);
        const routed = await routeSelector(cfg, sel);
        // Refuse the whole sync up front, not once per tool block.
        assertFeature(resolveHosts(cfg, routed), "deploy", cfg);
        const blocks = tools.length > 1
          ? await syncTools(cfg, tools, routed, { skill: !noSkill, maxParallel })
          : [{ tool: tools[0]!, results: await syncTool(cfg, tools[0]!, routed, { skill: !noSkill }) }];
        const bad = blocks.reduce(
          (count, block) => count + (block.error ? 1 : block.results.filter((result) => !result.ok).length),
          0,
        );
        if (json) {
          console.log(serializeToolSyncResults(blocks, all));
          return bad ? 1 : 0;
        }
        for (const block of blocks) {
          console.log(A.d(`◎ ${block.tool} → ${sel} …`));
          if (block.error) {
            // Every line: a secret refusal lists each file and rule.
            console.log(`${A.r("✗")} ${A.b(block.tool.padEnd(14))} ${A.d(block.error.replace(/\n/g, "\n  "))}`);
            continue;
          }
          for (const result of block.results) {
            if (result.ok) console.log(`${A.g("●")} ${A.b(result.host.padEnd(14))} ${A.d(`${result.version}/${result.hash} → ${result.dir}${result.skill ? " + skill" : ""}`)}${result.unlocked ? " " + A.y("unlocked (no bun.lock shipped)") : ""}`);
            else console.log(`${A.r("✗")} ${A.b(result.host.padEnd(14))} ${A.d((result.error ?? "failed").split("\n")[0] ?? "failed")}`);
          }
        }
        return bad ? 1 : 0;
      }

      if (sub === "stamp") {
        // Write the current version + today's date into each skill's frontmatter.
        const args = options.rest;
        if (args[0] && !known.includes(args[0])) die(`unknown tool '${args[0]}'${didYouMean(args[0], known)}`);
        const tools = args[0] && known.includes(args[0]) ? [args[0]!] : known;
        const today = new Date().toISOString().slice(0, 10);
        let failed = 0;
        const rows: { tool: string; changed?: boolean; version?: string; date?: string; error?: string; skipped?: string }[] = [];
        for (const tool of tools) {
          let fp;
          try { fp = await fingerprint(cfg, tool); }
          catch (error) {
            failed++;
            const message = error instanceof Error ? error.message : String(error);
            rows.push({ tool, error: message });
            if (!json) console.error(`${A.r("✗")} ${A.b(tool.padEnd(12))} ${A.d(message)}`);
            continue;
          }
          if (!fp.skillPath) {
            rows.push({ tool, skipped: "no skill" });
            if (!json) console.log(`${A.d("·")} ${A.b(tool.padEnd(12))} ${A.d("no skill")}`);
            continue;
          }
          const changed = await stampSkill(fp.skillPath, fp.version, today);
          rows.push({ tool, changed, version: fp.version, date: today });
          if (!json) console.log(`${changed ? A.g("●") : A.d("·")} ${A.b(tool.padEnd(12))} ${A.d(`v${fp.version} · ${today}${changed ? "" : " (unchanged)"}`)}`);
        }
        if (json) console.log(JSON.stringify(rows, null, 2));
        return failed ? 1 : 0;
      }

      return die("usage: fleet tools [status|sync|list|stamp] …");
    }

    case "skills": {
      const options = parseFlags(rest, ["--json", "--all", "--force", "--dry-run"], []);
      const json = options.flags["--json"] === true;
      const sub = options.rest.shift() ?? "status";
      if (!["list", "status", "sync"].includes(sub)) die("usage: fleet skills [list|status|sync] …");
      for (const flag of Object.keys(options.flags))
        if (flag !== "--json" && sub !== "sync") die(`${flag} is only valid with skills sync`);
      const all = options.flags["--all"] === true;
      const maxArgs = sub === "list" ? 0 : sub === "sync" && all ? 1 : 2;
      if (options.rest.length > maxArgs) die(`too many arguments for skills ${sub}; try fleet skills --help`);
      const known = Object.keys(cfg.skills ?? {});
      if (!known.length) die("no `skills` block in fleet.config.json — nothing to sync");
      const resolveSelector = (sel: string) => routeSelector(cfg, sel);
      const short = (hash?: string) => (hash ?? "").slice(0, 12);

      if (sub === "list") {
        const toolOwned = await toolOwnedSkills(cfg);
        const selections = await Promise.all(known.map((set) => selectSkills(cfg, set, { toolOwned })
          .catch((error: unknown) => ({ set, error: error instanceof Error ? error.message : String(error) }))));
        if (json) {
          console.log(JSON.stringify(selections, null, 2));
          return selections.some((s) => "error" in s) ? 1 : 0;
        }
        for (const s of selections) {
          if ("error" in s) { console.log(`${A.r("✗")} ${A.b(s.set)} ${A.d(s.error)}`); continue; }
          console.log(`${A.b(s.set)} ${A.d(`→ ${s.hosts} · ${s.root} · ${s.skills.length} skill${s.skills.length === 1 ? "" : "s"}`)}`);
          for (const skill of s.skills)
            console.log(`  ${A.g("●")} ${A.b(skill.name.padEnd(24))} ${A.d(`${short(skill.hash)} · ${skill.files} files`)}`);
          for (const owned of s.toolOwned)
            console.log(`  ${A.d("·")} ${A.b(owned.name.padEnd(24))} ${A.d(`shipped by fleet tools sync ${owned.tool}; excluded here`)}`);
          for (const name of s.invalid)
            console.log(`  ${A.y("!")} ${A.b(name.padEnd(24))} ${A.y("name has characters fleet will not ship; excluded")}`);
          for (const pattern of s.unmatched)
            console.log(`  ${A.y("!")} ${A.y(`include '${pattern}' matches no skill under ${s.root}`)}`);
        }
        return selections.some((s) => "error" in s) ? 1 : 0;
      }

      if (sub === "status") {
        // `fleet skills status [set] [sel]`: a lone word is a set if it names one,
        // else a selector; a word naming both is ambiguous.
        const args = options.rest;
        const setList = `(sets: ${known.join(", ")})`;
        if (args.length > 1 && !known.includes(args[0]!))
          die(`unknown skill set '${args[0]}' in 'fleet skills status <set> <sel>' ${setList}${didYouMean(args[0]!, known)}`);
        if (args.length === 1) {
          const word = args[0]!;
          const selector = word.split(",").map((t) => t.trim()).filter(Boolean).every((t) => t === "all" || t === "*"
            || t.startsWith("@") || t.startsWith("dt:") || !!cfg.hosts[t] || !!cfg.routes?.[t] || !!cfg.machines?.[t]);
          if (known.includes(word) && selector)
            die(`'${word}' names both a skill set and a host; use 'fleet skills status ${word} <sel>' for the set or 'fleet skills status ${word},' for the host`);
          if (!known.includes(word) && !selector)
            die(`'${word}' is neither a skill set ${setList} nor a host, group, route or machine`);
        }
        const sets = args[0] && known.includes(args[0]) ? [args.shift()!] : known;
        const rows = await skillsStatus(cfg, sets, args[0], { resolveSelector });
        const failed = rows.some((r) => r.state !== "current" && r.state !== "orphan");
        if (json) { console.log(JSON.stringify(rows, null, 2)); return failed ? 1 : 0; }
        const describe = (r: SkillStatusRow): string => {
          const remote = r.copies?.find((c) => c.root === ".agents")?.hash;
          const synced = r.manifest?.syncedAt ? ` · synced ${r.manifest.syncedAt.slice(0, 10)}` : "";
          switch (r.state) {
            case "current": return A.g("✓ ") + A.d(`current · ${short(r.source)}${r.adopt ? " · not yet recorded; sync adopts it" : synced}`);
            case "stale": return A.y("✗ ") + A.y(`stale — host has ${short(remote) || "a partial install"}${synced}; sync updates it`);
            case "drifted": return A.r("! ") + A.r(`drifted — edited on the host since the last sync; sync --force overwrites`);
            case "unmanaged": return A.r("! ") + A.r(`unmanaged — present without a manifest entry and different; sync --force overwrites`);
            case "missing": return A.d("· not installed");
            case "orphan": return A.d(`○ orphan — set ${r.set} no longer ships it; left in place`);
            default: return A.r(`? unreachable — ${(r.error ?? "").split("\n")[0]}`);
          }
        };
        for (const set of sets) {
          const mine = rows.filter((r) => r.set === set);
          console.log(A.b(set));
          for (const host of [...new Set(mine.map((r) => r.host))]) {
            console.log(`  ${A.b(host)}`);
            for (const r of mine.filter((row) => row.host === host)) console.log(`    ${A.b(r.skill.padEnd(24))} ${describe(r)}`);
          }
        }
        for (const r of rows.filter((row) => !known.includes(row.set)))
          console.log(`  ${A.b(r.host)} ${A.b(r.skill.padEnd(24))} ${describe(r)}`);
        return failed ? 1 : 0;
      }

      // sync
      const args = options.rest;
      const sets = all ? known : args[0] && known.includes(args[0]) ? [args.shift()!] : null;
      if (!sets) die(`usage: fleet skills sync <set|--all> [<sel>] [--force] [--dry-run] [--json]   (sets: ${known.join(", ")})${args[0] ? didYouMean(args[0], known) : ""}`);
      const force = options.flags["--force"] === true;
      const dryRun = options.flags["--dry-run"] === true;
      const blocks: { set: string; results: SkillSyncHostResult[]; error?: string }[] = [];
      // Sets run one after another: each holds the same per-host install lock.
      for (const set of sets) {
        try {
          blocks.push({ set, results: await syncSkills(cfg, set, args[0], { force, dryRun }, { resolveSelector }) });
        } catch (error) {
          if (!all) throw error;
          blocks.push({ set, results: [], error: error instanceof Error ? error.message : String(error) });
        }
      }
      const bad = blocks.some((b) => b.error || b.results.some((r) => !r.ok));
      if (json) {
        console.log(JSON.stringify(all ? blocks : blocks[0]!.results, null, 2));
        return bad ? 1 : 0;
      }
      const verb = { apply: dryRun ? "would apply" : "applied", keep: "current", adopt: dryRun ? "would record" : "recorded", held: "held" };
      for (const block of blocks) {
        console.log(A.d(`◎ ${block.set}${dryRun ? " (dry run)" : ""} → ${args[0] ?? cfg.skills![block.set]!.hosts} …`));
        if (block.error) { console.log(`${A.r("✗")} ${A.d(block.error.replace(/\n/g, "\n  "))}`); continue; }
        for (const r of block.results) {
          const count = (action: string) => r.items.filter((i) => i.action === action).length;
          const summary = [`${count("apply")} ${verb.apply}`, `${count("keep")} current`, `${count("adopt")} ${verb.adopt}`, `${count("held")} held`].join(" · ");
          console.log(`${r.ok ? A.g("●") : A.r("✗")} ${A.b(r.host.padEnd(14))} ${A.d(summary)}${r.error ? " " + A.r(r.error.split("\n")[0] ?? "") : ""}`);
          for (const item of r.items) {
            if (item.action === "keep") continue;
            const line = item.ok === false ? A.r(`failed — ${item.error ?? "not applied"}`)
              : item.action === "held" ? A.y(`held (${item.state}) — ${item.reason ?? ""}`)
                : A.d(`${verb[item.action]} (${item.state})`);
            console.log(`    ${A.b(item.skill.padEnd(24))} ${line}`);
          }
          for (const orphan of r.orphans) console.log(`    ${A.b(orphan.padEnd(24))} ${A.d("orphan — no longer selected; left in place")}`);
        }
      }
      return bad ? 1 : 0;
    }

    case "completion": {
      const { rest: pos } = parseFlags(rest, [], []);
      const shell = pos[0] ?? "bash";
      if (pos.length > 1 || (shell !== "bash" && shell !== "zsh")) die("usage: fleet completion [bash|zsh]");
      console.log(completionScript(cfg, shell));
      return 0;
    }

    case "__remote-win-transport": {
      const [host, nonce] = rest;
      return host && nonce && rest.length === 2 ? await runRemoteWinTransport(cfg, host, nonce) : 2;
    }

    case "__win-session-transport": {
      const host = rest[0] ? cfg.hosts[rest[0]] : undefined;
      return host ? await runWinSessionTransport(host) : 2;
    }
    case "__win-session": {
      // The kept-open PowerShell broker that exec starts for a Windows host.
      const [name] = rest;
      const host = name ? cfg.hosts[name] : undefined;
      if (!host) return 2;
      if (!await runWinSessionBroker(host)) return 0;
      return await new Promise<number>(() => {});   // serves until idle
    }

    case "__computer-tidy": {
      const { tidyRecord } = await import("./computer-hosts.ts");
      if (rest[0]) await tidyRecord(rest[0], async () => cfg);
      return 0;
    }

    case "__proxy-connect":
      // ssh's ProxyCommand child. stdout IS the tunnel — nothing may be printed
      // to it, ever. Diagnostics go to stderr and the exit code names the leg.
      return await proxyConnectMain(rest);

    case "proxy": {
      const [sub = "list", ...subRest] = rest;
      if (sub === "drop") {
        const { rest: pos } = parseFlags(subRest, [], []);
        const [sel] = pos;
        if (!sel || pos.length !== 1) die("usage: fleet proxy drop <sel>");
        const dropped = await dropMasters(cfg, await routeSelector(cfg, sel));
        for (const d of dropped) console.log(`${d.dropped ? A.g("●") : A.d("○")} ${A.b(d.host.padEnd(10))} ${A.d(d.detail)}`);
        return 0;
      }
      const { flags, rest: pos } = parseFlags(subRest, ["--json"], []);
      const json = flags["--json"] === true;
      if (sub === "check") {
        for (const name of pos) if (!cfg.proxies?.[name] && !name.includes("://"))
          die(`unknown proxy: ${name} (have: ${Object.keys(cfg.proxies ?? {}).join(", ") || "none"})${didYouMean(name, Object.keys(cfg.proxies ?? {}))}`);
        const checks = await proxyChecks(cfg, pos);
        if (json) { console.log(JSON.stringify(checks, null, 2)); return checks.every((c) => c.reachable && (c.verify?.ok ?? true)) ? 0 : 1; }
        if (!checks.length) { console.log(A.d("no proxies configured")); return 0; }
        for (const c of checks) {
          console.log(`${c.reachable ? A.g("●") : A.r("○")} ${A.b(c.name.padEnd(18))} ${A.d(c.endpoint.padEnd(24))} ${c.reachable ? A.d("reachable") : A.r("unreachable")}`);
          if (c.verify) console.log(`    ${c.verify.ok ? A.g("✓") : A.r("✗")} ${A.d(c.verify.url)} → ${c.verify.observed ?? A.r(c.verify.error ?? "no response")}`
            + (c.verify.expect ? A.d(` (expect ${c.verify.expect})`) : ""));
        }
        return checks.every((c) => c.reachable && (c.verify?.ok ?? true)) ? 0 : 1;
      }
      if (sub !== "list" || pos.length) die("usage: fleet proxy [list] [--json] | check [name…] [--json] | drop <sel>");
      const rows = proxyRows(cfg);
      if (json) { console.log(JSON.stringify(rows, null, 2)); return 0; }
      if (!rows.length) { console.log(A.d("no proxies configured — add a `proxies` entry to fleet.config.json")); return 0; }
      for (const r of rows)
        console.log(`${A.b(r.name.padEnd(18))} ${A.d(`${r.type}/${r.dns}`.padEnd(14))} ${A.d(r.endpoint.padEnd(24))}`
          + `${r.auth ? A.y("auth ") : A.d("     ")}${r.isDefault ? A.c("default ") : ""}${A.d(r.hosts.join(", ") || "no hosts")}`);
      return 0;
    }

    case "doctor": {
      const { flags, rest: pos } = parseFlags(rest, ["--json"], []);
      const json = flags["--json"] === true;
      const [sel] = pos;
      if (!sel || pos.length !== 1) die("usage: fleet doctor <host>");
      const d = await diagnose(cfg, await routeSelector(cfg, sel!));
      if (json) { console.log(JSON.stringify(d, null, 2)); return d.sshUp ? 0 : 1; }
      const head = d.sshUp ? A.g(`● ${d.host} reachable`) : A.r(`○ ${d.host} unreachable`);
      console.log(`${head} ${A.d(`· ${d.os} · ssh ${d.ssh} · ${d.ms}ms`)}`);
      if (d.proxy) {
        const c = d.proxyCheck;
        const dot = c?.reachable ? A.g("●") : A.r("○");
        console.log(`  ${dot} proxy ${A.b(d.proxy)} ${A.d(c ? c.endpoint : "")} ${c?.reachable ? A.d("reachable") : A.r("unreachable")}`);
        if (c?.verify) console.log(`    ${c.verify.ok ? A.g("✓") : A.r("✗")} ${A.d(c.verify.url)} → ${c.verify.observed ?? A.r(c.verify.error ?? "no response")}`
          + (c.verify.expect ? A.d(` (expect ${c.verify.expect})`) : ""));
        if (d.proxyCommand) console.log(`    ${A.d("ProxyCommand: " + d.proxyCommand)}`);
      }
      if (d.health) console.log(`  ${d.httpUp ? A.g("● health ok") : A.r("○ health down")} ${A.d(d.health)}`);
      if (d.services.length) console.log(`  ${A.d("services: " + d.services.join(", "))}`);
      for (const w of d.identity) console.log(`  ${A.y("⚠ " + w)}`);
      if (!d.sshUp) {
        console.log(`  ${A.y("reason:")} ${d.reason}`);
        for (const h of d.hints) console.log(`    ${A.d("→ " + h)}`);
      }
      return d.sshUp ? 0 : 1;
    }

    case "find": {
      const { flags, rest: pos } = parseFlags(rest, ["--json"], ["--from"]);
      const [query] = pos;
      if (!query || pos.length !== 1) die("usage: fleet find <machine|mac> [--from <linux host on the LAN>] [--json]");
      const r = await findHost(cfg, query, { from: typeof flags["--from"] === "string" ? flags["--from"] : undefined });
      if (flags["--json"] === true) { console.log(JSON.stringify(r, null, 2)); return r.hits.length ? 0 : 1; }
      if (r.swept.length) console.error(A.d(`not in ${r.from ? r.from + "'s" : "the"} ARP table; swept ${r.swept.join(", ")}`));
      if (!r.hits.length) { console.log(`${A.r("○")} ${r.mac} is not on ${r.swept.join(", ") || "any local subnet"}`); return 1; }
      for (const h of r.hits) console.log(`${A.g("●")} ${A.b(h.ip)} ${A.d(h.mac)}`);
      for (const st of r.stale) console.log(`  ${A.y("⚠")} hosts.${st.host} reaches ${st.address}, not ${r.hits.map((h) => h.ip).join(" or ")}; update its ssh HostName`);
      return 0;
    }

    case "drop": {
      const { rest: pos } = parseFlags(rest, [], []);
      const [sel] = pos;
      if (!sel || pos.length !== 1) die("usage: fleet drop <sel>");
      for (const d of await dropMasters(cfg, await routeSelector(cfg, sel)))
        console.log(`${d.dropped ? A.g("●") : A.d("○")} ${A.b(d.host.padEnd(10))} ${A.d(d.detail)}`);
      return 0;
    }

    case "session": {
      const { flags, rest: pos } = parseFlags(rest, ["--json"], []);
      const [sel] = pos;
      if (!sel || pos.length !== 1) die("usage: fleet session <sel> [--json]");
      const states = await sessionStates(cfg, await routeSelector(cfg, sel));
      if (flags["--json"] === true) { console.log(JSON.stringify(states, null, 2)); return states.some((s) => s.error) ? 1 : 0; }
      for (const s of states) {
        if (s.error) { console.log(`${A.r("○")} ${A.b(s.host)} ${A.r(s.error)}`); continue; }
        const dot = s.state === "logged-in" ? A.g("●") : s.state === "locked" ? A.y("▲") : A.d("○");
        const parts = [s.state, s.user && `user ${s.user}`, `idle ${formatIdle(s.idleSeconds)}`];
        if (s.displays?.length) {
          const off = s.displays.filter((d) => d.on === false).map((d) => d.name);
          parts.push(off.length === s.displays.length ? "displays off" : off.length ? `off: ${off.join(", ")}` : "displays on");
        }
        console.log(`${dot} ${A.b(s.host)} ${parts.filter(Boolean).join(A.d(" · "))}${s.lock ? A.d(` (${s.lock})`) : ""}`);
        for (const n of s.notes) console.log(A.d(`    ${n}`));
      }
      return states.some((s) => s.error) ? 1 : 0;
    }

    case "hostkey": {
      const { flags, rest: pos } = parseFlags(rest, ["--pin", "--json"], []);
      const [name] = pos;
      if (!name || pos.length !== 1) die("usage: fleet hostkey <host> [--pin] [--json]");
      const r = await hostKey(cfg, name, { pin: flags["--pin"] === true });
      if (flags["--json"] === true) { console.log(JSON.stringify(r, null, 2)); return r.matches ? 0 : 1; }
      const fp = (k: string) => k.split(" ")[0] + " …" + k.split(" ")[1]!.slice(-12);
      console.log(`${A.b(r.host)} ${A.d(`alias ${r.alias} · ${r.address}${r.banner ? " · " + r.banner : ""}`)}`);
      for (const k of r.presented) console.log(`  ${r.pinned.includes(k) ? A.g("✓") : A.y("·")} ${A.d("presented")} ${fp(k)}`);
      for (const k of r.pinned.filter((k) => !r.presented.includes(k))) console.log(`  ${A.d("· pinned   ")} ${fp(k)}`);
      for (const o of r.owners) console.log(`  ${A.r("✗")} ${fp(o.key)} ${A.r("already belongs to " + o.name)}`);
      if (r.pinnedNow) console.log(`${A.g("●")} pinned ${r.presented.length} key(s) under ${r.alias}`);
      else if (r.matches) console.log(`${A.g("●")} the pinned key matches`);
      else console.log(`${A.y("○")} not pinned; ${r.owners.length ? "a different boot is up" : `run fleet hostkey ${r.host} --pin while this boot is live`}`);
      return r.matches ? 0 : 1;
    }

    case "ssh": {
      const { rest: pos } = parseFlags(rest, [], []);
      const [sel] = pos;
      if (!sel || pos.length !== 1) die("usage: fleet ssh <host>");
      const host = resolveHosts(cfg, await routeSelector(cfg, sel))[0]!;
      assertFeature([host], "exec", cfg);
      return await sshInteractive(host);
    }

    case "script": return die("there is no fleet script; run a local file with fleet exec --script <file|-> <sel> [ARG…]");
    case "job": return dispatch("jobs", rest, cfg);
    default: return die(`unknown command: ${command} (try: fleet help)${didYouMean(command, SUBCOMMANDS)}`);
  }
}

async function topLoop(cfg: FleetConfig, host: string): Promise<number> {
  process.stdout.write("\x1b[?25l");                       // hide cursor
  const restore = () => { process.stdout.write("\x1b[?25h\x1b[0m\n"); };
  process.on("SIGINT", () => { restore(); process.exit(0); });
  const draw = async () => {
    let out = "\x1b[2J\x1b[H";
    let n: any;
    try { n = (await fetchDashboard(cfg)).nodes?.[host]; }
    catch (e) { process.stdout.write(out + A.r((e as Error).message)); return; }
    if (!n) { out += A.r(`no data for ${host}`); process.stdout.write(out); return; }
    const mem = n.mem ?? {}, disk = (n.disks ?? [])[0] ?? {}, gpu = (n.gpu ?? [])[0];
    out += `${A.b(host)} ${A.d(`${n.os_short ?? ""} · ${n.ncpu ?? "?"} cores · ↑ ${Math.floor((n.uptime_s ?? 0) / 3600)}h`)}  ${A.d(new Date().toLocaleTimeString())}\n\n`;
    const cores = (n.cpu_cores ?? []).map((c: number) => heat(c, blk(c))).join("");
    out += `${A.d("cpu")} ${heat(n.cpu_pct, ((n.cpu_pct ?? "—") + "%").padEnd(6))} ${cores}\n`;
    out += `${A.d("mem")} ${heat(mem.pct, ((mem.pct ?? "—") + "%").padEnd(6))} ${A.d(((mem.used_mb / 1024) || 0).toFixed(1) + "/" + ((mem.total_mb / 1024) || 0).toFixed(0) + "g")}\n`;
    out += `${A.d("dsk")} ${heat(disk.pct, ((disk.pct ?? "—") + "%").padEnd(6))} ${A.d((disk.used_gb ?? 0).toFixed(0) + "/" + (disk.total_gb ?? 0).toFixed(0) + "g")}\n`;
    if (gpu) out += `${A.d("gpu")} ${heat(gpu.util, ((gpu.util | 0) + "%").padEnd(6))} ${A.c(gpu.name)} ${A.d((gpu.temp | 0) + "°c · " + (gpu.power | 0) + "w · " + (gpu.mem_used_mb / 1024).toFixed(1) + "/" + (gpu.mem_total_mb / 1024).toFixed(0) + "g")}\n`;
    out += `\n${A.d("  cpu    mem   pid    process")}\n`;
    for (const p of (n.procs ?? []).slice(0, 14)) {
      const m = p.mem_mb >= 1024 ? (p.mem_mb / 1024).toFixed(1) + "g" : Math.round(p.mem_mb ?? 0) + "m";
      out += `  ${heat(p.cpu, ((p.cpu == null ? "—" : p.cpu + "%")).padEnd(6))} ${(m).padEnd(6)} ${A.d((p.pid + "").padEnd(6))} ${p.name}\n`;
    }
    out += A.d("\n  ctrl-c to exit");
    process.stdout.write(out);
  };
  // sequential loop (not setInterval): a slow dashboard fetch can't pile up
  // overlapping draws that interleave escape sequences
  for (;;) {
    await draw();
    await Bun.sleep(2000);
  }
}

/** Bun 1.4 cuts piped `console.log` output at 64 KiB once anything has touched
 *  `process.stdout` (reading `isTTY`, adding an error listener), and a buffered
 *  `process.stdout.write` can land after a later sync write. Send both through
 *  one blocking writer on fd 1 so piped `--json` arrives whole and in order. */
export function installSyncStdout(): void {
  const out = (chunk: string | Uint8Array): void => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
    for (let off = 0; off < buf.length;) {
      try { off += writeSync(1, buf, off); }
      catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EAGAIN") { Bun.sleepSync(1); continue; }
        if (code === "EPIPE") process.exit(0);
        throw e;
      }
    }
  };
  console.log = (...args: unknown[]) => out(format(...args) + "\n");
  process.stdout.write = ((chunk: string | Uint8Array, enc?: unknown, cb?: unknown) => {
    out(chunk);
    const done = typeof enc === "function" ? enc : cb;
    if (typeof done === "function") done();
    return true;
  }) as typeof process.stdout.write;
}

if (import.meta.main) {
  const [, , command, ...rest] = process.argv;
  jsonFailureCommand = fleetJsonCommand(command, rest);
  // Internal byte pipes (ssh ProxyCommand, the Windows session broker) keep the stream.
  if (!command?.startsWith("__") && command !== "mcp") installSyncStdout();
  Promise.resolve().then(async () => {
    const help = helpText(command ? [command, ...rest] : [], COLOR);
    if (help !== undefined) { console.log(help); return 0; }
    failurePhase = "config";
    const config = await loadConfig();
    failurePhase = "command";
    if (command === "mcp") {
      if (rest.length !== 1 || rest[0] !== "cu") die("usage: fleet mcp cu");
      const { serveCu } = await import("./mcp-cu.ts");
      serveCu(config);
      return 0;
    }
    return dispatch(command, rest, config);
  })
    .then((code) => { process.exitCode = code; })
    .catch((e) => die(e.message));
}
