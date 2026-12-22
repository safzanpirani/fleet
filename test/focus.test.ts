import { expect, test } from "bun:test";
import { decideFocus, focusElements, FOCUS_MIN_ROWS } from "../src/focus.ts";
import { cuOpen, cuSnapshot } from "../src/core.ts";
import type { CuElement, CuSnapshot } from "../src/core.ts";
import type { FleetConfig } from "../src/config.ts";

const el = (i: number, label: string): CuElement => ({ index: i, role: "ListItem", label, actions: ["invoke"] });
const key = { keys: ["k1", "k2"], model: "m", endpoint: "https://example.invalid", timeoutMs: 1000 };

test("a row is hidden only when the model answered and is confident it is unneeded", () => {
  expect(decideFocus(4, { r0: { noul: 0.01 }, r1: { noul: 0.9 }, r2: {}, r3: { noul: Number.NaN } }, 0.15))
    .toEqual([false, true, true, true]);
});

test("focus fails open without a key, below the row floor, or when the judge errors", async () => {
  const many = Array.from({ length: FOCUS_MIN_ROWS + 5 }, (_v, i) => el(i, `item ${i}`));
  expect((await focusElements(many, "t", "w", { key: null })).elements).toHaveLength(many.length);
  expect((await focusElements(many.slice(0, 3), "t", "w", { key })).hidden).toHaveLength(0);
  const broken = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
  const r = await focusElements(many, "t", "w", { key, fetch: broken });
  expect(r.elements).toHaveLength(many.length);
  expect(r.note).toContain("focus skipped");
});

test("focus keeps the rows the model needs and names what it hid", async () => {
  const many = Array.from({ length: FOCUS_MIN_ROWS + 5 }, (_v, i) => el(i, i === 7 ? "Fonts" : `item ${i}`));
  const judge = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const answers = Object.fromEntries(Object.entries(body.questions).map(([k, q]: [string, any]) =>
      [k, { noul: JSON.parse(body.input).rows[k].includes("Fonts") ? 0.95 : 0.02 }]));
    return new Response(JSON.stringify({ answers }));
  }) as unknown as typeof fetch;
  const r = await focusElements(many, "open Fonts", "Explorer", { key, fetch: judge });
  expect(r.elements.map((e) => e.label)).toEqual(["Fonts"]);
  expect(r.note).toContain(`hid ${many.length - 1} controls`);
});

test("a rate-limited key passes the shard to the next key", async () => {
  const many = Array.from({ length: FOCUS_MIN_ROWS + 5 }, (_v, i) => el(i, i === 3 ? "Fonts" : `item ${i}`));
  const used: string[] = [];
  const judge = (async (_url: string, init: RequestInit) => {
    const k = new Headers(init.headers).get("x-goog-api-key")!;
    used.push(k);
    if (k === "k1") return new Response("slow down", { status: 429 });
    const body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ answers: Object.fromEntries(Object.entries(body.questions).map(([q, v]: [string, any]) =>
      [q, { noul: JSON.parse(body.input).rows[q].includes("Fonts") ? 0.9 : 0.01 }])) }));
  }) as unknown as typeof fetch;
  const r = await focusElements(many, "open Fonts", "Explorer", { key, fetch: judge });
  expect(used).toEqual(["k1", "k2"]);
  expect(r.elements.map((e) => e.label)).toEqual(["Fonts"]);
});

test("a host that refuses ai sends nothing and shows every row", async () => {
  const many = Array.from({ length: FOCUS_MIN_ROWS + 5 }, (_v, i) => el(i, `item ${i}`));
  const cfg: FleetConfig = { hosts: { box: { name: "box", ssh: "box", os: "linux", disable: ["shot"] } } };
  let calls = 0;
  const judge = (async () => { calls++; return new Response(JSON.stringify({ answers: {} })); }) as unknown as typeof fetch;
  const r = await focusElements(many, "t", "w", { key, fetch: judge, host: cfg.hosts.box, cfg });
  expect(calls).toBe(0);
  expect(r.elements).toHaveLength(many.length);
  expect(r.hidden).toHaveLength(0);
  expect(r.note).toBe("focus skipped: ai is disabled on box (host disable shot); showing every row");
});

