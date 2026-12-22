import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  editItems, editRemoteFile, fileAnchor, formatRead, parseLineRange, planLineEdits, readRemoteText, writeRemoteFile, writeRemoteText,
  READ_MAX_BYTES,
} from "../src/core.ts";
import type { FleetConfig } from "../src/config.ts";
import { buildServer } from "../src/server.ts";
import * as ssh from "../src/ssh.ts";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// Every remote script runs in a local bash. No configured host receives a command.
const cfg: FleetConfig = { hosts: { local: { name: "local", ssh: "fixture-local", os: "linux" } } };

let root: string;
let execute: Mock<typeof ssh.exec>;
/** Directories prepended to PATH for the next scripts, to inject failures. */
let extraPath: string[] = [];
/** Extra environment for one script, chosen from its text. */
let callEnv: (command: string) => Record<string, string> = () => ({});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fleet-remote-file-"));
  extraPath = [];
  callEnv = () => ({});
  execute = spyOn(ssh, "exec").mockImplementation(async (h, command) => {
    const p = Bun.spawn(["bash", "-s"], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, ...callEnv(command), PATH: [...extraPath, process.env.PATH ?? ""].join(delimiter) },
    });
    p.stdin.write(command);
    p.stdin.end();
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { host: h.name, ok: code === 0, code, stdout, stderr };
  });
});

