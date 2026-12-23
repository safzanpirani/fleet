---
name: fleet
description: Run commands, launch detached background jobs, restart services, push files, screenshot desktops, and read live status across a fleet of machines (Linux, Windows, and Mac boxes) over SSH without quoting problems, through the `fleet` CLI. Use when the user wants to exec/run something on one or many of their boxes, spawn a long-running job that outlives the SSH session (and tail/wait/kill it), restart or tail logs for a service, copy a file to host(s), screenshot a remote machine, check fleet/host/GPU status or the status dashboard, drive a remote desktop with `fleet cu`, or mentions fleet, @linux/@windows/@gpu, or "all my machines / servers".
---

# fleet

`fleet` is a global CLI (installed from the repo, on PATH via `bun link`) that drives a
set of machines over SSH. It sends each program over stdin to `bash -ls` on Linux and
macOS and to PowerShell `-Command -` on Windows, so pass commands as they are and never
escape them. Prefer `fleet exec` over raw `ssh` for these machines. A small MCP server
covers clients without a shell (see below); agents with a shell use the CLI.

Host names, groups, and recipes come from `fleet.config.json`; the examples below use the
placeholder hosts from `fleet.config.example.json` (`web`, `gpu-box`, `win-box`, `vps`,
`laptop`). Substitute your own.

## Quick start

```sh
fleet ls                      # every host: reachability and configured services (alias: fleet hosts)
fleet status                  # live CPU, memory, disk and GPU table (from the dashboard)
fleet exec win-box "nvidia-smi"
```

## Commands

