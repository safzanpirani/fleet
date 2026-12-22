import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CuElement } from "../src/core.ts";
import {
  buildDepthParents,
  cuTreeCacheKey,
  diffCuElements,
  formatIndexRanges,
  loadCuTreeSnapshot,
  projectCuElements,
  saveCuTreeSnapshot,
} from "../src/cu-tree.ts";

const el = (
  index: number,
  role: string,
  label: string,
  extra: Partial<CuElement> = {},
): CuElement => ({
  index,
  role,
  label,
  actions: [],
  depth: 0,
  ...extra,
});

describe("buildDepthParents", () => {
  test("reconstructs parent chain from preorder depth", () => {
    const tree = [
      el(0, "Window", "App", { depth: 0 }),
      el(1, "Group", "Nav", { depth: 1 }),
      el(2, "Button", "Back", { depth: 2 }),
      el(3, "Button", "Forward", { depth: 2 }),
      el(4, "Group", "Body", { depth: 1 }),
      el(5, "Edit", "Search", { depth: 2 }),
    ];
    expect(buildDepthParents(tree)).toEqual([-1, 0, 1, 1, 0, 4]);
  });
});

describe("projectCuElements", () => {
  const tree = [
    el(0, "Window", "Settings", { depth: 0 }),
    el(1, "Group", "Sidebar", { depth: 1 }),
    el(2, "Button", "Network", { depth: 2 }),
    el(3, "Button", "About", { depth: 2 }),
    el(4, "Group", "Content", { depth: 1 }),
    el(5, "Group", "DeviceCard", { depth: 2 }),
    el(6, "Text", "Device name", { depth: 3 }),
    el(7, "Edit", "", { depth: 3, value: "MAIN-PC" }),
    el(8, "Button", "Rename", { depth: 3 }),
  ];

  test("context 0 returns match and ancestor chain only", () => {
    const r = projectCuElements(tree, { query: "MAIN-PC", context: 0 });
    expect(r.matches).toBe(1);
    expect(r.elements.map((e) => e.index)).toEqual([0, 4, 5, 7]);
  });

  test("context 1 widens to enclosing container and siblings", () => {
    const r = projectCuElements(tree, { query: "MAIN-PC", context: 1 });
    expect(r.matches).toBe(1);
    expect(r.elements.map((e) => e.index)).toEqual([0, 4, 5, 6, 7, 8]);
  });

  test("respects --role filter alongside query", () => {
    const r = projectCuElements(tree, { query: "rename", role: "AXButton", context: 0 });
    expect(r.matches).toBe(1);
    expect(r.elements.map((e) => e.index)).toEqual([0, 4, 5, 8]);
  });

  test("caps widening when ancestor subtree exceeds maxSubtree", () => {
    const r = projectCuElements(tree, { query: "MAIN-PC", context: 3, maxSubtree: 4 });
    expect(r.elements.map((e) => e.index)).toEqual([0, 4, 5, 6, 7, 8]);
  });

  test("rejects out-of-range context or missing filter", () => {
    expect(() => projectCuElements(tree, { query: "x", context: 7 })).toThrow(/0 to 6/);
    expect(() => projectCuElements(tree, { context: 1 })).toThrow(/requires a filter/);
  });
});

