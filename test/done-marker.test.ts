import { describe, expect, jest, spyOn, test } from "bun:test";
import { buildArgs, doneMarker, exec, takeDoneMarker, withDoneMarker } from "../src/ssh.ts";
import { useColor } from "../src/cli.ts";

describe("completion marker", () => {
  test("each call gets its own nonce", () => {
    expect(doneMarker()).not.toBe(doneMarker());
    expect(doneMarker()).toMatch(/^__FLEET_DONE_[0-9a-f]{32}__$/);
  });

  test("the marker line is removed and its status read", () => {
    const m = doneMarker();
    expect(takeDoneMarker(`warn: x\n${m}3\n`, m)).toEqual({ stderr: "warn: x", code: 3 });
    expect(takeDoneMarker(`\r\n${m}?\r\n`, m)).toEqual({ stderr: "", code: null });
    expect(takeDoneMarker("plain error", m)).toEqual({ stderr: "plain error" });
  });

  for (const scenario of [
    { name: "successful completion", status: 0, timing: "complete", expected: 0 },
    { name: "failed completion", status: 7, timing: "complete", expected: 7 },
    { name: "an incomplete marker", status: 0, timing: "partial", expected: 124 },
    { name: "a late marker", status: 0, timing: "late", expected: 124 },
  ]) {
    test(`exec handles ${scenario.name} while inherited pipes remain open`, async () => {
      const timers: ReturnType<typeof setTimeout>[] = [];
      let finish = () => {};
      const spawn = spyOn(Bun, "spawn").mockImplementation((...args: unknown[]) => {
        const options = args[1] as { stdin: Uint8Array };
        const script = new TextDecoder().decode(options.stdin);
        const marker = /__FLEET_DONE_[0-9a-f]+__/.exec(script)![0];
        let output: ReadableStreamDefaultController<Uint8Array>;
        let error: ReadableStreamDefaultController<Uint8Array>;
        const stdout = new ReadableStream<Uint8Array>({ start(c) { output = c; } });
        const stderr = new ReadableStream<Uint8Array>({ start(c) { error = c; } });
        const encode = (s: string) => new TextEncoder().encode(s);
        output!.enqueue(encode("body-finished\n"));
        const line = `\n${marker}${scenario.status}\n`;
        if (scenario.timing === "complete") error!.enqueue(encode(line));
        else {
          if (scenario.timing === "partial") error!.enqueue(encode(line.slice(0, -1)));
          timers.push(setTimeout(() => {
            error!.enqueue(encode(scenario.timing === "partial" ? "\n" : line));
          }, 250));
        }
        let closed = false;
        finish = () => {
          if (closed) return;
          closed = true;
          output!.close(); error!.close();
        };
        timers.push(setTimeout(finish, 300));
        // A master or child can retain these pipes after the SSH client exits.
        return { stdout, stderr, exited: Promise.resolve(0), exitCode: 0, kill() {} } as unknown as ReturnType<typeof Bun.spawn>;
      });
      try {
        const result = await exec({ name: "fixture", ssh: "fixture", os: "linux" }, "true", "bash", { timeoutMs: 200 });
        expect(result.code).toBe(scenario.expected);
        expect(result.ok).toBe(scenario.expected === 0);
        expect(result.stdout).toBe("body-finished\n");
        if (scenario.expected === 124) expect(result.stderr).toContain("command timed out");
        else expect(result.stderr).toBe("");
      } finally {
        spawn.mockRestore();
        for (const timer of timers) clearTimeout(timer);
        finish();
      }
    });
  }

  for (const { name, at, total, acknowledged, timerFirst, completion, perHost } of [
    { name: "partial ACK does not count", at: 100, total: 20_000 },
    { name: "ACK after unterminated stderr lets a command run past 20s", at: 100, total: 20_000, acknowledged: true },
    { name: "late ACK loses when stderr runs first", at: 20_001, total: 20_000 },
    { name: "late ACK loses when the timer runs first", at: 20_001, total: 20_000, timerFirst: true },
    { name: "late completion loses when stderr runs first", at: 20_001, total: 20_000, completion: true },
    { name: "late completion loses when the timer runs first", at: 20_001, total: 20_000, completion: true, timerFirst: true },
    { name: "--timeout lets a shell start after 20s", at: 21_000, total: 60_000, acknowledged: true },
    { name: "host execTimeoutS lets a shell start after 20s", at: 21_000, total: 60_000, acknowledged: true, perHost: true },
  ]) {
    test(`Windows SSH startup: ${name}`, async () => {
      let errors!: ReadableStreamDefaultController<Uint8Array>;
      let script = "";
      const { promise: exited, resolve: finish } = Promise.withResolvers<number>();
      const signals: string[] = [];
      const stdout = new ReadableStream<Uint8Array>({});
      const stderr = new ReadableStream<Uint8Array>({ start(c) { errors = c; } });
      const spawn = spyOn(Bun, "spawn").mockImplementation((...args: unknown[]) => {
        const options = args[1];
        if (!options || typeof options !== "object" || !("stdin" in options) || !(options.stdin instanceof Uint8Array))
          throw new Error("expected a Windows SSH command with the program on stdin");
        script = new TextDecoder().decode(options.stdin);
        return { stdout, stderr, exited, exitCode: null, kill(signal: string) { signals.push(signal); finish(255); } } as unknown as ReturnType<typeof Bun.spawn>;
      });
      jest.useFakeTimers();
      const clock = spyOn(performance, "now").mockReturnValue(0);
      try {
        const settings = perHost ? { execTimeoutS: total / 1000 } : undefined;
        const result = exec({ name: "win", ssh: "win", os: "windows", winShell: "powershell", settings }, "hostname", "auto",
          { timeoutMs: perHost ? undefined : total === 20_000 ? 0 : total });
        await Promise.resolve();
        const done = /__FLEET_DONE_[0-9a-f]+__/.exec(script)![0];
        const start = done.replace("_DONE_", "_START_");
        const framed = script.includes(`[Console]::Error.WriteLine([Environment]::NewLine + '${start}')`);
        const encode = new TextEncoder();
        clock.mockReturnValue(at);
        if (timerFirst || at < total) jest.advanceTimersByTime(at);
        const message = completion ? `\r\n${done}0\r\n` : at > 20_000 || acknowledged ? `${framed ? "\r\n" : ""}${start}\r\n` : start;
        errors.enqueue(encode.encode(`#< CLIXML\r\n<Objs><S S="progress">Loading</S></Objs>${message}`));
        await Promise.resolve();
        if (at > total) expect(signals).toEqual(["SIGKILL"]); // before running the pending timer
        if (acknowledged) {
          const runningAt = Math.max(at, 21_000);
          clock.mockReturnValue(runningAt);
          jest.advanceTimersByTime(runningAt - at);
          expect(signals).toEqual([]);
          errors.enqueue(encode.encode(`\r\n${done}0\r\n`));
          await Promise.resolve();
        }
        jest.advanceTimersByTime(total + 3_000);
        const reply = await result;
        expect(reply.code).toBe(acknowledged ? 0 : 124);
        if (acknowledged && total === 20_000) expect(reply.stderr).toBe("");
        if (!acknowledged) expect(reply.stderr).toEndWith("fleet: Windows SSH command startup timed out after 20s");
      } finally {
        clock.mockRestore();
        jest.useRealTimers();
        spawn.mockRestore();
      }
    });
  }

  test("Windows discovery spends the same 20-second startup budget as dispatch", async () => {
    jest.useFakeTimers();
    const clock = spyOn(performance, "now").mockReturnValue(0);
    const argv: string[][] = [];
    const killed = Promise.withResolvers<number>();
    const launch = Promise.withResolvers<void>();
    const spawn = spyOn(Bun, "spawn").mockImplementation((...args: unknown[]) => {
      const cmd = args[0] as string[];
      argv.push(cmd);
      if (cmd.includes("-EncodedCommand")) {
        clock.mockReturnValue(15_000);
        return { stdout: new Response("powershell\n").body!, exited: Promise.resolve(0) } as unknown as ReturnType<typeof Bun.spawn>;
      }
      launch.resolve();
      return { stdout: new ReadableStream(), stderr: new ReadableStream(), exited: killed.promise,
        kill() { killed.resolve(255); } } as unknown as ReturnType<typeof Bun.spawn>;
    });
    const prior = process.env.FLEET_WIN_SHELL;
    delete process.env.FLEET_WIN_SHELL;
    try {
      const result = exec({ name: "win", ssh: "fixture-startup-budget", os: "windows" }, "hostname", "auto", { timeoutMs: 0, fresh: true });
      await launch.promise;
      expect(argv[0]).toContain("ControlPath=none");
      expect(argv[0]).toContain("ConnectTimeout=20");
      expect(argv[1]).toContain("ConnectTimeout=5");
      clock.mockReturnValue(20_000);
      jest.advanceTimersByTime(5_500);
      expect(await result).toMatchObject({ code: 124, stderr: "fleet: Windows SSH command startup timed out after 20s" });
    } finally {
      if (prior !== undefined) process.env.FLEET_WIN_SHELL = prior;
      spawn.mockRestore();
      clock.mockRestore();
      jest.useRealTimers();
    }
  });

  for (const at of [19_999, 20_001]) {
    test(`a Windows SSH exit without markers at ${at}ms uses the startup deadline`, async () => {
      jest.useFakeTimers();
      const clock = spyOn(performance, "now").mockReturnValue(0);
      const done = Promise.withResolvers<number>();
      const spawn = spyOn(Bun, "spawn").mockReturnValue({
        stdout: new Response("unmarked\n").body!, stderr: new Response("").body!, exited: done.promise,
      } as unknown as ReturnType<typeof Bun.spawn>);
      try {
        const result = exec({ name: "win", ssh: "win", os: "windows", winShell: "powershell" }, "hostname", "auto", { timeoutMs: 0 });
        await Promise.resolve();
        clock.mockReturnValue(at);
        done.resolve(0); // The process exits before the overdue timer callback runs.
        expect(await result).toMatchObject({ code: at < 20_000 ? 0 : 124, stdout: "unmarked\n" });
      } finally {
        spawn.mockRestore();
        clock.mockRestore();
        jest.useRealTimers();
      }
    });
  }

  test("a real bash script reports its exit status even when a child keeps stdout open", async () => {
    const m = doneMarker();
    const script = withDoneMarker("echo out; (sleep 5 &); exit 7", "bash", m);
    const proc = Bun.spawn(["/bin/bash", "-s"], { stdin: new TextEncoder().encode(script), stdout: "pipe", stderr: "pipe" });
    const reader = proc.stderr.getReader();
    const started = Date.now();
    let err = "";
    while (!err.includes(m)) {
      const { value, done } = await reader.read();
      if (done) break;
      err += new TextDecoder().decode(value);
    }
    // The marker arrives when the script ends, long before the child lets go.
    expect(Date.now() - started).toBeLessThan(3000);
    expect(takeDoneMarker(err + "\n", m).code).toBe(7);
    proc.kill();
  });

  test("a command that reads stdin cannot swallow the rest of a bash program", async () => {
    const m = doneMarker();
    const script = withDoneMarker("echo before\ncat\necho after", "bash", m);
    const proc = Bun.spawn(["/bin/bash", "-s"], { stdin: new TextEncoder().encode(script + "\n"), stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(out).toBe("before\nafter\n");
    expect(takeDoneMarker(err, m).code).toBe(0);
  });

  test("the PowerShell wrapper ships the program base64-encoded", () => {
    const m = doneMarker();
    const wrapped = withDoneMarker("Write-Output 'héllo ✓'", "powershell", m);
    const b64 = /FromBase64String\('([^']+)'\)/.exec(wrapped)![1]!;
    expect(Buffer.from(b64, "base64").toString("utf8")).toStartWith("Write-Output 'héllo ✓'\n$__fleetOk = $?");
    expect(wrapped).toContain(`'${m}'`);
    expect(/^[\x20-\x7e\r\n\t]*$/.test(wrapped)).toBe(true);   // the wrapper itself is pure ASCII
  });

  test("a PowerShell program keeps $_, nested double quotes and newlines through the wrapper", () => {
    const program = `Get-ChildItem | ForEach-Object {$_.Name}\npowershell -NoProfile -Command "Write-Output \\"a $($_) b\\""`;
    const wrapped = withDoneMarker(program, "powershell", doneMarker());
    const b64 = /FromBase64String\('([^']+)'\)/.exec(wrapped)![1]!;
    expect(Buffer.from(b64, "base64").toString("utf8")).toStartWith(program + "\n$__fleetOk = $?");
    const { args, stdin } = buildArgs({ name: "w", ssh: "w", os: "windows" }, wrapped, "powershell");
    expect(args.join(" ")).not.toContain("$_");
    expect(new TextDecoder().decode(stdin!)).toBe(wrapped + "\n\n");
  });
});

describe("colour", () => {
  test("only for a terminal, NO_COLOR always wins, FORCE_COLOR restores it", () => {
    expect(useColor({}, true)).toBe(true);
    expect(useColor({}, false)).toBe(false);
    expect(useColor({ NO_COLOR: "1", FORCE_COLOR: "1" }, true)).toBe(false);
    expect(useColor({ FORCE_COLOR: "1" }, false)).toBe(true);
    expect(useColor({ FORCE_COLOR: "0" }, false)).toBe(false);
  });
});