| Command | Use |
|---|---|
| `fleet exec [--cwd dir] [--wsl] [--sudo] [--fresh] [--confirm-reboot] [--raw] [--json] <sel> "<cmd>"` | Run a command on host(s) and wait for it. Exits 0 or 1; with `--raw` on one host it exits with the remote code. `--cwd` expands a leading `~` and fails fast (exit 127) if the directory is missing. `--wsl` runs inside WSL on Windows boxes. `--raw` prints only remote stdout. `--sudo` runs it as root on POSIX hosts (passwordless sudo, or `hosts.<h>.sudo.passwordFile` sent over ssh stdin); with `--wsl` on a Windows box it runs as WSL root through `wsl -u root`, with no password. `--fresh` logs in again instead of reusing the shared connection. Reboot-looking commands need `--confirm-reboot`. |
| `fleet exec --script <file\|-> [--interp cmd] <sel> [ARG…]` | Run a local script file or stdin on host(s). Fleet picks the interpreter from the file extension, else from a supported shebang, so an extensionless file with `#!/usr/bin/env python3` runs under python3. Untyped stdin requires `--interp`. Tokens after `<sel>` reach the script as `$1…`, PowerShell `$args`/`param()`, or argv. |
| `fleet spawn [--wsl] [--elevated] [--fresh] [--cwd dir] [--json] <sel> "<cmd>"` | Launch a detached job that outlives the SSH session and returns a `host:id`. `--wsl` runs it under `bash -l` in a Windows box's WSL distro, so `> /tmp/x` lands in WSL. `--elevated` gives a Windows job the administrator token (storage/CIM cmdlets need it). |
| `fleet jobs [<sel>]` | List detached jobs across the fleet (starting ○ / running ● / exited ○ / dead ✗). |
| `fleet jobs log <host:id>` | Full captured output of a job. |
| `fleet jobs tail <host:id> [-n N] [-f]` | Last N lines; `-f` streams live until the job exits (or Ctrl-C), from a terminal or a pipe. |
| `fleet jobs wait <host:id> [--until <regex>] [--timeout S]` | Block until the job exits (or its output matches `--until`). Scriptable exit code: job's own code on exit, `0` on match, `124` on timeout, `1` for a dead runner or `launch-unconfirmed`. |
| `fleet jobs kill <host:id>` | TERM the verified job process tree and escalate against surviving descendants. |
| `fleet jobs rm <host:id>` | Remove one finished or dead job's spool. Refuses a running job and one that has not recorded a PID yet. |
| `fleet jobs prune [<sel>] [--all]` | Remove finished job spools (`--all` also drops dead ones; never touches running). |
| `fleet cp [-r] [--resume] <local> <sel>:<remote>` | Copy a file to host(s), fanning out across a group. `fleet push` and `fleet pull` are aliases of `cp`. `--resume` copies with rsync `--partial`, so rerunning after a drop continues the partial file (POSIX hosts only). A single-host copy on a terminal shows a progress meter. |
| `fleet read [--lines N-M] <sel>:<path>` / `fleet write [--anchor A] <sel>:<path> --content-file F` | Read a text file as numbered lines with an anchor, then change it with `edit --anchor A` or `write --anchor A`; both refuse when the file changed since the read. `write` without an anchor only creates. |
| `fleet edit <sel>:<path> --old S --new S` | Edit a remote file in place, reject ambiguous matches, and print the diff. `--old`/`--new` are literal; `--escapes` turns `\n`, `\t` and `\\` in them into a newline, a tab and a backslash. `--old-file`/`--new-file <file or ->` read multi-line text from a file or stdin. `--edits <file or ->` applies a JSON array of `{"old","new","all"}` to one file: one read, one write, nothing written if any edit fails. In a file that is CRLF (or LF) throughout, newlines in `--old`/`--new` are converted to match it. A miss names its likely cause by line number. `--sudo` edits root-owned files as root (POSIX; passwordless sudo or the host's configured sudo password). |
| `fleet diff [-U N] [--json] <A> <B>` | Unified diff of two text files, each `<sel>:<path>` on one host (any OS) or a local path: `fleet diff web:/etc/nginx/nginx.conf ./nginx.conf`, or two hosts against each other. Read-only. Exits 0 identical, 1 different, 2 error, like `diff(1)`. Refuses binary files and files over 4 MiB. `--json` gives `{identical, a, b, diff}`. |
| `fleet watch [-n S] [--diff] [--until <regex> [--timeout S]] <host> [--] <cmd…>` | Rerun one command on one host every `-n` seconds (default 2, minimum 0.5) through the normal exec path, like `watch(1)`. On a terminal it redraws under a header with the host, command, interval, time and exit code; `--diff` highlights changed lines. Piped, each run follows a timestamp line. `--until` exits 0 once stdout or stderr matches (case-sensitive JavaScript regex matched locally; `^`/`$` anchor lines), and `--timeout` exits 1 without a match. Use it instead of a sleep loop: `fleet watch -n 5 --until '^active' --timeout 120 web -- systemctl is-active nginx`. |
| `fleet shot <host> [--output NAME\|main\|N] [--region top-right\|…\|X,Y,W,H] [--wake] [--out\|-o f] [--grid] [--no-open]` | Screenshot the remote desktop to a local image (WebP by default; `--grid` overlays a coordinate ruler). `--output` captures one monitor and `--region` part of it (the main monitor when `--output` is omitted); `--list` shows the layout. `--wake` switches powered-off Wayland monitors on for the capture; on Windows it switches sleeping monitors on and leaves them on. Alias: `fleet screenshot`. |
| `fleet remote <host> [--view-only] [--listen [ADDR]] [--port N] [--no-open]` / `fleet remote <host> install\|stop` | Live desktop control for a **person** in a browser: VNC on the host (TightVNC on Windows, x11vnc/wayvnc on Linux, Screen Sharing on macOS), forwarded over ssh, served as noVNC on 127.0.0.1 under a token URL. Runs in the foreground until Ctrl-C; start it as a long-lived background service, never a blocking call. `install` once per host. `--listen` alone means 0.0.0.0 and prints a URL per network address for another device. Several monitors (Windows, X11) get a screen picker in the page. Agents drive desktops with `cu`, not this. Follows the `cu` gate. |
| `fleet webcam <host\|local> [--device D] [--out f.png] [--list] [--stream [--fps N] [--width PX] [--for S] [--vo kitty\|text] [--window\|-W]]` | List cameras, save a PNG photo, or play a live camera stream in the terminal (Kitty graphics or half-blocks) or a local `mpv`/`ffplay` window. |
| `fleet session <sel>` | Logged in, **locked**, or at the login screen; idle time where the desktop reports it; which displays are off. Check it before `cu` or `shot`. Several hosts take one comma selector (`fleet session web,laptop`); a second positional is a usage error. |
| `fleet drop <sel>` | Close the shared ssh connection (and a Windows host's kept-open session) so the next call logs in fresh, e.g. after `usermod -aG docker`. |
| `fleet boot <machine> [--entries]` · `fleet switch <machine> --to <os> [--dry-run] [--yes]` | Which boot of a dual-boot machine is live, its UEFI entries, and reboot into another boot with every phase printed (see **Dual-boot machines**). |
| `fleet hostkey <host> [--pin]` · `fleet find <machine\|mac> [--from <host>]` | Pin a boot's host key under its `hostKeyAlias`; find a machine's LAN address by MAC. |
| `fleet cu <host> <args…> [--out f.png]` | Computer use through [cua-driver](https://github.com/trycua/cua): `install`, or pass a tool + JSON (`click`, `type_text`, `get_window_state`…). |
| `fleet cu <host> click\|key\|type\|act <target> …` | Verified input: resolves the target, sends an explicit `window_id`, and reports `changed`, `no_change` or `indeterminate`. |
| `fleet cu <host> windows [target]` · `shot-window <target>` | List windows (blockers flagged) or capture one, with owned popups composited in. |
| `fleet cu <host> elements <target> [filter]` · `verify <target> …` | List a window's controls with tokens (no screenshot), or check its state with `verify_state`. |
| `fleet cu <host> click\|set\|type <target> --label TEXT` · `menu <target> <item…>` | Act on a control by label or `--element TOKEN` instead of x,y; invoke a native menu path. |
| `fleet cu <host> regions <target> [filter]` · `click <target> --region TEXT` | Read text and icons from a window's pixels with the optional Cua Perception extension, and click one bound to its capture. For windows with no accessibility tree. |
| `fleet cu <sel> perception [status\|install\|remove]` | Check, install (≈420 MB signed download on the host, AGPL-3.0 component), or remove the cua-perception extension. |
| `fleet cu <host\|phone> task <target> <goal> --verify TEXT --input K=V` | Hand a bounded subtask to Jev, which picks each next control action until the criteria hold. Needs `TYPESAFE_API_KEY`; one paid request per step. |
| `fleet restart <host> <service>` | Restart a **configured** service (see config). |
| `fleet bios <sel> [--yes]` | Reboot Windows UEFI/systemd Linux hosts into firmware setup. |
| `fleet logs <host> <service> [-n N] [-f]` | Recent logs / status for a service. `-f` streams new journal lines until Ctrl-C, on one host only (systemd units; Windows backends have no followable log). |
| `fleet gpu [--json]` | Every GPU: util · free VRAM · temp · loaded model. |
| `fleet disk [sel] [--json]` | Live free space on every mounted volume. |
| `fleet du <sel>:<dir> [-n N] [--timeout S] [--json]` | The N (default 15) largest children of a remote directory plus the total, the same on Linux, macOS and Windows. `! partly unreadable` and a `≥` total mean permission errors hid part of a child; a timeout keeps the children already measured and says how many. Use this instead of `du` or `Get-ChildItem` through `exec`. |
| `fleet which <cmd> [sel] [--version] [--json]` | Where a program resolves on each host (bash `command -v`; Windows `Get-Command`, so .exe, .cmd and .ps1 all count), or `missing`. `--version` adds the first line of `<cmd> --version`, killed after 5 s. Without a selector it asks every reachable host and names the skipped ones on stderr. Exits 1 when a host fails or no host has it. |
| `fleet ps <sel> [filter] [--sort cpu\|mem] [-n N] [--json]` | Processes, the same columns on Linux, macOS and Windows: pid, parent, cpu, memory, age, owner, command line. Marks rows a fleet job started (`job:ID`) and rows `kill` refuses (`protected`). The filter matches names (or a pid), never command lines. |
| `fleet ports <sel> [filter] [--udp] [--json]` | Listening TCP ports (`--udp`: bound UDP sockets) with address, pid and process name, the same columns on Linux, macOS and Windows. The filter matches a port number exactly or a process name as a substring. On Linux another user's process shows without pid and name unless fleet runs as root. |
| `fleet kill <sel> <pid[,pid…]\|name> [--tree] [--force] [--all] [--system] [--grace S] [--dry-run] [--sudo] [--yes] [--json]` | Stop processes. Shows the plan, sends SIGTERM (taskkill on Windows), waits, and with `--force` kills survivors. A name matching several processes is refused with the list unless `--all`. Never touches fleet's own session. System processes (sshd, launchd, svchost, explorer…) need `--system`. Anything no fleet job started needs `--yes` non-interactively. Each pid's name is checked again before its signal. Use this instead of `pkill`, `taskkill` or `Stop-Process` through `exec`. |
| `fleet status [host] [--json]` | Live stats pulled from the dashboard API. |
| `fleet top <host>` | Live terminal btop for one host (interactive; runs until Ctrl-C). |
| `fleet run <recipe>` | Run a saved playbook from config (stops on first failure). |
| `fleet proxy [list]` · `check [name…]` · `drop <sel>` | Configured proxies and what routes through each; probe each endpoint and re-run its `verify` fetch through it; close ssh control masters after a route change. `--proxy NAME\|URL` / `--no-proxy` override the route on any command (before the selector). |
| `fleet tools status [tool] [sel]` | Report stale CLI and skill installations. Use `tools sync` to ship source, a launcher, and paired skills. |
| `fleet skills list` · `status [set] [sel]` · `sync <set\|--all> [sel] [--force] [--dry-run]` | Ship whole agent skill directories named by the config's `skills` sets. Status reads tree hashes: current, stale, drifted (edited on the host), unmanaged, missing, orphan. Sync holds drifted and unmanaged skills unless `--force` and never deletes. A skill a `tools` entry ships stays with `tools sync`. |
| `fleet config [<host>] [--json]` | Each effective knob (exec deadline, probe cap, done grace, ssh mux and persist, shot and webcam defaults, route grace, parallelism) with its source (`env`, `host`, `defaults`, `built-in`), plus the features the config refuses on the host. Reads config only. |
| `fleet ssh <host>` | Interactive shell. |

## Prefer the LAN entry over the Tailscale one

A machine can appear in `fleet.config.json` twice: once on the local network and once over
Tailscale. Use the LAN entry. Tailnet traffic can leave the network and come back, so a
large copy over the Tailscale entry wastes bandwidth.

Name them so the transport is obvious: the plain name for the LAN box and a `-ts` suffix
for its Tailscale twin (`lan-host` / `lan-host-ts`). `fleet ls` shows the ssh alias for
every host, and a `routes` entry (`{"prefer": ["lan-host", "lan-host-ts"]}`) falls back
to Tailscale automatically only when the LAN box does not answer. Dual-boot `machines`
probe LAN first too.

### Command options

Use `exec --argv <selector> -- <program> <arguments...>` to preserve argument boundaries. Quote values for the local shell. Argv mode cannot combine with script mode. Without `--argv`, Fleet also keeps every boundary when a word after the program is empty or contains whitespace, so `fleet exec <selector> -- bash -c "a; b"` passes `a; b` to bash as one argument. Otherwise it joins the words with spaces. On PowerShell hosts a word that is only a parameter name, such as `-Recurse`, stays unquoted so cmdlets bind it.

`jobs tail --include REGEX --exclude REGEX -n N` filters on the host before the line limit. Inclusion runs before exclusion. Filters and `jobs wait --until` patterns are case-sensitive. POSIX hosts use ERE; Windows uses .NET regex. Filtered output has a 64 KiB limit and reports truncation. Filters cannot combine with follow.

`restart`, `logs`, and `svc` accept a configured alias or `--unit NAME --type TYPE`. Types are `systemd`, `systemd-user`, `winservice`, `nssm`, and `schtask`. Explicit units reject wildcards and report incompatible hosts. `restart` and `logs` support `--json`. `logs --raw` preserves stdout and sends diagnostics to stderr. Windows logs return service or task status.

`reboot <selector> --yes --wait --timeout 300` observes the host stop answering before accepting SSH readiness. A timeout reports the last phase. Fleet never resends a reboot trigger after a lost acknowledgement.

Fleet-owned `--json` options produce one JSON value on early failures. Error envelopes contain `ok`, `error.code`, `error.message`, and `command`. Payload flags do not enable JSON mode. Existing per-host result shapes remain unchanged.

`tools sync` verifies that the remote shell selects the installed command before recording success. A shadowing command causes sync to fail and report its resolved path. Adjust PATH or manage the competing installation before rerunning sync. `tools status` compares manifests and does not verify current launcher resolution.

`tools stamp` refuses skill-version downgrades and unorderable versions. Refusal preserves the complete skill file and its date. Use valid SemVer versions and update the package version before stamping.

Missing-config errors omit Bun embedded paths and recommend `FLEET_CONFIG`. Inspect the config path named in validation errors. A compiled Fleet reads `fleet.config.json` beside its executable before later fallbacks.

## Selectors

Anywhere `<sel>` appears: a hostname, logical route, group, `all`, Daytona
`dt:<id|name|prefix>`, or a comma-mix (`vps,@gpu`). Groups: `@linux` `@windows`
`@mac` `@gpu`, plus custom ones from config (e.g. `@servers`).

## Critical rules

- **Don't escape commands.** `fleet exec vps 'echo "a & b | c"'` arrives unchanged.
- **Fleet flags go before the selector or directly after it.** `fleet exec --cwd /srv web ls` and `fleet exec web --cwd /srv ls` do the same thing. A fleet flag at the end of the command, or one given twice, is refused. Use `fleet exec web -- program --json` (or the same separator with `spawn`) to keep every following token in the remote command. An unquoted `--cwd ~/x` that the local shell expanded to this machine's home is sent as `~/x`.
- **Never wrap a Windows program in `powershell -Command "…"`.** `fleet exec` already runs PowerShell. The outer session expands `$variables` inside the double quotes first, so the error (`The term '=' is not recognized`) does not mention quoting. Fleet prints a note when it sees the wrapper, and the same for `wsl bash -c "…"`: use `fleet exec --wsl <host> '…'`.
- **Command syntax is the target's native shell**: bash for Linux hosts, **PowerShell**
  for Windows hosts. So `fleet exec all "uptime"` works on Linux but fails on Windows
  (no native `uptime`). For cross-OS, pick portable commands or scope by group
  (`fleet exec @linux ...`).
- `restart` and `logs` accept configured aliases or explicit `--unit NAME --type TYPE` targets. Run `fleet ls` to see configured services.
- `fleet top` is a live foreground loop. Run it only interactively; use
  `fleet status <host>` for one-shot output.
- A non-zero exit on any host makes `exec` and `cp` exit non-zero.
- **Use `--script` for stdin programs and quote-heavy PowerShell.** Fleet accepts a supported shebang or an explicit `--interp`. It rejects untyped stdin.
- **Use real newlines with `fleet edit`.** The CLI preserves argument bytes and does not translate the characters `\\n` unless you pass `--escapes`, which turns `\n`, `\t` and `\\` in `--old`/`--new` into a newline, a tab and a backslash. A leading `~` in Unix edit paths expands safely. Type `\n` newlines even for a Windows CRLF file; fleet converts them to the file's style.
- **Several changes to one file? One `fleet edit --edits -` call.** Pipe a JSON array such as `[{"old":"a","new":"b"},{"old":"x","new":"y","all":true}]`. Edits apply in order, and if any edit misses, the file is left unchanged.
- **Sync paired skills to every agent root.** `fleet tools sync` installs `SKILL.md` under `~/.claude/skills`, `~/.agents/skills`, and `~/.openclaw/skills`.
- **"<feature> is disabled on <host> by the fleet config" is the owner's policy.** The config refuses that command family on that host (`fleet ls` lists each host's `disabled` features). Do not route around it with `exec`, a raw `ssh`, or another command; ask the user.
- **Windows shell:** fleet uses a host's configured `winShell` (`pwsh` or `powershell`)
  without an extra discovery round-trip. When omitted, it auto-prefers **PowerShell 7
  (`pwsh`)** and falls back to Windows PowerShell 5.1. Override every host with
  `FLEET_WIN_SHELL=powershell|pwsh`.
- **Screenshots default to WebP** (lossless via `cwebp -z 0`, crisp text, smaller) when
  `cwebp` is on the local machine; otherwise PNG. Pass `--out foo.png` to force PNG. Applies to `shot` and
  `cu` image pulls.
- `fleet shot` needs a **logged-in interactive session** to capture a real desktop.
  On Windows it hops into the user session via a one-shot interactive task (sshd runs
  in session 0 with no desktop), so a direct grab would otherwise be blank. The task runs
  under a headless `conhost`, so no terminal window opens, and it captures at full
  resolution under display scaling. A **headless**
  box with no monitor returns black 800×600 unless it has a virtual display (a Virtual
  Display Driver pinned to a resolution). Nothing can capture when no user is logged in
  (lock screen).

## Detached jobs (`fleet spawn` / `fleet jobs`)

`exec` blocks and returns the exit code. `spawn` launches a job that outlives the SSH
session and returns a `host:id`. Use `spawn` for long work (training runs, builds, 8 h
jobs) instead of holding an `exec` or a backgrounded SSH session open.

- **State lives on the host.** Each host keeps a spool at `~/.fleet/jobs/<id>/` (`cmd`,
  `cwd`, `pid`, `out`, `exit`), and every `jobs` verb reads it through the same `exec`.
  Jobs are addressed as `host:id` (for example `gpu-box:mqtn19dk-96px`).
- **Linux** uses `setsid`, **macOS** uses `nohup`, and **Windows** uses an interactive Scheduled Task.
- Linux runners carry an ownership marker. The marker keeps a live job visible when its child process changes the runner command line.
- `jobs wait` retries brief SSH failures and spool-visibility delays. Three consecutive failures stop the waiter with the underlying error.
- A spool without a PID or valid exit record is `starting`. After a 120-second startup grace, three consecutive successful no-PID observations end the wait as `launch-unconfirmed` with CLI exit code `1`. The grace uses the spool age when available; otherwise it starts at the first observation. The scheduler may still start the job. Inspect the existing job before submitting another launch. A valid exit record wins over a missing PID. Inspection failures reset the observation count. Polling never writes to the spool.
- `wait --until '<regex>'` returns as soon as the output matches (for example a
  "Recovered.*1/1" marker). Plain `wait` blocks until exit and returns the job's code,
  so `fleet jobs wait gpu-box:<id> && deploy` works.
- A typical flow: `fleet spawn --cwd /srv/app gpu-box "./train.sh"`, then `fleet jobs`,
  then `fleet jobs tail gpu-box:<id> -f` or `fleet jobs wait gpu-box:<id> --until '<rx>'`, then
  `fleet jobs rm gpu-box:<id>` when done. `fleet jobs prune` removes every finished job on the
  host, including other sessions' logs. MCP can list jobs and read their logs; everything else is CLI only.
- When a launch reply is lost, `spawn` reads the job's spool once over a new login. A PID the
  runner recorded means the job started, and spawn reports success. Otherwise it returns
  `ok: false` with the attempted ID; inspect that spool before resubmitting. Fleet never retries a launch.

## Exec behavior you can rely on

- **Windows exit codes are accurate.** A PowerShell program stops at its first terminating
  error (`throw`, a cmdlet under `-ErrorAction Stop`) and exits 1; a failing native command
  as the last statement reports its own code (`cmd /c exit 3` → 3). `exit N` above 1
  reports N through the kept-open session (below); only the one-shot fallback collapses it to 1.
- **Unicode survives both ways on Windows.** The program travels base64-encoded and the
  output is UTF-8. Detached Windows jobs get `PYTHONUTF8=1`, so a Python tool that prints
  ✓ or emoji does not fail with a cp1252 codec error.
- **A remote command that runs ssh or scp itself, or leaves `cmd &` behind, does not hang**
  `fleet exec`. The script reports its own completion; fleet waits `FLEET_DONE_GRACE_MS`
  (default 1500) for output to drain, then returns with the reported exit code.
- **Windows exec reuses a kept-open pwsh.** After the first call to a Windows host, a
  background `fleet __win-session` process keeps one pwsh open over its own ssh
  connection, and later calls take ~50-250 ms instead of ~0.6 s. Each call runs in a
  child scope from the home directory, with environment variables restored after;
  `$global:` state and imported modules carry over. Each program runs as a script file,
  so `exit 7` reports 7 exactly (one-shot pwsh reports 1). Only a missing, starting or
  explicitly busy broker permits one-shot fallback. Losing a reply after acceptance
  reports unknown execution status and never replays the program. A timeout restarts
  the session; it closes after 10 idle minutes (`FLEET_WIN_SESSION_IDLE_S`).
  `FLEET_WIN_SESSION=0` turns it off. Startup has an advisory lifetime lock, and a
  separate transport closes SSH on broker EOF, even after broker SIGKILL. Remote
  teardown depends on the Windows SSH server; detached processes may outlive it.
  Each call snapshots private temporary output handles; late detached-child output
  is discarded and cannot enter a later call. Use `spawn` for durable job output.
  A call whose PowerShell output never arrived fails with "the Windows session lost
  this program's PowerShell output" and restarts the session; the program already
  ran, so rerun it only if it is safe to run twice. Native command output,
  `Write-Host`, `[Console]::Out` and formatted objects arrive in the order the program
  wrote them. `fleet switch` sends its reboot trigger over a new login.
- **A timeout keeps the output that arrived.** `fleet exec --timeout N` returns the stdout
  and stderr printed before the deadline, adds `fleet: command timed out after Ns` to
  stderr, and reports code 124; `--json` also sets `timedOut: true`. The remote
  command may still be running.
- **Fleet works inside an ssh login to Windows.** sshd hands that login an OpenSSH fd
  table (`<guid>_POSIX_FD_STATE`), and an ssh.exe that inherits it hangs on piped stdio.
  Fleet drops the variable from every ssh, scp and ssh-keygen it starts.
- **Local stdin is never forwarded.** The remote program travels on ssh's stdin, so
  `fleet exec host 'bash -s' < job.sh` would run nothing. A command that reads stdin
  (`bash -s`, `python3 -`, `cat > f`) with a file or pipe on local stdin is refused; use
  `fleet exec --script - --interp bash host < job.sh`. Fleet never reads your stdin
  itself, so `while read` loops around it keep working.
- **Group changes need a new login.** Fleet reuses one ssh connection per host for a
  minute and a Windows PowerShell session for ten. After `usermod -aG`, pass `--fresh`
  or run `fleet drop <host>`.
- **Formatted objects print normally on Windows.** `Select-Object`/`Format-Table` output
  used to arrive after the completion marker and be reported as lost; each program now
  flushes its own formatter.
- **Commands that read stdin see EOF.** Scripts arrive over stdin, and fleet keeps a
  command that reads stdin from swallowing the rest of the script.
- **Output is plain text when piped**, with no ANSI codes. `FORCE_COLOR=1` restores
  colour, and `| head` exits cleanly.

## Dual-boot machines

A `machines` entry lists the host entries of each boot of one box. All boots answer on
the same addresses, so give each boot's host entries a distinct `hostKeyAlias`; fleet then
checks keys strictly under that name and cannot reach the wrong OS.

- **Always `fleet switch <machine> --to <os> --dry-run` first.** It shows the trigger: a
  configured `switch` command (a string, or an object keyed by the live boot), or a
  one-time UEFI boot looked up by the target's `firmware` label (`bcdedit` on Windows,
  `efibootmgr` on Linux). A missing label refuses before anything reboots. The real run
  prints each phase, says so when the source never goes down, and names the boot that
  answers on a timeout.
- **Never reboot through `exec`.** `exec` and `spawn` refuse reboot-looking commands
  (`reboot`, `shutdown /r`, `systemctl reboot`, `Restart-Computer`, `boot-<os>` helpers)
  without `--confirm-reboot`.
- A failed `exec` to one boot of a dual-boot machine (a DNS or timeout error) adds a `▲`
  line naming the OS that is live and the `fleet switch` command for the boot you asked for.
- `fleet boot <machine> --entries` lists UEFI entries and flags ones off the first EFI
  partition. `fleet hostkey <host> --pin` records a boot's key while that boot is up and
  refuses the wrong boot's key; `fleet switch` pins an unpinned target on arrival when
  the other boots of the same OS are pinned. `fleet find <machine> --from <linux host>`
  finds a boot that came up on a new DHCP address, by the machine's `mac`.

## Computer use: the `computer` tool

Use this first for app windows on a Mac that runs machand or a Windows PC that runs winhand
(`"cuBackend": "winhand"` in the config). One call names an app, sends every step you already
know and returns what changed. The app stays in the background.

If your harness has a `computer` tool, call it. Otherwise keep one mcpc session open; it holds the
control numbers and the connection, and it is about ten times faster over SSH than separate
`fleet cu` calls:

```sh
echo '{"mcpServers":{"fleet-cu":{"command":"fleet","args":["mcp","cu"]}}}' > /tmp/fleet-cu.json
mcpc connect /tmp/fleet-cu.json:fleet-cu @cu     # npm install -g @apify/mcpc; reuse @cu afterwards
mcpc @cu tools-call computer '{"host":"laptop"}'                               # what is open
mcpc @cu tools-call computer '{"host":"laptop","app":"TextEdit","find":"font"}' # numbered controls
mcpc @cu tools-call computer '{"host":"laptop","app":"TextEdit","actions":[{"do":"menu","text":"File > New"},{"do":"type","text":"Hello"},{"do":"key","text":"cmd+b"}]}'
```

- **Actions:** `click` `double_click` `right_click` (`on`) · `type` (`text`, `on`, `enter`) adds
  text · `set` (`on`, `text`) replaces a field, picks a list option, moves a slider or sets a
  checkbox to on or off · `key` (`"cmd+s"`) · `menu` (`"File > Export…"`, Mac) · `scroll`
  (`direction`, `amount`) · `wait` (`text`, `gone`, `seconds`) · `open` (an app, file or URL) ·
  `window` (`focus`, `minimize`, `maximize`, `restore`) · `read` (`on`, `text`, `amount`) brings a
  control's full text or the matching lines · `keep` (`on`, `text`: a name) stores a value for
  `{name}` in later texts · `expect` (`on`, `text`, `gone`) stops unless it is so · `close` (the
  window, or `on` a tab; `text`: `save`, `all` or `keep`).
- **Across windows:** a step with `"app"` goes on there:
  `[{"do":"keep","on":"Total","text":"sum"},{"app":"Mail","do":"type","on":"Body","text":"{sum}"}]`.
- **Put away what you opened.** The reply ends with it. When the job is done, `close` with `all`,
  or with `keep` if the person should have it. What is `not sure whose` stays open.
- `… 57: 380 more rows` is a folded part; `"find":57` shows it. `No reaction yet` means look again.
- `read`, `keep` and `expect` refuse fields that may take a password: on Windows every text field,
  on a Mac with a machand older than 0.1.2 as well.
- **`on`** is a control's number from the view, its exact name, or `[x,y]` in the last picture.
  A number stays the same while the control exists.
- **Send known steps together.** They stop at the first failure, and the reply says what was not
  done. The reply also shows the changes, so do not look again after acting.
- **"done" means the step was sent.** Check the changes. After a failure or an unknown outcome,
  look before you repeat a step.
- `"picture":true` adds an image. With mcpc, save it with `--json … | jq -r '.content[] |
  select(.type=="image").data' | base64 -d > window.jpg`. mcpc exits 2 when the tool fails.
- **Finder on a Mac:** `set` on a file gives it another name; the ending has to stay. For a new
  folder: `menu` File > New Folder, `type`, `key` return. Here `type` replaces the selected name.
- Open and save panels on a Mac take `type` and `click`. Keys such as escape do not reach them.
- `window` with `focus` interrupts the person; use it only when a background step is refused.
  Do not answer system permission or password prompts unless the user asked for it.
- winhand hosts also have `fleet cu <host> daemon status|install|restart|remove` and the verbs
  `windows`, `observe`, `click`, `set`, `type`, `key`, `wait` and `batch`. The `computer` tool is
  newer there; fall back to these verbs if it misbehaves.

## Computer use (`fleet cu`) with cua-driver

`fleet cu <host> …` drives a host's desktop through cua-driver (trycua/cua), a
self-contained binary that runs a `serve` daemon in the interactive session and exposes
computer-use tools. Like `fleet shot`, it needs a logged-in desktop; a Windows machine
also needs a real or virtual display.

- **Install or update:** `fleet cu <selector> install` runs each host's official
  current-release installer. Windows registers the `cua-driver-serve` autostart task
  and runs `autostart kick`, with one-time UAC elevation for RunLevel=Highest.
  Linux creates and enables `cua-driver.service` when absent, then rewrites a
  `fleet-session.conf` drop-in and a start script on every install. The script finds
  the live Wayland socket and Hyprland instance at each daemon start and enables
  cua-driver's Wayland backend; before the compositor is up it exits 1 and systemd
  retries. Download, installation, and service restart failures return a non-zero exit.
- **Multi-monitor Wayland.** On Hyprland or sway with several monitors, fleet answers
  `get_screen_size` and `get_desktop_state --out FILE` for the main monitor itself,
  because cua-driver refuses them. A desktop capture while a monitor is off (DPMS) is
  refused at once; check `fleet session <host>` and use `fleet shot <host> --wake`.
  On Linux, `fleet cu <host> apps` lists only processes that own a window (`--all`
  shows the rest).
- **Target by anything.** Every verb takes a pid, a process name (with or without
  `.exe`), an app display name, or a window title. One resolver serves all of them,
  and it reports which identity matched.
- **Controls before pixels.** Read a window's controls, act on them by name, and check the
  result by state. None of it needs a screenshot, and it works on a background window:
  - `fleet cu win-box elements charmap [filter] [--role Button] [--json]` lists each
    control's `element_token`, role, label, value, actions (`invoke`, `set_value`,
    `toggle`, `expand`…), and its center in window-local pixels as a fallback.
  - `fleet cu win-box click charmap --label "Advanced view"` · `set charmap "text" --label
    "Characters to copy"` · `type <target> "text" --label Search` · `key`/`scroll`/`hotkey`/`act`
    take the same `--label TEXT [--role R] [--nth N]` or `--element TOKEN` in place of x,y.
    An exact label beats a substring. An ambiguous label is refused with every candidate's
    token listed.
  - `fleet cu win-box menu notepad File "Save As..."` invokes a native menu path through
    accessibility. It never falls back to pixels.
  - `fleet cu win-box verify charmap --label "Search for"` or `verify <target>
    '[{"element":{"selector":{"role":"Edit"},"exists":true,"value_equals":"x"}}]'` runs
    `verify_state`: `satisfied` exits 0, while `unsatisfied` and `unknown` exit 1. Prefer it
    over the pixel `effect` whenever the outcome shows up in the tree: a blinking caret
    makes the pixel check report `indeterminate`.
    `--value` ignores surrounding whitespace, since UIA pads values (`"69104 "` in
    Calculator, `"Ω\r"` in Character Map); a match found only after trimming still waits
    out the driver's ~5 s poll first.
  - `fleet cu win-box open explorer 'C:\Windows'`, `open notepad`, or `open https://bun.sh`
    (default browser) launches through `launch_app` and prints the window to address next.
  - `fleet cu win-box elements "<title>" --task "open the Fonts folder"` hides the controls
    Gemini Decision 2 is confident the task does not need: Explorer at `C:\Windows` went
    from 295 rows to 18 with Fonts kept, in ~1.6 s. It needs `GEMINI_API_KEY`,
    runs only past 30 rows, and fails open.
  - cua-driver's CLI exits 0 even when it refuses. Raw `fleet cu <host> <tool> <json>`
    exits 1 with `fleet: the driver reported …` when the reply is a refusal, `isError`, a
    failed delivery, or a lookup code such as `window_id_not_found`. A plain-text error
    (Windows prints some that way) still exits 0, so read the reply.
  - A token from one call stays valid in the next (the daemon keeps the cache) until a
    new tree read of that window replaces it.
  - A reply with `escalation.reason: delivery_failed` means the app dropped the
    background input. Fleet fails the action; retry with `--foreground` (it takes focus).
    Windows 11 Notepad and Electron apps ignore background input; classic Win32 controls
    (Character Map, most dialogs) accept it.