describe("diffCuElements", () => {
  test("reports unchanged tree cleanly", () => {
    const a = [
      el(0, "Window", "Calc", { depth: 0 }),
      el(1, "Text", "Display", { depth: 1, value: "0" }),
      el(2, "Button", "7", { depth: 1, actions: ["invoke"] }),
    ];
    const d = diffCuElements(a, a);
    expect(d.unchanged).toBe(true);
    expect(d.elements).toEqual([]);
    expect(d.added).toEqual([]);
    expect(d.changed).toEqual([]);
    expect(d.removed).toEqual([]);
  });

  test("detects value change without noise from unchanged siblings and includes ancestor context", () => {
    const prev = [
      el(0, "Window", "Calc", { depth: 0 }),
      el(1, "Group", "Top", { depth: 1 }),
      el(2, "Text", "Display", { depth: 2, value: "0" }),
      el(3, "Button", "7", { depth: 1, actions: ["invoke"] }),
      el(4, "Button", "8", { depth: 1, actions: ["invoke"] }),
    ];
    const curr = [
      el(0, "Window", "Calc", { depth: 0 }),
      el(1, "Group", "Top", { depth: 1 }),
      el(2, "Text", "Display", { depth: 2, value: "7" }),
      el(3, "Button", "7", { depth: 1, actions: ["invoke"] }),
      el(4, "Button", "8", { depth: 1, actions: ["invoke"] }),
    ];
    const d = diffCuElements(prev, curr);
    expect(d.unchanged).toBe(false);
    expect(d.changed).toEqual([2]);
    expect(d.added).toEqual([]);
    expect(d.removed).toEqual([]);
    expect(d.elements.map((e) => e.index)).toEqual([0, 1, 2]);
    expect(d.marks).toEqual(["context", "context", "changed"]);
  });

  test("does not mark shifted unchanged siblings as changed when a node is inserted", () => {
    const prev = [
      el(0, "Window", "App", { depth: 0 }),
      el(1, "Button", "Save", { depth: 1, actions: ["invoke"] }),
      el(2, "Button", "Cancel", { depth: 1, actions: ["invoke"] }),
    ];
    const curr = [
      el(0, "Window", "App", { depth: 0 }),
      el(1, "Text", "Saved!", { depth: 1 }),
      el(2, "Button", "Save", { depth: 1, actions: ["invoke"] }),
      el(3, "Button", "Cancel", { depth: 1, actions: ["invoke"] }),
    ];
    const d = diffCuElements(prev, curr);
    expect(d.added).toEqual([1]);
    expect(d.changed).toEqual([]);
    expect(d.removed).toEqual([]);
    expect(d.elements.map((e) => e.index)).toEqual([0, 1]);
    expect(d.marks).toEqual(["context", "added"]);
  });

  test("detects moving an identical button between different parent groups at the same depth", () => {
    const prev = [
      el(0, "Window", "App", { depth: 0 }),
      el(1, "Group", "Panel A", { depth: 1 }),
      el(2, "Button", "OK", { depth: 2, actions: ["invoke"] }),
      el(3, "Group", "Panel B", { depth: 1 }),
    ];
    const curr = [
      el(0, "Window", "App", { depth: 0 }),
      el(1, "Group", "Panel A", { depth: 1 }),
      el(2, "Group", "Panel B", { depth: 1 }),
      el(3, "Button", "OK", { depth: 2, actions: ["invoke"] }),
    ];
    const d = diffCuElements(prev, curr);
    expect(d.unchanged).toBe(false);
    expect(d.added).toEqual([3]);
    expect(d.removed).toEqual([2]);
  });

  test("tracks removed elements and formats contiguous index ranges", () => {
    const prev = [
      el(0, "Window", "App", { depth: 0 }),
      el(5, "Button", "A", { depth: 1 }),
      el(6, "Button", "B", { depth: 1 }),
      el(7, "Button", "C", { depth: 1 }),
      el(10, "Button", "D", { depth: 1 }),
    ];
    const curr = [el(0, "Window", "App", { depth: 0 })];
    const d = diffCuElements(prev, curr);
    expect(d.removed).toEqual([5, 6, 7, 10]);
    expect(formatIndexRanges(d.removed)).toBe("5-7, 10");
  });
});

describe("cuTree cache", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-cu-tree-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("saves and reloads snapshot, strips tokens, isolates maxElements/filter, ignores corrupt rows, and preserves unrelated json", () => {
    const scopeA = { host: "main", pid: 42, windowId: 9001, filter: "", role: "", context: null, maxElements: null };
    const scopeB = { ...scopeA, filter: "About" };
    const scopeMax = { ...scopeA, maxElements: 50 };
    expect(cuTreeCacheKey(scopeA)).not.toBe(cuTreeCacheKey(scopeB));
    expect(cuTreeCacheKey(scopeA)).not.toBe(cuTreeCacheKey(scopeMax));

    const unrelated = join(dir, "keep-me.json");
    writeFileSync(unrelated, "{\"keep\":true}");

    const snap = [el(1, "Button", "OK", { token: "ephemeral-tok", depth: 1 })];
    saveCuTreeSnapshot(scopeA, "Dialog", snap, { cacheDir: dir, now: 1000 });

    const loaded = loadCuTreeSnapshot(scopeA, { cacheDir: dir, now: 2000 });
    expect(loaded?.title).toBe("Dialog");
    expect(loaded?.elements[0]?.label).toBe("OK");
    expect(loaded?.elements[0]?.token).toBeUndefined();

    expect(loadCuTreeSnapshot(scopeB, { cacheDir: dir, now: 2000 })).toBeUndefined();
    expect(loadCuTreeSnapshot(scopeMax, { cacheDir: dir, now: 2000 })).toBeUndefined();
    expect(loadCuTreeSnapshot(scopeA, { cacheDir: dir, ttlMs: 500, now: 2000 })).toBeUndefined();

    const corruptScope = { ...scopeA, windowId: 9002 };
    writeFileSync(join(dir, `fleet-cutree-${cuTreeCacheKey(corruptScope)}.json`), JSON.stringify({
      savedAt: 1000, host: "main", pid: 42, windowId: 9002, title: "Bad", elements: [null],
    }));
    expect(loadCuTreeSnapshot(corruptScope, { cacheDir: dir, now: 2000 })).toBeUndefined();

    for (let i = 0; i < 70; i++) {
      saveCuTreeSnapshot({ ...scopeA, windowId: 10000 + i }, "W", snap, { cacheDir: dir, now: 2000 + i });
    }
    expect(existsSync(unrelated)).toBe(true);
  });
});