test("open sends a URL to the default browser, or as an argument to a named app, and names the new window", async () => {
  const cfg: FleetConfig = { hosts: { box: { name: "box", ssh: "box", os: "windows" } } };
  const calls: string[] = [];
  const win = (id: number, pid: number, title: string) => ({ window_id: id, pid, title, x: 0, y: 0, width: 800,
    height: 600, on_screen: true, minimized: false, z_index: 1 });
  const existing = { ...win(1, 20, "C:\\Windows - File Explorer"), width: 3000 };
  let snaps = 0;
  const snapshot = async () => ({ apps: [], maxImageDimension: 0,
    result: { host: "box", ok: true, code: 0, stdout: "", stderr: "" },
    windows: ++snaps === 1 ? [existing] : [existing, win(2, 20, existing.title), win(3, 30, existing.title)] } satisfies CuSnapshot);
  const run = async (_c: FleetConfig, _s: string, args: string[]) => {
    calls.push(args[1]!);
    return { host: "box", result: { host: "box", ok: true, code: 0, stdout: '{"pid":20}', stderr: "" } };
  };
  const r = await cuOpen(cfg, "box", "explorer", "C:\\Windows", {}, { run, snapshot, sleep: async () => {} });
  expect(JSON.parse(calls[0]!)).toEqual({ name: "explorer", additional_arguments: ["C:\\Windows"] });
  expect(r.targetName).toBe("w2");
  expect(r.window?.pid).toBe(20);
  await cuOpen(cfg, "box", undefined, "https://example.com", { waitMs: 0 }, { run, snapshot, sleep: async () => {} });
  expect(JSON.parse(calls[1]!)).toEqual({ urls: ["https://example.com"] });
  await expect(cuOpen(cfg, "box", undefined, undefined, {}, { run, snapshot })).rejects.toThrow("open needs");
});

test("open does not guess a window when launch has no PID", async () => {
  const cfg: FleetConfig = { hosts: { box: { name: "box", ssh: "box", os: "windows" } } };
  const r = await cuOpen(cfg, "box", undefined, "https://example.com", {}, {
    run: async () => ({ host: "box", result: { host: "box", ok: true, code: 0, stdout: '{}', stderr: "" } }),
    snapshot: async () => { throw new Error("no snapshot needed"); },
  });
  expect(r.result.ok).toBe(true);
  expect(r.window).toBeUndefined();
  expect(r.windowReason).toContain("did not identify");
});

test("open bounds an outstanding snapshot and never guesses a window", async () => {
  const cfg: FleetConfig = { hosts: { box: { name: "box", ssh: "box", os: "windows" } } };
  const deadline = AbortSignal.timeout(1000);
  const expired = Promise.withResolvers<never>();
  deadline.addEventListener("abort", () => expired.reject(new Error("wait leaked")));
  let reads = 0;
  const r = await Promise.race([expired.promise, cuOpen(cfg, "box", "notepad", undefined, { waitMs: 15 }, {
    run: async () => ({ host: "box", result: { host: "box", ok: true, code: 0, stdout: '{"pid":20}', stderr: "" } }),
    snapshot: () => reads++ ? new Promise(() => {}) : Promise.resolve({ apps: [], windows: [], maxImageDimension: 0,
      result: { host: "box", ok: true, code: 0, stdout: "", stderr: "" } }),
  })]);
  expect(r.result.ok).toBe(true);
  expect(r.window).toBeUndefined();
  expect(r.windowReason).toContain("within 15 ms");
});

test.each([1, 2])("open reuses an existing window only when it is unique (%s)", async (count) => {
  const cfg: FleetConfig = { hosts: { box: { name: "box", ssh: "box", os: "windows" } } };
  const windows = Array.from({ length: count }, (_, i) => ({ pid: 20, window_id: i + 1, title: "Untitled", x: 0, y: 0,
    width: 600 + i, height: 400, on_screen: true, minimized: false, z_index: i }));
  const ok = { host: "box", ok: true, code: 0, stdout: "", stderr: "" };
  const r = await cuOpen(cfg, "box", "notepad", undefined, { waitMs: 0 }, {
    snapshot: async () => ({ apps: [], maxImageDimension: 0, windows, result: ok }),
    run: async () => ({ host: "box", result: { ...ok, stdout: JSON.stringify({ pid: 20, windows }) } }),
  });
  expect(r.result.ok).toBe(true);
  expect(r.targetName).toBe(count === 1 ? "w1" : undefined);
});

test.each([["[]", 0, true], ['{"windows":[]}', 0, true], ['{"_legacy_windows":[]}', 0, true],
  ["[]", 7, false], ["driver unavailable", 0, false], ['{"error":"refused"}', 0, false],
  ['{"error":"refused","windows":[]}', 0, false],
  ['{"windows":[{}]}', 0, false]] as const)("launch distinguishes the baseline %j (exit %s)", async (wire, code, valid) => {
  const cfg: FleetConfig = { hosts: { box: { name: "box", ssh: "box", os: "windows" } } };
  const ok = { host: "box", ok: true, code: 0, stdout: "", stderr: "" };
  const r = await cuOpen(cfg, "box", "notepad", undefined, { waitMs: 0 }, {
    snapshot: (cfg, sel) => cuSnapshot(cfg, sel, { exec: async (_host, command) => {
      expect(command).toContain("list_windows; if ($LASTEXITCODE -ne 0)");
      return { ...ok, code, ok: code === 0, stdout: `[]\n__FLEET_SEP__\n${wire}\n__FLEET_SEP__\n{}` };
    } }),
    run: async () => ({ host: "box", result: { ...ok, stdout: '{"pid":20,"windows":[{"window_id":7,"width":600,"height":400}]}' } }),
  });
  expect(r.result.ok).toBe(true);
  expect(r.targetName).toBe(valid ? "w7" : undefined);
  if (!valid) expect(r.windowReason).toContain("could not establish which windows existed before launch");
});