- **Cua Perception** (cua-driver ≥ 0.29.1 plus the optional `cua-perception` extension):
  - Use it only when `elements` finds nothing: canvases, games, remote desktops,
    custom-drawn UI. Parsing runs on the host's CPU, a few seconds per capture.
  - `fleet cu <host> regions <target> [filter] [--kind text|icon] [--min-confidence F]
    [--max N] [--out f.png] [--json]` lists each region's id, OCR text, bounds and
    center in the capture's pixels. `--out` returns the parsed capture itself. Icons
    carry a detector class (`icon-class-0`), not a name.
  - `fleet cu <host> click|right-click|double-click <target> --region TEXT` (or
    `--region-at X,Y`, plus `--kind`, `--nth`) captures, parses, picks one region and
    clicks its center with that capture's `capture_id`, all in one driver session, then
    verifies by pixels like any click. Exact text beats substring; `--region-at` picks
    the smallest region containing the point. An ambiguous or missing match lists
    candidates and sends nothing. Region ids and OCR text change between parses of the
    same window, so name an icon or a listed region by its `@X,Y` center, never by id.
  - A `capture_id` resolves only inside the `cua-driver mcp --socket` session that
    captured it; a separate CLI call gets `capture_not_found`. A capture-bound click
    consumes the capture, and a refused one (`capture_expired`,
    `capture_frame_mismatch`, …) is never retried as a plain x,y click.
  - Background delivery can still fail with `background_unavailable` (GTK on X11
    drops synthetic pointer events); `--foreground` takes the real pointer.
  - `fleet cu <sel> perception [status|install|remove]`: install resolves the newest
    `cua-perception-v*` release (or `--version`), downloads it on the host (about
    420 MB), checks `SHA256SUMS`, refuses a catalog that is not `publisher-verified`,
    installs or updates, and runs the self-test. The extension bundles OmniParser
    under AGPL-3.0; a `not_installed` reply never justifies installing it without the
    user's go-ahead.