afterEach(() => {
  execute.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

const file = (name: string, content: string | Buffer) => {
  const path = join(root, name);
  writeFileSync(path, content);
  return path;
};

describe("fleet read", () => {
  test("returns numbered text with an anchor over the exact bytes", async () => {
    const path = file("a.conf", "one\r\ntwo\r\nthree");
    const r = await readRemoteText(cfg, "local", path);
    expect(r).toMatchObject({
      anchor: fileAnchor(readFileSync(path)), size: 15, lines: 3, from: 1, to: 3,
      truncated: false, lineEndings: "crlf", finalNewline: false, text: "one\r\ntwo\r\nthree",
    });
    expect(r.mtime).toBeGreaterThan(0);
    const out = formatRead(r).split("\n");
    expect(out[0]).toContain(`anchor ${r.anchor}`);
    expect(out[0]).toContain("CRLF");
    expect(out[0]).toContain("no final newline");
    expect(out.slice(1)).toEqual(["1\tone", "2\ttwo", "3\tthree"]);
  });

  test("a line range keeps the whole-file anchor; an open read stops at the line cap", async () => {
    const path = file("long.txt", Array.from({ length: 2500 }, (_, i) => `line ${i + 1}\n`).join(""));
    const whole = fileAnchor(readFileSync(path));
    const part = await readRemoteText(cfg, "local", path, { from: 10, to: 12 });
    expect(part).toMatchObject({ anchor: whole, from: 10, to: 12, truncated: false, text: "line 10\nline 11\nline 12\n" });
    expect(formatRead(part).split("\n").slice(1)).toEqual(["10\tline 10", "11\tline 11", "12\tline 12"]);
    const open = await readRemoteText(cfg, "local", path);
    expect(open).toMatchObject({ from: 1, to: 2000, lines: 2500, truncated: true });
    expect(formatRead(open)).toEndWith("… lines 2001-2500 not shown; read them with a line range");
    const unbounded = await readRemoteText(cfg, "local", path, { maxLines: Infinity });
    expect(unbounded).toMatchObject({ anchor: whole, from: 1, to: 2500, lines: 2500, truncated: false });
    expect(unbounded.text).toBe(readFileSync(path, "utf8"));
    await expect(readRemoteText(cfg, "local", path, { from: 2501 })).rejects.toThrow("has 2500 lines");
  });

  test("refuses binary and oversized files before showing anything", async () => {
    await expect(readRemoteText(cfg, "local", file("nul.bin", Buffer.from([0x61, 0, 0x62]))))
      .rejects.toThrow("binary file (contains NUL bytes)");
    await expect(readRemoteText(cfg, "local", file("latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9]))))
      .rejects.toThrow("not valid UTF-8");
    await expect(readRemoteText(cfg, "local", file("big.txt", "x".repeat(READ_MAX_BYTES + 1))))
      .rejects.toThrow(`over the ${READ_MAX_BYTES}-byte limit`);
    await expect(readRemoteText(cfg, "local", join(root, "missing"))).rejects.toThrow("no such file");
  });

  test("rejects invalid line caps before SSH", async () => {
    const path = file("cap.txt", "one\ntwo\nthree\n");
    for (const maxLines of [0, -1, 1.5, NaN, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(readRemoteText(cfg, "local", path, { maxLines })).rejects.toThrow("maxLines must be a positive safe integer or Infinity");
    }
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("fleet edit --anchor", () => {
  test("refuses a file that changed since the read and leaves it alone", async () => {
    const path = file("app.env", "PORT=1\nHOST=a\n");
    const { anchor } = await readRemoteText(cfg, "local", path);
    writeFileSync(path, "PORT=1\nHOST=b\n");
    const [r] = await editRemoteFile(cfg, "local", path, [{ old: "PORT=1", new: "PORT=2" }], { anchor });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("changed since read") });
    expect(readFileSync(path, "utf8")).toBe("PORT=1\nHOST=b\n");
  });

  test("a fresh anchor applies; the returned anchor chains; the stale one is refused", async () => {
    const path = file("app.env", "PORT=1\nHOST=a\n");
    const { anchor } = await readRemoteText(cfg, "local", path);
    const [first] = await editRemoteFile(cfg, "local", path, [{ old: "PORT=1", new: "PORT=2" }], { anchor });
    expect(first).toMatchObject({ ok: true, replacements: 1, diff: "- 1 PORT=1\n+ 1 PORT=2" });
    expect(first!.anchor).toBe(fileAnchor(readFileSync(path)));
    const [stale] = await editRemoteFile(cfg, "local", path, [{ old: "HOST=a", new: "HOST=b" }], { anchor });
    expect(stale!.ok).toBe(false);
    const [chained] = await editRemoteFile(cfg, "local", path, [{ old: "HOST=a", new: "HOST=b" }], { anchor: first!.anchor });
    expect(chained!.ok).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("PORT=2\nHOST=b\n");
  });

  test("missing and ambiguous old strings write nothing", async () => {
    const path = file("dup.txt", "x = 1\nx = 1\n");
    const { anchor } = await readRemoteText(cfg, "local", path);
    const [missing] = await editRemoteFile(cfg, "local", path, [{ old: "y = 1", new: "y = 2" }], { anchor });
    expect(missing).toMatchObject({ ok: false, error: expect.stringContaining("not found") });
    const [twice] = await editRemoteFile(cfg, "local", path, [{ old: "x = 1", new: "x = 2" }], { anchor });
    expect(twice).toMatchObject({ ok: false, error: expect.stringContaining("matches 2 times") });
    expect(readFileSync(path, "utf8")).toBe("x = 1\nx = 1\n");
    const [all] = await editRemoteFile(cfg, "local", path, [{ old: "x = 1", new: "x = 2", all: true }], { anchor });
    expect(all).toMatchObject({ ok: true, replacements: 2 });
  });

  test("several edits apply all or none", async () => {
    const path = file("multi.txt", "a\nb\nc\n");
    const { anchor } = await readRemoteText(cfg, "local", path);
    const [r] = await editRemoteFile(cfg, "local", path, [{ old: "a", new: "A" }, { old: "b", new: "B" }, { old: "zzz" }], { anchor });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("edit 3 of 3") });
    expect(readFileSync(path, "utf8")).toBe("a\nb\nc\n");
    const writes = execute.mock.calls.filter(([, command]) => command.includes("fleet-tmp"));
    expect(writes).toHaveLength(0);
  });

  test("CRLF files and a missing final newline survive text and line edits", async () => {
    const path = file("win.ini", "[a]\r\nk=1\r\nend");
    let { anchor } = await readRemoteText(cfg, "local", path);
    const [text] = await editRemoteFile(cfg, "local", path, [{ old: "k=1", new: "k=2\nj=3" }], { anchor });
    expect(text).toMatchObject({ ok: true, lineEndings: "crlf" });
    expect(readFileSync(path, "utf8")).toBe("[a]\r\nk=2\r\nj=3\r\nend");
    anchor = text!.anchor!;
    const [line] = await editRemoteFile(cfg, "local", path, [{ from: 4, to: 4, new: "last\n" }], { anchor });
    expect(readFileSync(path, "utf8")).toBe("[a]\r\nk=2\r\nj=3\r\nlast");
    const [drop] = await editRemoteFile(cfg, "local", path, [{ from: 3, to: 4 }], { anchor: line!.anchor });
    expect(drop!.ok).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("[a]\r\nk=2");
    const [mid] = await editRemoteFile(cfg, "local", path, [{ from: 1, to: 1, new: "[b]\n[c]" }], { anchor: drop!.anchor });
    expect(mid!.ok).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("[b]\r\n[c]\r\nk=2");
  });

  test("line edits need an anchor and refuse overlapping or out-of-range ranges", async () => {
    const path = file("lines.txt", "1\n2\n3\n");
    await expect(editRemoteFile(cfg, "local", path, [{ from: 1, to: 1, new: "x" }])).rejects.toThrow("need --anchor");
    expect(planLineEdits("1\n2\n3\n", [{ from: 1, to: 2 }, { from: 2, to: 3 }], "f"))
      .toMatchObject({ ok: false, error: expect.stringContaining("overlap edit 1") });
    expect(planLineEdits("1\n2\n3\n", [{ from: 3, to: 4 }], "f"))
      .toMatchObject({ ok: false, error: expect.stringContaining("past the end of f (3 lines)") });
    expect(planLineEdits("1\n2\n3\n", [{ from: 3, to: 3, new: "c" }, { from: 1, to: 1, new: "a\nb" }], "f"))
      .toEqual({ ok: true, next: "a\nb\n2\nc\n", replacements: 2 });
    expect(() => editItems([{ lines: "1", new: "x" }, { old: "2" }], "edits")).toThrow('mixes "lines" edits');
    expect(editItems([{ lines: "2-3", new: "x" }], "edits")).toEqual([{ from: 2, to: 3, new: "x" }]);
    expect(() => parseLineRange("3-2", "--lines")).toThrow("1 ≤ N ≤ M");
    expect(parseLineRange("7-", "--lines", true)).toEqual({ from: 7 });
  });

  test("the write replaces the file by rename: mode kept, and a failed rename leaves no partial file", async () => {
    const path = file("tool.sh", "#!/bin/sh\necho old\n");
    chmodSync(path, 0o751);
    const before = statSync(path).ino;
    let { anchor } = await readRemoteText(cfg, "local", path);
    const [ok] = await editRemoteFile(cfg, "local", path, [{ old: "old", new: "new" }], { anchor });
    expect(ok!.ok).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o751);
    expect(statSync(path).ino).not.toBe(before);

    // A rename that fails after the temp file is fully written.
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "mv"), "#!/bin/sh\necho 'mv: simulated failure' >&2\nexit 1\n");
    chmodSync(join(bin, "mv"), 0o755);
    extraPath = [bin];
    anchor = ok!.anchor!;
    const [failed] = await editRemoteFile(cfg, "local", path, [{ old: "new", new: "newer" }], { anchor });
    expect(failed).toMatchObject({ ok: false, error: expect.stringContaining("simulated failure") });
    expect(readFileSync(path, "utf8")).toBe("#!/bin/sh\necho new\n");
    expect(readdirSync(root).filter((n) => n.includes("fleet-tmp"))).toEqual([]);
  });
});

describe("fleet write", () => {
  test("creates only a missing file, replaces only an anchored one", async () => {
    const path = join(root, "new.txt");
    const [created] = await writeRemoteText(cfg, "local", path, "hello\n");
    expect(created).toMatchObject({ ok: true, created: true, bytes: 6, anchor: fileAnchor(Buffer.from("hello\n")) });
    expect(readFileSync(path, "utf8")).toBe("hello\n");
    const [again] = await writeRemoteText(cfg, "local", path, "clobber\n");
    expect(again).toMatchObject({ ok: false, error: expect.stringContaining("already exists") });
    expect(readFileSync(path, "utf8")).toBe("hello\n");

    const [replaced] = await writeRemoteText(cfg, "local", path, "bye\n", { anchor: created!.anchor });
    expect(replaced).toMatchObject({ ok: true, created: false, diff: "- 1 hello\n+ 1 bye" });
    const [stale] = await writeRemoteText(cfg, "local", path, "late\n", { anchor: created!.anchor });
    expect(stale).toMatchObject({ ok: false, error: expect.stringContaining("changed since read") });
    expect(readFileSync(path, "utf8")).toBe("bye\n");
    const [noDir] = await writeRemoteText(cfg, "local", join(root, "nope", "x"), "x");
    expect(noDir).toMatchObject({ ok: false, error: expect.stringContaining("no such directory") });
  });

  test("a whole-file write into a CRLF file keeps CRLF", async () => {
    const path = file("crlf.txt", "a\r\nb\r\n");
    const { anchor } = await readRemoteText(cfg, "local", path);
    const [r] = await writeRemoteText(cfg, "local", path, "a\nc\n", { anchor });
    expect(r).toMatchObject({ ok: true, lineEndings: "crlf" });
    expect(readFileSync(path, "utf8")).toBe("a\r\nc\r\n");
  });

  // Windows scripts cannot run here; these pin the structure the review found missing.
  test("Windows writes: locked, exclusive temp with the target's DACL, Replace with a backup, no lost copy", async () => {
    const win = { name: "win", ssh: "fixture-win", os: "windows" as const };
    const sent: string[] = [];
    execute.mockImplementation(async (h, command) => { sent.push(command); return { host: h.name, ok: true, code: 0, stdout: "", stderr: "" }; });
    await writeRemoteFile(win, "C:\\x.txt", "new", Buffer.from("old").toString("base64"));
    await writeRemoteFile(win, "C:\\y.txt", "new", null);
    const [replace, create] = sent as [string, string];
    for (const s of sent) {
      expect(s).toContain("Threading.Mutex");
      expect(s.indexOf("WaitOne(")).toBeLessThan(s.indexOf("Test-Path -LiteralPath $p"));
      expect(s).toContain("$lock.ReleaseMutex()");
      expect(s).not.toContain("WriteAllBytes($p");
      expect(s.indexOf("[IO.FileMode]::CreateNew")).toBeLessThan(s.indexOf("WriteAllBytes($tmp"));
    }
    expect(replace).toContain("changed on the host since it was read");
    // #3: a backup path, and a failed swap restores rather than deleting the last copy.
    expect(replace).toContain("[IO.File]::Replace($tmp, $p, $bak)");
    expect(replace).not.toContain("$null)");
    expect(replace).toContain("[IO.File]::Move($bak, $p)");
    const lines = replace.split("\n");
    const removeTmp = lines.findIndex((l) => l.includes("Remove-Item -LiteralPath $tmp"));
    expect(lines.filter((l) => l.includes("Remove-Item -LiteralPath $tmp"))).toHaveLength(1);
    expect(lines[removeTmp - 1]).toContain("if (Test-Path -LiteralPath $p) {");
    expect(lines.find((l) => l.includes("Remove-Item -LiteralPath $bak"))).toContain("$done -and");
    // #4: the temp gets the target's DACL before any byte is written.
    expect(replace.indexOf("Set-Acl -LiteralPath $tmp")).toBeGreaterThan(replace.indexOf("CreateNew"));
    expect(replace.indexOf("Set-Acl -LiteralPath $tmp")).toBeLessThan(replace.indexOf("WriteAllBytes($tmp"));
    expect(create).toContain("[IO.File]::Move($tmp, $p)");
    expect(create).toContain("already exists");
  });
});

describe("write and read races (review rounds 1 and 2)", () => {
  /** A PATH entry whose `name` runs `body` first and then the real command. */
  const wrap = (name: string, body: string) => {
    const bin = mkdtempSync(join(root, "bin-"));
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\nexec ${Bun.which(name)} "$@"\n`);
    chmodSync(join(bin, name), 0o755);
    extraPath.push(bin);
  };
  const leftovers = () => readdirSync(root).filter((n) => n.includes("fleet-tmp"));

  /** Logs the staged file's mode and ACL lines each time fleet's `base64` runs while one exists. */
  const logStaging = (dir: string, log: string) =>
    wrap("base64", `for f in '${dir}'/.*fleet-tmp*; do [ -e "$f" ] || continue; { stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f"; [ ! -x /bin/ls ] || /bin/ls -lend "$f" 2>/dev/null | sed 1d; } >> '${log}'; done`);

  test("1: staging is a fresh mktemp file that already has the target's mode when the new bytes land", async () => {
    const path = file("secret.env", "TOKEN=a\n");
    chmodSync(path, 0o640);
    const log = join(root, "staging.log");
    logStaging(root, log);
    const { anchor } = await readRemoteText(cfg, "local", path);
    const [r] = await editRemoteFile(cfg, "local", path, [{ old: "TOKEN=a", new: "TOKEN=b" }], { anchor });
    expect(r!.ok).toBe(true);
    expect(readFileSync(log, "utf8").split("\n")[0]).toBe("640");
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(readFileSync(path, "utf8")).toBe("TOKEN=b\n");
    const script = execute.mock.calls.map(([, c]) => c).find((c) => c.includes("fleet-tmp"))!;
    expect(script).toContain(`tmp=$(mktemp -- "$d/.$b.fleet-tmp.XXXXXX")`);
    expect(script).not.toContain("$$");
    expect(leftovers()).toEqual([]);
  });

  test("2: two edits with the same anchor cannot both pass the check; the lock serializes them", async () => {
    const path = file("race.txt", "v=0\n");
    const { anchor } = await readRemoteText(cfg, "local", path);
    // Hold each writer between its check and its rename for a second.
    wrap("mktemp", "sleep 1");
    const results = (await Promise.all(["1", "2"].map((v) =>
      editRemoteFile(cfg, "local", path, [{ old: "v=0", new: `v=${v}` }], { anchor })))).map(([r]) => r!);
    const won = results.filter((r) => r.ok);
    expect(won).toHaveLength(1);
    expect(results.find((r) => !r.ok)!.error).toContain("changed on the host since it was read");
    expect(fileAnchor(readFileSync(path))).toBe(won[0]!.anchor!);
    expect(leftovers()).toEqual([]);
  }, 20_000);

  test("5: a directory that appears at the target during a create is refused, not written into", async () => {
    const path = join(root, "made");
    wrap("mktemp", `mkdir '${path}'`);
    const [r] = await writeRemoteText(cfg, "local", path, "x\n");
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("became a directory") });
    expect(statSync(path).isDirectory()).toBe(true);
    expect(readdirSync(path)).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  test("6: a file that grew after its size check is refused, not read unbounded", async () => {
    const path = file("grows.log", "y".repeat(READ_MAX_BYTES + 4096));
    wrap("wc", "echo 1; exit 0");
    await expect(readRemoteText(cfg, "local", path)).rejects.toThrow(`over the ${READ_MAX_BYTES}-byte limit`);
    const read = execute.mock.calls.at(-1)![1];
    expect(read).toContain(`head -c ${READ_MAX_BYTES + 1} < "$p" | base64`);
  });

  // Round 2.
  const aclLines = (path: string) => Bun.spawnSync(["/bin/ls", "-lend", path]).stdout.toString().split("\n").slice(1).filter(Boolean);

  test.skipIf(process.platform !== "darwin")("r2-1: an inherited ACL is dropped before the bytes land, and the target's own ACL survives", async () => {
    const dir = join(root, "shared");
    mkdirSync(dir);
    Bun.spawnSync(["/bin/chmod", "+a", "everyone allow read,file_inherit", dir]);
    const secret = join(dir, "secret.env");
    writeFileSync(secret, "TOKEN=a\n");
    chmodSync(secret, 0o600);
    Bun.spawnSync(["/bin/chmod", "-N", secret]);
    const shared = join(dir, "acl.txt");
    writeFileSync(shared, "v=1\n");
    Bun.spawnSync(["/bin/chmod", "-N", shared]);
    Bun.spawnSync(["/bin/chmod", "+a", "user:nobody allow read", shared]);
    const log = join(root, "staging.log");
    logStaging(dir, log);

    const { anchor } = await readRemoteText(cfg, "local", secret);
    const [r] = await editRemoteFile(cfg, "local", secret, [{ old: "TOKEN=a", new: "TOKEN=b" }], { anchor });
    expect(r!.ok, r!.error).toBe(true);
    // At the moment the new bytes land, the staged file is 0600 with no ACL entry.
    expect(readFileSync(log, "utf8")).toBe("600\n");
    expect(aclLines(secret)).toEqual([]);
    expect(readFileSync(secret, "utf8")).toBe("TOKEN=b\n");

    const before = aclLines(shared);
    expect(before).toHaveLength(1);
    const { anchor: a2 } = await readRemoteText(cfg, "local", shared);
    const [r2] = await editRemoteFile(cfg, "local", shared, [{ old: "v=1", new: "v=2" }], { anchor: a2 });
    expect(r2!.ok, r2!.error).toBe(true);
    expect(aclLines(shared)).toEqual(before);
    expect(readdirSync(dir).filter((n) => n.includes("fleet-tmp"))).toEqual([]);
  });

  test("r2-2: Windows: every cmdlet that guards content stops on error", async () => {
    const sent: string[] = [];
    execute.mockImplementation(async (h, command) => { sent.push(command); return { host: h.name, ok: true, code: 0, stdout: "", stderr: "" }; });
    await writeRemoteFile({ name: "win", ssh: "fixture-win", os: "windows" }, "C:\\x.txt", "new", Buffer.from("old").toString("base64"));
    const guarded = sent[0]!.split("\n").filter((l) => /\b(Get-Acl|Set-Acl|Get-FileHash)\b/.test(l));
    expect(guarded.length).toBeGreaterThanOrEqual(3);
    for (const l of guarded) expect(l).toContain("-ErrorAction Stop");
    expect(sent[0]!).not.toContain("New-Object");
  });

  test("r2-3: a writable but unlistable directory (0300) can be edited and created in; the lock lives in a private dir", async () => {
    const dir = join(root, "dropbox");
    mkdirSync(dir);
    const path = join(dir, "f.txt");
    writeFileSync(path, "a\n");
    chmodSync(dir, 0o300);
    try {
      const { anchor } = await readRemoteText(cfg, "local", path);
      const [edit] = await editRemoteFile(cfg, "local", path, [{ old: "a", new: "b" }], { anchor });
      expect(edit!.ok, edit!.error).toBe(true);
      const [made] = await writeRemoteText(cfg, "local", join(dir, "new.txt"), "n\n");
      expect(made!.ok, made!.error).toBe(true);
    } finally { chmodSync(dir, 0o700); }
    expect(readFileSync(path, "utf8")).toBe("b\n");
    const locks = `/tmp/fleet-locks-${process.getuid!()}`;
    expect(statSync(locks).mode & 0o777).toBe(0o700);
    expect(readdirSync(locks).every((n) => n.endsWith(".lock"))).toBe(true);
    // Root's lock dir is root-only, and an existing dir is checked, never chmodded.
    const script = execute.mock.calls.map(([, c]) => c).find((c) => c.includes("fleet-tmp"))!;
    expect(script).toContain("ld=/run/fleet-locks");
    expect(script).toContain(`[ "$lm" = 700 ]`);
    expect(script).not.toMatch(/chmod -- 700 "\$ld"/);
  });

  test("r3-1: without hard links a create is refused, naming the cause; nothing is renamed into place", async () => {
    wrap("ln", "echo 'ln: Operation not supported' >&2; exit 1");
    const path = join(root, "fat.txt");
    const [made] = await writeRemoteText(cfg, "local", path, "x\n");
    expect(made!.ok).toBe(false);
    expect(made!.error).toContain("does not support hard links");
    expect(existsSync(path)).toBe(false);
    expect(leftovers()).toEqual([]);
    const script = execute.mock.calls.map(([, c]) => c).find((c) => c.includes("fleet-tmp"))!;
    expect(script).not.toContain("mv -n");
  });

  test("r3-3: same-user writers with different XDG_RUNTIME_DIR/TMPDIR still share one lock", async () => {
    const path = file("env-race.txt", "v=0\n");
    const { anchor } = await readRemoteText(cfg, "local", path);
    const [a, b] = [join(root, "env-a"), join(root, "env-b")];
    mkdirSync(a, { mode: 0o700 });
    mkdirSync(b, { mode: 0o700 });
    const one = Buffer.from("v=1\n").toString("base64");
    callEnv = (command) => command.includes(one) ? { XDG_RUNTIME_DIR: a, TMPDIR: a } : { XDG_RUNTIME_DIR: b, TMPDIR: b };
    wrap("mktemp", "sleep 1");
    const results = (await Promise.all(["1", "2"].map((v) =>
      editRemoteFile(cfg, "local", path, [{ old: "v=0", new: `v=${v}` }], { anchor })))).map(([r]) => r!);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)!.error).toContain("changed on the host since it was read");
    expect(leftovers()).toEqual([]);
  }, 20_000);

  test("r3-4: an owned read-only (0444) file is still replaced, keeping its exact mode", async () => {
    const path = file("ro.conf", "k=1\n");
    chmodSync(path, 0o444);
    const { anchor } = await readRemoteText(cfg, "local", path);
    const [r] = await editRemoteFile(cfg, "local", path, [{ old: "k=1", new: "k=2" }], { anchor });
    expect(r!.ok, r!.error).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("k=2\n");
    expect(statSync(path).mode & 0o777).toBe(0o444);
    expect(leftovers()).toEqual([]);
  });

  test("r2-5: a replacement that cannot keep the target's owner or group is refused, suggesting --sudo", async () => {
    const path = file("shared.conf", "k=1\n");
    // As if chown/chgrp were refused: the staged file reports another group.
    wrap("stat", `case "$*" in *fleet-tmp*) echo "644 $(id -u) 4242"; exit 0 ;; esac`);
    const { anchor } = await readRemoteText(cfg, "local", path);
    const [r] = await editRemoteFile(cfg, "local", path, [{ old: "k=1", new: "k=2" }], { anchor });
    expect(r!.ok).toBe(false);
    expect(r!.error ?? JSON.stringify(r)).toContain("cannot keep the owner");
    expect(r!.error).toContain("--sudo");
    expect(readFileSync(path, "utf8")).toBe("k=1\n");
    expect(leftovers()).toEqual([]);
  });
});

describe("MCP file tools", () => {
  test("fleet_read then fleet_edit; a stale anchor is an error", async () => {
    const path = file("mcp.txt", "alpha\nbeta\n");
    const server = buildServer(cfg);
    const client = new Client({ name: "fleet-test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    try {
      const read = await client.callTool({ name: "fleet_read", arguments: { host: "local", path } });
      const body = (read.content as { text: string }[])[0]!.text;
      const anchor = /anchor ([0-9a-f]{12})/.exec(body)![1]!;
      expect(body).toContain("1\talpha");
      const edit = await client.callTool({ name: "fleet_edit", arguments: { host: "local", path, anchor, edits: [{ lines: "2", new: "gamma" }] } });
      expect(edit.isError).not.toBe(true);
      expect((edit.content as { text: string }[])[0]!.text).toContain(`anchor ${fileAnchor(readFileSync(path))}`);
      expect(readFileSync(path, "utf8")).toBe("alpha\ngamma\n");
      const stale = await client.callTool({ name: "fleet_edit", arguments: { host: "local", path, anchor, edits: [{ old: "alpha", new: "x" }] } });
      expect(stale.isError).toBe(true);
      expect((stale.content as { text: string }[])[0]!.text).toContain("changed since read");
      const typo = await client.callTool({ name: "fleet_edit", arguments: { host: "local", path, anchor, edits: [{ old: "alpha", replace: "x" }] } });
      expect(typo.isError).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("alpha\ngamma\n");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

// The fake ssh runs only a local shell, as in test/script-edit.test.ts.
test("CLI: read --json, edit --anchor, a stale anchor exits 1, write creates", async () => {
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "ssh"), "#!/bin/sh\nexec /bin/bash -s\n");
  chmodSync(join(bin, "ssh"), 0o755);
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ hosts: { local: { ssh: "unused", os: "mac" } } }));
  const target = file("cli.txt", "one\ntwo\n");
  const run = async (args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
      env: { ...process.env, FLEET_CONFIG: config, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code };
  };
  const read = await run(["read", `local:${target}`, "--lines", "2", "--json"]);
  expect(read.code, read.stderr).toBe(0);
  const { anchor, text } = JSON.parse(read.stdout);
  expect(text).toBe("two\n");
  const edit = await run(["edit", `local:${target}`, "--anchor", anchor, "--lines", "2", "--new", "TWO", "--json"]);
  expect(edit.code, edit.stderr).toBe(0);
  expect(JSON.parse(edit.stdout)).toMatchObject([{ ok: true, anchor: fileAnchor(Buffer.from("one\nTWO\n")) }]);
  const stale = await run(["edit", `local:${target}`, "--anchor", anchor, "--old", "one", "--new", "1"]);
  expect(stale.code).toBe(1);
  expect(stale.stdout).toContain("changed since read");
  expect(readFileSync(target, "utf8")).toBe("one\nTWO\n");
  const created = await run(["write", `local:${join(root, "made.txt")}`, "--content", "hi\n"]);
  expect(created.code, created.stderr).toBe(0);
  expect(readFileSync(join(root, "made.txt"), "utf8")).toBe("hi\n");
}, 60_000);
