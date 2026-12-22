/**
 * Task focus for `fleet cu elements --task`. A big window lists hundreds of
 * controls, and every row is input the calling agent must read. Each row is
 * judged on its own by Google's Gemini Decision 2 (one noul question per row),
 * and only rows it is confident the task does not need are hidden. Everything
 * fails open: no key, a timeout, or a bad answer shows every row.
 */
import { readFileSync } from "node:fs";
import type { CuElement } from "./core.ts";
import { featureRefusal, type FleetConfig, type Host } from "./config.ts";

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
const SHARD = 50;
/** Below this many rows the list is already cheap to read; focus is skipped. */
export const FOCUS_MIN_ROWS = Number(process.env.FLEET_FOCUS_MIN_ROWS) || 30;
/** A row is hidden only when the model's probability that it is needed is below this. */
export const FOCUS_FLOOR = Number(process.env.FLEET_FOCUS_FLOOR) || 0.15;

export interface FocusKeys { keys: string[]; model: string; endpoint: string; timeoutMs: number }

/** GEMINI_API_KEY, then the keys in the file FLEET_FOCUS_KEYS names, one per line. */
export function loadFocusKeys(env: NodeJS.ProcessEnv = process.env): FocusKeys | undefined {
  let lines: string[] = [];
  const path = env.FLEET_FOCUS_KEYS?.trim();
  if (path) try { lines = readFileSync(path, "utf8").split("\n"); } catch { /* no key file */ }
  const keys = [...new Set([env.GEMINI_API_KEY ?? "", ...lines].map((k) => k.trim()).filter(Boolean))];
  if (!keys.length) return undefined;
  return {
    keys,
    model: env.FLEET_FOCUS_MODEL?.trim() || "gemini-decision-2",
    endpoint: env.FLEET_FOCUS_ENDPOINT?.trim() || ENDPOINT,
    timeoutMs: Number(env.FLEET_FOCUS_TIMEOUT_MS) || 15_000,
  };
}

/** One line per control, as the judge sees it. */
export function elementLine(e: CuElement): string {
  return `${e.role} ${JSON.stringify(e.label)}`
    + (e.value !== undefined && e.value !== null && e.value !== e.label ? ` = ${JSON.stringify(String(e.value).slice(0, 60))}` : "")
    + (e.actions.length ? ` [${e.actions.join(",")}]` : "")
    + (e.enabled === false ? " disabled" : "")
    + (e.selected ? " selected" : "");
}

const RULE = "The agent needs this one row to do the task: it is a control the task acts on, text the task reads, or the way to reach them. Generic scrolling, window chrome, view switches, column headers and unrelated items are not needed unless the task is about them. Judge only this row; the others are judged separately.";

/** The rows and the rule ride once in `input`; each question only names its row, which keeps a
 *  50-row shard near 4,000 input tokens (each free key allows 50,000 a minute). */
export function focusRequest(model: string, task: string, window: string, rows: CuElement[]): Record<string, unknown> {
  const questions: Record<string, unknown> = {};
  for (const i of rows.keys()) {
    questions[`r${i}`] = { type: "noul", instructions: `Does the agent need row \`rows.r${i}\` to do \`task\`? Apply \`rule\`.` };
  }
  const listed = Object.fromEntries(rows.map((e, i) => [`r${i}`, elementLine(e)]));
  return { model, input: JSON.stringify({ task, window, rule: RULE, rows: listed }), questions };
}

/** Keep a row unless the model answered for it AND is confident it is unneeded. */
export function decideFocus(count: number, answers: Record<string, { noul?: number } | undefined>, floor = FOCUS_FLOOR): boolean[] {
  return Array.from({ length: count }, (_v, i) => {
    const p = answers[`r${i}`]?.noul;
    return typeof p !== "number" || !Number.isFinite(p) || p >= floor;
  });
}

export interface Focused { elements: CuElement[]; hidden: CuElement[]; note?: string }

/** Hide the rows the task does not need. Never throws. A `host` that refuses
 *  `ai` gets every row and nothing is sent. */
export async function focusElements(
  elements: CuElement[], task: string, window: string,
  deps: { key?: FocusKeys | null; fetch?: typeof fetch; host?: Host; cfg?: FleetConfig } = {},
): Promise<Focused> {
  const refusal = deps.host && featureRefusal(deps.host, "ai", deps.cfg);
  if (refusal) return { elements, hidden: [], note: `focus skipped: ai is disabled on ${deps.host!.name} (${refusal}); showing every row` };
  const key = deps.key === undefined ? loadFocusKeys() : deps.key ?? undefined;
  if (!key) return { elements, hidden: [], note: "no Gemini key (GEMINI_API_KEY or FLEET_FOCUS_KEYS), so nothing was hidden" };
  if (elements.length <= FOCUS_MIN_ROWS) return { elements, hidden: [] };
  const shards: CuElement[][] = [];
  for (let i = 0; i < elements.length; i += SHARD) shards.push(elements.slice(i, i + SHARD));
  try {
    const answers = await Promise.all(shards.map(async (shard, s) => {
      const body = JSON.stringify(focusRequest(key.model, task, window, shard));
      let status = 0;
      // Each free key allows 50,000 input tokens a minute: a key that answers 403 or 429 passes the
      // shard on, and shards start on different keys.
      for (let k = 0; k < key.keys.length; k++) {
        const res = await (deps.fetch ?? fetch)(key.endpoint, {
          method: "POST",
          headers: { "x-goog-api-key": key.keys[(s + k) % key.keys.length]!, "Content-Type": "application/json" },
          body,
          signal: AbortSignal.timeout(key.timeoutMs),
        });
        status = res.status;
        // Never surface the server body: it can echo the request.
        if (!res.ok) { await res.body?.cancel().catch(() => {}); if (status === 403 || status === 429) continue; break; }
        return ((await res.json()) as { answers?: Record<string, { noul?: number }> }).answers ?? {};
      }
      throw new Error(`Gemini returned ${status}`);
    }));
    const keep = shards.flatMap((shard, i) => decideFocus(shard.length, answers[i]!));
    const hidden = elements.filter((_e, i) => !keep[i]);
    if (!hidden.length || hidden.length === elements.length) return { elements, hidden: [] };
    return { elements: elements.filter((_e, i) => keep[i]), hidden, note: hiddenNote(hidden) };
  } catch (error) {
    return { elements, hidden: [], note: `focus skipped (${error instanceof Error ? error.message : String(error)}); showing every row` };
  }
}

export function hiddenNote(hidden: CuElement[]): string {
  const byRole = new Map<string, number>();
  for (const e of hidden) byRole.set(e.role || "control", (byRole.get(e.role || "control") ?? 0) + 1);
  const roles = [...byRole.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([r, n]) => `${n} ${r}`).join(", ");
  return `hid ${hidden.length} controls judged unrelated to the task (${roles}); drop --task to see them`;
}