- **Lookup verbs** resolve the pid and window_id for you:
  - `fleet cu <host> apps [name]` prints a `pid  name` table, optionally filtered by name.
  - `fleet cu <host> windows [target]` lists every top-level window, or one process's
    windows with the one Fleet targets marked and any window above it flagged.
  - `fleet cu <host> shot-window <target> [--out f.png] [--grid] [--probe X,Y]` resolves
    the target and window and captures it in one call (and opens the image on a Mac).
- **Verified input.** `click`, `key`, `type` and `act` resolve the target, send an
  explicit `window_id`, and report what the window's pixels did:
  - `fleet cu win-box click firefox 166 447` prints `● changed`, `○ no_change` or `? indeterminate`.
  - A refused or undelivered action prints `✗ refused (<effect>)` and exits 1.
  - `fleet cu win-box key firefox escape` · `fleet cu win-box type firefox "hello"`
  - `fleet cu win-box act firefox <tool> '{…}'` for any other input tool
  - Flags: `--space window|screen`, `--button`, `--count`, `--foreground`,
    `--settle MS`, `--shot [--grid]` to pull the after-image.
  Fleet hashes the target before and after input. A differing pair requires a
  successful settling capture; failure reports `indeterminate`. Driver errors and
  missing requested images return failure. A title match selects that window,
  including dialogs. `act` JSON must omit `pid` and `window_id`; Fleet supplies
  them and validates `x,y`.
