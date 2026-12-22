// Calls to machand (https://github.com/safzanpirani/machand), the Mac computer-use daemon. Its command-line client
// talks to the daemon over an owner-only socket, so a call runs on the Mac itself.

import { mkdtemp, rm } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Host } from "./config.ts";
import type { HandCall, HandReply } from "./computer.ts";
import { B64_END, B64_SENTINEL, takeInlineImages } from "./core.ts";
import { exec, type ExecResult } from "./ssh.ts";

const CLIENT = ".local/bin/machand";

/** Whether `host` is the machine fleet runs on. */
const isThisMachine = (host: Pick<Host, "name">) =>
  hostname().split(".")[0]!.toLowerCase() === host.name.toLowerCase();

export function machandScript(op: string, deadlineMs: number, wantBody: boolean): string {
  const call = `printf %s '${Buffer.from(op).toString("base64")}' | base64 -d | "$HOME/${CLIENT}" call --op - --deadline-ms ${deadlineMs}`;
  if (!wantBody) return call;
  return [
    `body=$(mktemp) || exit 1`, `trap 'rm -f "$body"' EXIT`, `${call} --out-body "$body"; code=$?`,
    `if [ -s "$body" ]; then echo '${B64_SENTINEL}body'; base64 < "$body"; echo '${B64_END}'; fi`, `exit $code`,
  ].join("\n");
}

/** The daemon's reply, or its absence in words. */
export function readReply(stdout: string, stderr: string, body?: Uint8Array): HandReply {
  const line = stdout.split("\n").findLast((l) => l.startsWith("{"));
  if (line) return { ...(JSON.parse(line) as HandReply), ...(body && { body }) };
  const missing = /machand: (?:no such file|(?:command )?not found)/i.test(stderr);
  return { ok: false, error: { code: "no_reply", message: missing ? "machand is not installed on this Mac" : stderr.trim() || "machand gave no reply",
    ...(missing && { hint: "build and install it from https://github.com/safzanpirani/machand" }) } };
}

export function machandCall(host: Host | Pick<Host, "name">, run: typeof exec = exec): HandCall {
  return async (op, { deadlineMs = 10_000, wantBody = false } = {}) => {
    const json = JSON.stringify(op);
    if (!isThisMachine(host)) {
      const r: ExecResult = await run(host as Host, machandScript(json, deadlineMs, wantBody), "bash", { timeoutMs: deadlineMs + 20_000 });
      const { images, rest } = takeInlineImages(r.stdout);
      return readReply(rest, r.stderr, images.get("body"));
    }
    const client = join(homedir(), CLIENT);
    if (!(await Bun.file(client).exists())) return readReply("", "machand: not found");
    const dir = wantBody ? await mkdtemp(join(tmpdir(), "machand-")) : undefined;
    try {
      const out = dir && join(dir, "body");
      const p = Bun.spawn([client, "call", "--op", "-", "--deadline-ms", String(deadlineMs), ...(out ? ["--out-body", out] : [])],
        { stdin: new Blob([json]), stdout: "pipe", stderr: "pipe", timeout: deadlineMs + 5_000 });
      const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      const body = out && (await Bun.file(out).exists()) ? await Bun.file(out).bytes() : undefined;
      return readReply(stdout, stderr, body);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  };
}
