import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sameRole, type CuElement } from "./core.ts";

export const CU_TREE_MAX_CONTEXT = 6;
export const CU_TREE_DEFAULT_SUBTREE_CAP = 40;
export const CU_TREE_CACHE_TTL_MS = 30 * 60 * 1000;
const CU_TREE_CACHE_MAX_FILES = 64;
const CU_TREE_FILE_PREFIX = "fleet-cutree-";
const CU_TREE_FILE_RE = /^fleet-cutree-[0-9a-f]{24}\.json$/;

export interface CuTreeProjection {
  elements: CuElement[];
  matches: number;
}

export interface CuRemovedElement {
  index: number;
  role: string;
  label: string;
}

export interface CuTreeDiff {
  full: boolean;
  unchanged: boolean;
  elements: CuElement[];
  added: number[];
  changed: number[];
  removed: number[];
  removedItems: CuRemovedElement[];
  /** Per-element display marker matching `elements` order: "added", "changed", or "context". */
  marks: ("added" | "changed" | "context")[];
}

export interface CuTreeCacheScope {
  host: string;
  pid: number;
  windowId: number;
  filter?: string;
  role?: string;
  context?: number | null;
  maxElements?: number | null;
}

export interface CuTreeSnapshot {
  savedAt: number;
  host: string;
  pid: number;
  windowId: number;
  title: string;
  elements: CuElement[];
  /** Structural parent paths keyed 1:1 with `elements`, derived before any flat projection. */
  parentPaths?: string[];
}

/** Reconstruct parent indices from flat preorder `depth` values. */
export function buildDepthParents(elements: readonly CuElement[]): number[] {
  const parents = new Array<number>(elements.length).fill(-1);
  const stack: { idx: number; depth: number }[] = [];
  for (let i = 0; i < elements.length; i++) {
    const d = Math.max(0, elements[i]!.depth ?? 0);
    while (stack.length > 0 && stack.at(-1)!.depth >= d) stack.pop();
    parents[i] = stack.at(-1)?.idx ?? -1;
    stack.push({ idx: i, depth: d });
  }
  return parents;
}

/** Compute an ancestor-path signature for every element from the unprojected preorder tree. */
export function buildParentPaths(elements: readonly CuElement[]): string[] {
  const parents = buildDepthParents(elements);
  const selfSig = elements.map((e) => {
    const role = e.role.trim().replace(/^AX(?=[A-Z])/, "").toLowerCase();
    return `${role}\x1f${e.label}\x1f${e.depth ?? 0}`;
  });
  const paths = new Array<string>(elements.length);
  for (let i = 0; i < elements.length; i++) {
    const p = parents[i]!;
    paths[i] = p < 0 ? "" : paths[p] ? `${paths[p]}\x1e${selfSig[p]}` : selfSig[p]!;
  }
  return paths;
}

/** Project matching elements plus up to `context` enclosing ancestor subtrees
 *  (each capped at `maxSubtree` elements) and their ancestor chain to the root. */
export function projectCuElements(
  elements: readonly CuElement[],
  opts: { query?: string; role?: string; context: number; maxSubtree?: number },
): CuTreeProjection {
  const { query, role, context, maxSubtree = CU_TREE_DEFAULT_SUBTREE_CAP } = opts;
  if (!Number.isInteger(context) || context < 0 || context > CU_TREE_MAX_CONTEXT)
    throw new Error(`--context must be an integer from 0 to ${CU_TREE_MAX_CONTEXT} (got '${context}')`);
  if (!query && !role)
    throw new Error("--context requires a filter or --role");

  const parents = buildDepthParents(elements);
  const children: number[][] = Array.from({ length: elements.length }, () => []);
  for (let i = 0; i < parents.length; i++) {
    const p = parents[i]!;
    if (p >= 0) children[p]!.push(i);
  }

  const collectSubtree = (root: number): number[] => {
    const out: number[] = [];
    const stack = [root];
    while (stack.length > 0 && out.length <= maxSubtree) {
      const cur = stack.pop()!;
      out.push(cur);
      const kids = children[cur]!;
      for (let k = kids.length - 1; k >= 0; k--) stack.push(kids[k]!);
    }
    return out;
  };

  const q = query?.toLowerCase();
  const included = new Set<number>();
  let matches = 0;

  for (let i = 0; i < elements.length; i++) {
    const e = elements[i]!;
    if (role && !sameRole(e.role, role)) continue;
    if (q !== undefined) {
      const hit = e.label.toLowerCase().includes(q)
        || (typeof e.value === "string" && e.value.toLowerCase().includes(q))
        || e.role.toLowerCase().includes(q);
      if (!hit) continue;
    }
    matches++;
    let anchor = i;
    let group = context === 0 ? [i] : collectSubtree(i);
    for (let step = 0; step < context; step++) {
      const p = parents[anchor]!;
      if (p < 0) break;
      const widened = collectSubtree(p);
      if (widened.length > maxSubtree) break;
      anchor = p;
      group = widened;
    }
    for (const idx of group.length > maxSubtree ? [i] : group) included.add(idx);
    for (let anc = anchor; anc >= 0; anc = parents[anc]!) included.add(anc);
  }

  const projected: CuElement[] = [];
  for (let i = 0; i < elements.length; i++) {
    if (included.has(i)) projected.push(elements[i]!);
  }
  return { elements: projected, matches };
}