- **Raw passthrough traps.** The verbs above handle each of these; raw calls do not:
  1. **Omitting `window_id` does not mean "the main window".** cua-driver targets the
     process's frontmost window instead, which is the modal dialog whenever one is open.
     Window-local coordinates then anchor to the dialog's frame, and the click lands
     somewhere unrelated, often in another application. With no `pid` either, `x,y` are
     desktop coordinates. Always send both.
  2. **`shot-window` alone can hide a blocker.** A window with a modal over it captures
     normally, and `windows <target>` reporting one window does not prove nothing else is
     up. Fleet composites owned popups onto the capture and prints `BLOCKED? …` naming
     them. For what it cannot see, such as another app's overlay or a system dialog,
     verify with a full `fleet shot <host>`.
  3. **`effect: "unverifiable"` is not a result.** cua-driver returns it for successful
     input, for input that does nothing, and for hotkeys. Infer nothing from it; read
     Fleet's `changed` or `no_change` verdict instead.
  4. **On Windows, `window_id` is a real HWND you cannot use over ssh.** Window handles
     are per-session, and the ssh shell runs in session 0 while the desktop is session 1,
     so `IsWindow()` from `fleet exec` returns false on a valid handle. Drive
     the window through cua-driver, or run user32 calls inside the interactive session.
  5. **A GUI app launched over ssh runs in session 0, with no window.** cua-driver never
     sees it. Relaunch it in the interactive session; on Windows, run
     `schtasks /create /sc once /ru <user> /it /rl LIMITED …` and then `schtasks /run`.
     Keep `/rl LIMITED`. Without it the app runs elevated, some apps open a modal that
     blocks all input, and anything it launches inherits admin rights.
- **Coordinates hold only until the next capture of the same pid.** cua-driver stores
  its downscale ratio per pid, not per window, and rescales every incoming `x,y` by
  whatever the last capture set. Read coordinates off the most recent capture of the
  window you are clicking. The verbs capture immediately before acting; a hand-rolled
  sequence of raw `cu` calls does not.
- **Empty accessibility trees.** `get_window_state` on a WPF/canvas/custom-drawn window
  returns `degraded: true` and `element_count: 0`, and still ships its whole envelope,
  which can be megabytes. Fleet collapses that to the diagnostic plus "use pixels"; `--full`
  restores the raw body. `element_index` cannot resolve at all on such a window, so the
  tool's own "prefer element_index" advice does not apply:
  `fleet cu <host> describe click --brief --for <target>` probes the real window and says
  which addressing mode actually works.
- **cua-driver 0.28:** `get_window_state` accepts `include_screenshot:false` for a
  tree-only read, `query` for a host-side projection, `include_accessibility_tree:false`
  for screenshot-only previews, and `max_dimension` for thumbnails. `capture_mode` is
  deprecated and ignored. `verify_state`, `invoke_menu`, `set_window_frame`, and `zoom`
  are new since 0.24.
- **Latency.** On Windows, a `cua-driver` CLI call whose output PowerShell captures or
  redirects costs ~600 ms more than one printing straight to ssh. Fleet leaves plain calls
  uncaptured and runs captures, actions, and batches through one
  `cua-driver mcp --socket \\.\pipe\cua-driver` session per script: it starts in ~180 ms,
  and each call inside it costs milliseconds. Images return base64-encoded in the same
  stdout, so a capture costs one round trip. Measured on a Windows host: a verified click
  went from ~4.6 s to ~2.9 s, and `shot-window` on a window with owned popups from ~10 s
  to ~3.8 s.
- **Driver traps for raw calls:**
  - `move_cursor` with `scope:"desktop"` moves the user's real mouse pointer. Only
    `scope:"window"` (with `pid` and `window_id`) moves the agent overlay cursor.
  - The agent overlay moves only toward a screen point; accessibility input has none.
    Its default motion makes short glides loop; straight lines need `arc_size:0`,
    `arc_flow:0`, `turn_radius:0`, `spring:1`, `start_handle:0`, `end_handle:0`.
  - `set_window_frame` refuses a maximized window; restore it first.
  - Foreground input lands on whatever window is on top at that point. `bring_to_front`
    the target first; maximizing through accessibility does not raise a window.

### Jev subtasks

```sh
fleet cu mac task TextEdit "Write the note" --verify "The document text is Buy milk" --input text="Buy milk"
fleet cu winbox task "Example App" "Sign in" --verify "The account page is shown" \
  --input user=alice --secret-env password=EXAMPLE_PW --max-actions 10
fleet cu phone task com.example "Search for cats" --verify "Results for cats are listed" --input query=cats
fleet cu winbox task "Example App" --file subtask.json --json
```

`task` hands a bounded subtask to TypeSafe's Jev, a port of arc-cua's action
layer. Each step reads the window's controls, asks Jev for one operation among the
controls the window exposes now, sends it through the verified input above, and
reads the window again. Jev never writes text: it picks an `--input` key and Fleet
enters that literal value. A field that no input fits ends as `NEEDS_INPUT` and
names the field. `--secret-env KEY=ENVVAR` supplies a value that Jev sees only as a
placeholder. Controls labelled like delete, send, purchase or close are refused
unless `--allow` names the category. `SUBTASK_COMPLETE` needs every `--verify`
criterion judged satisfied. `BLOCKED` means three actions changed nothing.
`NEEDS_AGENT` hands back with a reason. Inspect the window before more input after
any other status. `--dry-run` decides the first action and stops. `--file` takes
arc-cua's JSON fields: `goal`, `verification`, `inputs`, `secret_inputs`,
`constraints`, `allowed_risks`, `shortcuts` and `max_actions`. Each step costs one
paid Jev request.

### Android phones

A host with an `"android"` block is a phone reached over SSH into Termux. Termux's own
adb client drives the phone's adbd on `127.0.0.1:5555`. The verbs differ from the
desktop ones; `fleet help cu` lists them.

- **Read the screen without an image.** `fleet cu <phone> elements [filter] [--role R]`
  lists each element's role, label (text, content-desc, an empty field's hint, or a
  tappable row's children), id, actions, state, and center in device pixels (~1 s).
  Take `shot` only when the tree is empty or layout matters; it reports its scale.
- **Act by label.** `tap|long-press|type|scroll <phone> <TARGET> --label TEXT`, where
  TARGET is the package that must hold focus or `any`. Input is refused before delivery
  when another package has focus, the screen is off, or the phone is locked. Never try
  to unlock it: ask the user.
- **Several steps in one call.** `fleet cu <phone> flow '[{"action":"open","what":"PKG"},{"action":"wait","label":"X"},{"action":"tap","label":"X"},{"action":"expect","label":"Header","text":"X"},{"action":"type","label":"field","text":"hi"}]' --target PKG`
  runs steps in order (open, wait, expect, tap, long_press, type, scroll, key, sleep), each
  reading the screen at its turn, and stops at the first failure. `expect` fails unless the
  label (and its optional text) is on screen, so put it before any input that must not land
  in the wrong place. The default target `any` skips the package check: pass `--target`.
  The final screen prints; `--read FILTER` narrows it and `--no-read` skips it. `--read`
  on `open`, `tap`, `type`, `key` and `scroll` prints the screen after that one action.
- **Single inputs list what changed.** When the frame moved, `tap`, `type`, `key`,
  `scroll` and `long-press` read the screen in the same round trip and print the elements
  that appeared since the last read (`changes: N new, M gone, T on screen`), so a separate
  `elements` call is rarely needed; the new tree also becomes the cache the next label
  action resolves against. A frame that has not moved after the settle pause is checked
  four more times (0.1 s apart) before the input counts as `no_change`. `--read FILTER`
  prints the filtered screen instead and `--no-read` skips both.
- **Read the effect line.** `changed` / `no_change` / `indeterminate` come from frame
  hashes on the phone. Animated screens and blinking cursors give `indeterminate`;
  confirm with `wait --focus PKG` or `wait --label TEXT`.
- **Several inputs:** `batch <TARGET> '[{"action":"tap","label":"Search"},{"action":"sleep","ms":800},{"action":"type","text":"wifi"}]'`
  runs in one round trip and stops at the first failure. Labels resolve against the
  screen before the batch starts; split the batch where a new page opens.
- **Two fingers:** `swipe2 <TARGET> X1 Y1 X2 Y2 DX DY [--duration MS]` lands both
  fingers together and moves each by DX,DY (default 200 ms). `zoom <TARGET> in|out
  [X Y | --label T] [--scale F]` spreads (in) or pinches (out) two fingers on a
  diagonal; with no point it guesses the target view and the spread from the tree and
  says what it picked. `gesture <TARGET> X1,Y1,X2,Y2 …` sends 1-5 fingers, one straight
  stroke each. Batch takes `swipe2` and `gesture` steps.
- **Watch, record, notifications:** `watch [--view-only]` opens a live scrcpy window
  here (needs scrcpy 5.0+ on this machine); `record start [--out F.mp4]` and `record stop` write an MP4 here;
  `notifications [pkg]` lists the shade (private: read it only when asked).
- **SSH to Termux down?** `revive` opens Termux through this machine's adb so its shell
  setup starts sshd; `--restart` force-stops Termux first.
- **Other verbs:** `open PACKAGE|URL [--in PACKAGE]`, `apps [filter]`,
  `key TARGET back|home|enter|…`, `swipe`, `state`, `doctor`. `type` sends printable
  ASCII only.
- **Run `release` when done.** The UI helper holds an accessibility connection until
  it idles out after 2 minutes; some apps react to one.
- **After a reboot** every call says adbd is not listening. Ask the user to turn on
  Wireless debugging (it needs Wi-Fi), then run `fleet cu <phone> bootstrap`.
- **Slow links:** over a relayed mobile connection prefer `elements` and
  `shot --width 400`; a full screenshot can take 15 to 25 s.
- **It is a person's phone.** Check `state` first. Send messages, post, pay, or change
  settings only when asked, and verify each step by label: confirm the chat header
  before typing, the field's read-back and the Send button before sending, and the new
  message row afterwards.

### Complete raw computer-use command catalog