function elementKeys(elements: readonly CuElement[], parentPaths?: readonly string[]): string[] {
  const paths = parentPaths && parentPaths.length === elements.length ? parentPaths : buildParentPaths(elements);
  const counts = new Map<string, number>();
  return elements.map((e, i) => {
    const role = e.role.trim().replace(/^AX(?=[A-Z])/, "").toLowerCase();
    const base = `${paths[i]!}\0${role}\0${e.label}\0${e.depth ?? 0}`;
    const occ = counts.get(base) ?? 0;
    counts.set(base, occ + 1);
    return `${base}\0${occ}`;
  });
}

/** Compress integer indices into compact ranges like "1-3, 7, 9-10". */
export function formatIndexRanges(indices: readonly number[]): string {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const ranges: [number, number][] = [];
  for (const n of sorted) {
    const last = ranges.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else ranges.push([n, n]);
  }
  return ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");
}

/** Diff two snapshots of the same window using structural (parentPath, role, label, depth, occ)
 *  identity so inserted/removed siblings do not mark shifted controls as changed, while moves
 *  between distinct containers are detected. */
export function diffCuElements(
  prev: readonly CuElement[],
  curr: readonly CuElement[],
  opts: { prevParentPaths?: readonly string[]; currParentPaths?: readonly string[]; includeAncestors?: boolean } = {},
): CuTreeDiff {
  const prevKeys = elementKeys(prev, opts.prevParentPaths);
  const currKeys = elementKeys(curr, opts.currParentPaths);

  const prevMap = new Map<string, { el: CuElement; state: string }>();
  for (let i = 0; i < prev.length; i++) {
    const e = prev[i]!;
    prevMap.set(prevKeys[i]!, { el: e, state: `${e.value ?? ""}\0${e.enabled ?? ""}\0${e.selected ?? ""}\0${e.actions.join(",")}` });
  }
  const currKeySet = new Set(currKeys);

  const addedPos = new Set<number>();
  const changedPos = new Set<number>();
  const added: number[] = [];
  const changed: number[] = [];

  for (let i = 0; i < curr.length; i++) {
    const key = currKeys[i]!;
    const e = curr[i]!;
    const old = prevMap.get(key);
    if (!old) {
      addedPos.add(i);
      added.push(e.index);
    } else if (old.state !== `${e.value ?? ""}\0${e.enabled ?? ""}\0${e.selected ?? ""}\0${e.actions.join(",")}`) {
      changedPos.add(i);
      changed.push(e.index);
    }
  }

  const removed: number[] = [];
  const removedItems: CuRemovedElement[] = [];
  for (let i = 0; i < prev.length; i++) {
    if (!currKeySet.has(prevKeys[i]!)) {
      const p = prev[i]!;
      removed.push(p.index);
      removedItems.push({ index: p.index, role: p.role, label: p.label });
    }
  }

  const showPos = new Set<number>([...addedPos, ...changedPos]);
  if (opts.includeAncestors !== false) {
    const parents = buildDepthParents(curr);
    for (const pos of [...showPos]) {
      for (let anc = parents[pos]!; anc >= 0; anc = parents[anc]!) showPos.add(anc);
    }
  }

  const elements: CuElement[] = [];
  const marks: ("added" | "changed" | "context")[] = [];
  for (let i = 0; i < curr.length; i++) {
    if (!showPos.has(i)) continue;
    elements.push(curr[i]!);
    marks.push(addedPos.has(i) ? "added" : changedPos.has(i) ? "changed" : "context");
  }

  const unchanged = added.length === 0 && changed.length === 0 && removed.length === 0;
  return { full: false, unchanged, elements, added, changed, removed, removedItems, marks };
}