Every tool below uses `fleet cu <host> <tool> '<JSON>'`. Fleet also accepts the
explicit `fleet cu <host> call <tool> '<JSON>'` form to bypass named convenience
verbs. Read `fleet cu <host> describe <tool>` for the installed argument schema;
platforms differ, and the driver returns an error for unavailable operations.
`fleet cu <host> tools` is the live inventory. This catalog was checked on
2026-09-12 against the Windows 0.24.0 registry (57 tools) and the published
[macOS](https://cua.ai/docs/reference/cua-driver/mcp-tools),
[Linux](https://cua.ai/docs/reference/cua-driver/mcp-tools-linux), and
[Windows](https://cua.ai/docs/reference/cua-driver/mcp-tools-windows) registries
(61 distinct names across platforms). The final two rows are platform-specific.

| Function | Raw commands |
|---|---|
| Desktop and window inspection | `list_apps`, `list_windows`, `get_accessibility_tree`, `get_window_state`, `get_desktop_state`, `get_screen_size`, `get_cursor_position`, `zoom` |
| Pointer, keyboard, and editable values | `click`, `right_click`, `double_click`, `drag`, `scroll`, `press_key`, `hotkey`, `type_text`, `set_value`, `move_cursor` |
| Applications and window management | `launch_app`, `kill_app`, `bring_to_front`, `set_window_frame`, `invoke_menu` |
| Clipboard | `clipboard_read`, `clipboard_write` |
| Browser discovery and navigation | `get_browser_state`, `browser_prepare`, `browser_navigate` |
| Browser input, dialogs, and files | `browser_click`, `browser_type`, `browser_pointer`, `browser_dialog`, `browser_set_input_files`, `browser_download` |
| Browser compatibility | `page` |
| Post-action predicates | `verify_state` |
| Recording and replay | `start_recording`, `stop_recording`, `get_recording_state`, `replay_trajectory`, `install_ffmpeg` |
| Sessions | `start_session`, `get_session`, `list_sessions`, `end_session` |
| Legacy sessions | `escalate_session`, `get_session_state` |
| Agent cursor appearance and motion | `get_agent_cursor_state`, `set_agent_cursor_enabled`, `set_agent_cursor_motion`, `set_agent_cursor_theme` |
| Configuration and diagnostics | `get_config`, `set_config`, `check_permissions`, `health_report`, `check_for_update` |
| Windows diagnostics | `debug_window_info` |
| Linux held-button and multi-pointer gestures | `mouse_button_down`, `mouse_drag`, `mouse_button_up`, `parallel_mouse_drag` |

Raw calls retain the driver's semantics. In window scope, `move_cursor` moves the
agent overlay; it does not establish a general hover guarantee. `set_window_frame`
is the direct geometry command for moving/resizing windows. Linux's held-button
commands expose lower-level drag control; finish a held gesture with
`mouse_button_up`. Use `browser_pointer` for browser hover/scroll/drag.

Accessibility calls require current `element_token` or `element_index` plus
`snapshot_id`, as described by the installed tool. Observe again after a layout
change; do not guess or reuse stale handles. Raw desktop input uses `scope:desktop`
or the driver's explicit desktop `target`; named Fleet inputs keep one window.
Cua does not currently expose Codex Sky's separate `paste`, `select_text`, or
`perform_secondary_action` names. Clipboard writing, `set_value`, menu invocation,
and supported click actions provide related operations with different contracts.

Other raw CLI commands are available through `fleet cu <host> <command> …`:
`--version`, `list-tools`, `describe`, `call`, `status`, `stop`, `serve`, `mcp`,
`mcp-config`, `config`, `recording`, `autostart`, and the installed version's
`permissions`, `telemetry`, `cursor-theme`, `skills`, `channel`, `check-update`,
`update`, `doctor`, `diagnose`, `revoke`, `manifest`, and `dump-docs` commands.
Use the installed command's help for its exact subcommands. `serve` and `mcp`
are long-lived processes; Fleet's ordinary tool calls use an existing daemon.
For Fleet-managed recording, use `record start|stop|status` so output persists
across short-lived CLI invocations. Raw `recording render` converts an existing
trajectory to video. See the [driver CLI reference](https://cua.ai/docs/reference/cua-driver/cli-reference).

### Named controls and batches

```sh
fleet cu win-box right-click "Example App" 120 80
fleet cu win-box double-click "Example App" 120 80
fleet cu win-box drag "Example App" 120 80 400 240 --duration 500
fleet cu win-box scroll "Example App" down 2 --by page
fleet cu win-box hotkey "Example App" ctrl a
fleet cu win-box batch "Example App" --file actions.json --shot --json
```

The drag endpoints and `x,y` are screenshot pixels in the full target window.
`--space screen` converts desktop coordinates. `act` JSON must omit `pid`,
`window_id`, `target`, and `from_zoom`; Fleet sets the target and validates every
coordinate pair. Raw drag/scroll/hotkey/click JSON calls remain passthroughs.
Named inputs support `--json`, `--settle MS`, `--shot`, and `--foreground`.
Use background delivery first; select foreground only when the result calls for it.

An `actions.json` file contains an ordered array:

```json
[
  {"tool":"click","args":{"x":120,"y":80}},
  {"tool":"type_text","args":{"text":"example text"}},
  {"tool":"press_key","args":{"key":"Tab"},"delayMs":100},
  {"tool":"scroll","args":{"direction":"down","amount":2,"by":"page"}}
]
```

The array may also be one quoted argument, or stdin with `batch <target> -`.
Batch tools: `click`, `right_click`, `double_click`, `drag`, `scroll`, `press_key`,
`hotkey`, `type_text`, `set_value`, and `invoke_menu`. Other driver operations use
raw calls. A batch shares one fixed window and one coordinate frame. Target
resolution happens once, followed by one remote execution for the sequence and
its before/after captures. Image transfer adds a copy and cleanup when requested.

All coordinates are checked before any input. A nonzero driver exit, structured
refusal, or delivery-failure escalation stops the batch. Linux and macOS batches
require `python3` on the target to inspect JSON replies; Windows uses PowerShell.
Each step reports `completed`, `failed`, `not_run`, or `unconfirmed` with
its driver output. `completed` confirms the driver's exit, not the application's
effect. The pixel verdict describes the whole batch; it cannot prove every step.
A transport failure never triggers a replay. Inspect the desktop before issuing
more input after `unconfirmed`. Use a new observation before actions that depend
on a newly opened dialog, changed layout, or moved/resized window. Keep such
transitions at the end of a batch, then re-resolve the next target.

Limits: 100 actions, 256 KiB of input JSON, 10 seconds per `delayMs`, and 60 seconds
of total explicit delay. Each step may override `space` with `window` or `screen`.
Only batch completion is observed; do not batch steps that need model decisions
between them. This provides the same act-several-times-then-observe workflow as
Codex's native computer-use API, over Fleet's remote transport.

### Raw examples and operational contracts

- **Raw passthrough:** `fleet cu <host> <cua-driver args…>` for anything else:
  - `fleet cu win-box list-tools` lists every tool with its description for the installed version.
  - `fleet cu win-box get_screen_size` / `list_apps` / `list_windows '{"pid":3848}'`
  - `fleet cu win-box get_window_state '{"pid":3848,"window_id":66756,"include_accessibility_tree":false}' --out win.png`
  - `fleet cu win-box click '{"pid":3848,"window_id":66756,"x":100,"y":200}'`
  - `fleet cu win-box type_text '{"text":"hello"}'` · `press_key` · `scroll` · `move_cursor`
  - `fleet cu win-box hotkey '{"pid":3848,"window_id":66756,"keys":["alt","f4"]}'` (close window)
  - `fleet cu win-box kill_app '{"pid":3848}'` (quit an app entirely)
- **The manual loop the verbs automate:** `list_apps`, then `list_windows {pid}`, then
  `get_window_state {pid,window_id}` (`--out` pulls the window PNG), then `click` or
  `type_text`. Coordinates are window-local screenshot pixels.
- An image comes back only with `--out` or the `shot-window` verb. When a call fails,
  fleet shows cua-driver's own message (such as "Missing window_id"), not an scp error.
- `shot-window` reads the desktop snapshot, captures the selected windows, then
  transfers and cleans up images. Raw `click {JSON}` bypasses Fleet target
  resolution, coordinate checks, and effect verification.
- **`--grid` [--grid-step N]** overlays a labeled pixel-coordinate grid (default 100 px) on
  any capture (`shot`, `cu --out`, `shot-window`). Read x,y off it before a click; cua
  coordinates are window-local pixels. On `shot-window` the image also carries a caption
  strip stating the exact frame (`pid`, `window_id`, origin, and the capture's own size),
  a red banner when something owns a window above the target, minor ticks every 25px for
  small toolbar icons, `x,y` labels at interior crossings, and line/label colours picked
  per segment from the underlying luminance so saturated artwork stays readable.
  It needs python3 and Pillow locally, and is skipped without them.
- **`--probe X,Y`** draws a crosshair where a click at those coordinates would land,
  using the same conversion as the click path, without clicking. **`--space window|screen`**
  says which frame `X,Y` are in. A point outside the target window is refused, not
  delivered to whatever lies beneath it.
- **JSON arguments.** Pass the JSON as one argument; fleet pipes it on stdin, because
  Windows PowerShell 5.1 strips the quotes around JSON field names in native-command
  arguments. `get_window_state` needs `window_id` (from `list_windows`); its image
  is base64 inside the JSON. Fleet's `--out` sets cua-driver's `screenshot_out_file`
  JSON field and pulls the resulting image locally.

## MCP server

fleet is also an MCP server (`src/mcp.ts` over stdio, bin `fleet-mcp`; `src/http.ts` over
HTTP) for MCP clients without a shell. An agent with a shell should use the CLI, which
covers every command. Register with Claude Code only when the agent cannot run commands:

```sh
claude mcp add fleet -- bun run /path/to/fleet/src/mcp.ts
```

Run standalone with `bun run mcp` (honours `FLEET_CONFIG`); smoke-test end-to-end with
`bun run scripts/smoke.ts`. It registers thirteen tools:

| Tool | CLI equivalent |
|---|---|
| `fleet_ls` | `fleet ls` |
| `fleet_status` | `fleet status` |
| `fleet_ps` | `fleet ps` |
| `fleet_disk` | `fleet disk` |
| `fleet_ports` | `fleet ports` |
| `fleet_logs` | `fleet logs` |
| `fleet_jobs` | `fleet jobs` |
| `fleet_job_log` | `fleet jobs log` / `tail` |
| `fleet_read` | `fleet read` (numbered text plus the anchor) |
| `fleet_edit` | `fleet edit --anchor` (mutating) |
| `fleet_write` | `fleet write` (mutating) |
| `fleet_exec` | `fleet exec` (mutating) |
| `fleet_screenshot` | `fleet shot` (mutating; returns the PNG as an image) |

- Every other command is CLI only.
- The CLI rules apply: pass `command` unescaped and write it in the target's shell.
- The read tools carry `readOnlyHint`. The read-only kill switch hides `exec`,
  `screenshot`, `edit` and `write`. Host and group names are written into the tool descriptions.

**Remote endpoint:** fleet can also be deployed as a public HTTP MCP server (Streamable
HTTP at `/mcp`; legacy `/sse` returns 410) for remote clients. It runs on one host as a service
(`src/http.ts`, `buildServer` from `src/server.ts`) behind a reverse proxy / tunnel, and is
**bearer-token gated** (`Authorization: Bearer <FLEET_MCP_TOKEN>`; the token lives only in
the service env). `FLEET_MCP_READONLY=1` is the kill-switch (drops the four mutating tools).
The host it runs on is the SSH origin for the whole fleet. Build/run details are in
`DEPLOY.md`; `fleet restart <host> fleet-mcp` bounces it.

## Proxied hosts (`proxy` / `fleet proxy`)

Some hosts must never see the controller's own IP. Give the host a `proxy` and **every**
transport is routed through it: `exec`, `spawn`/`jobs`, `cp`, `edit`, `restart`, `reboot`,
`deploy`, `tools sync`, the `ls`/`wait` probes, `doctor`, and interactive `fleet ssh`.

```sh
fleet proxy                    # what is configured, and which hosts ride each proxy
fleet proxy check              # is the endpoint alive; does `verify` still see the right exit IP
fleet proxy drop <sel>         # close the ssh control master after changing a route
fleet exec --proxy other <sel> 'echo $SSH_CLIENT'
fleet exec --no-proxy <sel> 'echo $SSH_CLIENT'      # the direct route, for comparison
```

Config lives under a top-level `proxies` map plus `"proxy": "<name>"` on a host (or
`defaultProxy` for a fleet-wide default). Resolution, first match wins: `--proxy` →
`FLEET_NO_PROXY=1` → `FLEET_PROXY` → `hosts.<h>.proxy` → `defaultProxy` → direct.

- **Verify by the source IP the remote sees**, not by "the command worked":
  `fleet exec <host> 'echo $SSH_CLIENT'` must report the proxy's exit IP.
- **After changing a host's proxy, run `fleet proxy drop <host>`.** A live control master
  keeps the old route until `ControlPersist` expires.
- **A dead proxy is not a dead host.** `fleet ls` shows `proxy down` and `fleet doctor`
  says which leg failed.
- **Never put credentials in the command line.** Use `passwordEnv` or `passwordFile`
  (chmod 600).
- **Daytona (`dt:`) hosts are HTTP, not ssh**, so a proxy configured for one is ignored.

## Config and extending

Hosts, logical routes, groups, and recipes live in `fleet.config.json` (override path
with `FLEET_CONFIG`; copy `fleet.config.example.json` to start). A host has `ssh`, `os`,
optional `gpu`, `wsl`, `winShell`, `proxy`, `disable`, `enable`, `settings`, and a
`services` map; each service `type` (`systemd` / `systemd-user` / `winservice` /
`schtask`) decides how restart/logs run. A route has an ordered `prefer` list of same-OS
host entries.

**Feature gates.** `hosts.<h>.disable` refuses whole command families on one host, a
top-level `disable` refuses them everywhere, and `hosts.<h>.enable` re-allows one the top
level refuses. Features: `webcam`, `cu`, `remote` (refused with `cu` unless the host
`enable`s `remote`), `shot` (also the MCP screenshot tool), `ai`
(`cu task` and `elements --task`, which send window content to an AI service; a host
that refuses `shot` refuses `ai` too unless it `enable`s `ai`), `browse`, `exec` (exec,
spawn, watch, ssh, MCP exec, and the Windows session broker), `files` (cp, edit, diff),
`power` (reboot, bios, switch), `kill`, `restart`, `deploy` (deploy, tools sync, skills
sync). A refused command exits 1 before touching any host and names every refusing
host; `--json` gives code `FEATURE_DISABLED`. A route's transports must allow the same
features. This is a policy on fleet's own commands, not a sandbox: disable `exec` and
`files` too when an agent must not reach the host another way through fleet.

**Policy file.** `/etc/fleet/policy.json` (`C:\ProgramData\fleet\policy.json` on
Windows) adds refusals no config edit lifts: `{"disable": [...], "hosts": {"<key>":
{"disable": [...]}}}`, where a host key matches a config host's name, ssh destination
or `hostKeyAlias`. No env var or flag moves it. An invalid policy refuses every gated
feature until root fixes it. `fleet config` says whether the file is root-owned and
protected. A refusal that names the policy file cannot be fixed from the config; ask the user.

**Sync and file safety.** `tools sync` and `skills sync` refuse a tool or set whose
shipped bytes look secret (`.env`, keys, certificates, API tokens), naming file and rule;
`allowFiles` lists checked exceptions. Remote installs use `bun install
--frozen-lockfile` when a lockfile ships, and tools without one show `unlocked`.
`fleet cu <sel> install` runs upstream's installer scripts from a pinned commit after a
sha256 check. Fleet refuses a config that another user could write, and a sudo or proxy
`passwordFile` that anyone but you can read (`chmod 600`); `~/.fleet` and captured images
are private.

**Defaults and per-host settings.** A top-level `defaults` object sets knobs for every
host and `hosts.<h>.settings` overrides them for one host; an environment variable beats
both (env → host settings → defaults → built-in). Knobs: `execTimeoutS`,
`probeTimeoutMs`, `doneGraceMs`, `winSessionIdleS`, `sshMux` (`on|off|config`),
`sshPersist`, `shot.{output,region,format,gridStep}`, `webcam.device`; `defaults` alone
also takes `routeGraceMs` and `parallel.{exec,toolSync,toolStatusHosts}`. `fleet config`
shows the effective values.

**Skill sets.** A `skills` block names sets for `fleet skills sync`: each has `hosts`,
`include` (names or globs), optional `exclude` and `root` (default `~/.agents/skills`).

## When not to use fleet

For one-off work on the local machine, or hosts not in `fleet.config.json`, use plain
`ssh`/shell. `fleet` is for the configured fleet.

## Validation and recovery contracts

- Help is static: `fleet help <command>` works without configuration or network access.
- A misspelled command, host, `@group`, option, recipe, service, machine, proxy or tool name still fails with exit 1, and the message ends with up to three near matches: `unknown command: exce (try: fleet help) — did you mean: exec?`. The `--json` failure envelope stays fixed and carries no suggestions.
- Validate owned flags before dispatch. Value flags accept `--flag=value`; integer timeouts reject fractions. Remote command flags remain payload.
- `fleet edit` uses literal replacement text. Omit `--new` or pass `--new ""` to delete. A present flag without a value is an error. Use `--old=--flag` for option-looking text.
- Screenshot success requires a local PNG/WebP artifact. Failed transfers preserve existing output. Windows capture checks its interactive task's completion and errors.
- Save each job reference. An unconfirmed launch keeps its attempted ID and is never automatically retried. Inspect the spool before another submission.
- Wait deadlines stop observation, not jobs. Resume using the same job reference. CLI waits are unbounded by default; MCP waits require a finite timeout.
- `tools status` compares manifests, not the active launcher or later remote edits. Missing and unreachable targets fail status checks.
- Tool sync fingerprints and archives a copied snapshot with the same portable glob exclusions. Hashing retains one batch of up to 16 files per tool.
- `--no-skill` leaves a skipped paired skill stale. Existing manifests may need one resync after the fingerprint format update.
- Sync and deploy share a lock per installation directory and use unique archives. A timeout or disconnect retains the lock; inspect the operation before removing it or retrying.
- Daytona defaults to five minutes and requires positive explicit timeouts. `--timeout 0` only disables SSH execution deadlines.
- HTTP MCP limits request bodies to 16 MiB. Malformed JSON returns 400; oversized requests return 413.

- Exit records are published atomically. Empty or malformed records do not hide a live runner or allow pruning it. Linux and macOS cancellation tracks surviving descendants through TERM and KILL.
- Set `tools.<name>.compile` to `true` for native Bun executables on Linux/macOS. Sync builds, signs macOS candidates, and requires `--help` to succeed within ten seconds before replacing the launcher. Failed builds preserve the prior executable and manifest; source and skills may already be updated. Windows selections fail before syncing.
- `FLEET_CONFIG` takes precedence and fails if its file is absent. Source checkouts retain the example-config fallback. Missing-config diagnostics omit Bun embedded filesystem paths.