export function cuTreeCacheDir(override?: string): string {
  return override ?? process.env.FLEET_CU_CACHE_DIR ?? join(homedir(), ".cache", "fleet", "cu-trees");
}

export function cuTreeCacheKey(scope: CuTreeCacheScope): string {
  return createHash("sha256").update(JSON.stringify({
    host: scope.host,
    pid: scope.pid,
    windowId: scope.windowId,
    filter: scope.filter ?? "",
    role: scope.role ?? "",
    context: scope.context ?? null,
    maxElements: scope.maxElements ?? null,
  })).digest("hex").slice(0, 24);
}

function isValidCachedElement(v: unknown): v is CuElement {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const e = v as Record<string, unknown>;
  return Number.isInteger(e.index)
    && typeof e.role === "string"
    && typeof e.label === "string"
    && Array.isArray(e.actions)
    && e.actions.every((a) => typeof a === "string");
}

export function loadCuTreeSnapshot(
  scope: CuTreeCacheScope,
  opts: { cacheDir?: string; ttlMs?: number; now?: number } = {},
): CuTreeSnapshot | undefined {
  const dir = cuTreeCacheDir(opts.cacheDir);
  const file = join(dir, `${CU_TREE_FILE_PREFIX}${cuTreeCacheKey(scope)}.json`);
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as CuTreeSnapshot;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.elements) || typeof parsed.savedAt !== "number")
      return undefined;
    if (!parsed.elements.every(isValidCachedElement)) return undefined;
    if (parsed.parentPaths !== undefined && (!Array.isArray(parsed.parentPaths)
      || parsed.parentPaths.length !== parsed.elements.length
      || !parsed.parentPaths.every((p) => typeof p === "string")))
      return undefined;
    const now = opts.now ?? Date.now();
    const ttl = opts.ttlMs ?? CU_TREE_CACHE_TTL_MS;
    if (now - parsed.savedAt > ttl) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function saveCuTreeSnapshot(
  scope: CuTreeCacheScope,
  title: string,
  elements: readonly CuElement[],
  opts: { cacheDir?: string; now?: number; parentPaths?: readonly string[] } = {},
): void {
  const dir = cuTreeCacheDir(opts.cacheDir);
  let tmp: string | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Strip ephemeral tokens so cached snapshots never carry stale driver handles.
    const cleaned = elements.map(({ token: _drop, ...rest }) => rest);
    const payload: CuTreeSnapshot = {
      savedAt: opts.now ?? Date.now(),
      host: scope.host,
      pid: scope.pid,
      windowId: scope.windowId,
      title,
      elements: cleaned,
      ...(opts.parentPaths && opts.parentPaths.length === cleaned.length ? { parentPaths: [...opts.parentPaths] } : {}),
    };
    const key = cuTreeCacheKey(scope);
    const dest = join(dir, `${CU_TREE_FILE_PREFIX}${key}.json`);
    tmp = join(dir, `.${CU_TREE_FILE_PREFIX}${key}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
    writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600, flag: "wx" });
    renameSync(tmp, dest);
    tmp = undefined;

    const files = readdirSync(dir).filter((f) => CU_TREE_FILE_RE.test(f));
    if (files.length > CU_TREE_CACHE_MAX_FILES) {
      const aged = files.map((f) => {
        const p = join(dir, f);
        try { return { p, mtime: statSync(p).mtimeMs }; } catch { return { p, mtime: 0 }; }
      }).sort((a, b) => a.mtime - b.mtime);
      for (const old of aged.slice(0, files.length - CU_TREE_CACHE_MAX_FILES)) {
        try { rmSync(old.p, { force: true }); } catch { /* best-effort prune */ }
      }
    }
  } catch {
    if (tmp) { try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ } }
    // Cache persistence is best-effort and must never fail a live elements read.
  }
}
