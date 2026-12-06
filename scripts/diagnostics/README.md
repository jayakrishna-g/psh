# cairnly-doctor

Offline Windows diagnostics for the Cairnly desktop app and its local runtime.

One script, no dependencies, and nothing to download before you run it. Copy
`cairnly-doctor.ps1` to the broken machine and run it:

```powershell
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1
```

It reports what it found, names the probable root causes, and — with `-Fix` —
offers to repair them one at a time. Anything it cannot fix is packaged into a
redacted zip for the support ticket.

`-Fix` also rebuilds the unpacked runtime image when it is damaged. That is the
one repair the app cannot do for itself: it unpacks a private Python into
`<runtime>\versions\<version>\pyapp\<platform>\pyapp` on first start, decides
"installed" from that folder existing, and its warm-up probe is only
`runtime.exe --version`, which imports `cli.py` and never reaches the database
stack. So an unpack interrupted by a forced quit, or one an antivirus removed a
file from, keeps failing on every launch with

```
DLL load failed while importing _sqlite3: The specified module could not be found.
```

while the warm-up passes and the in-app repair merely restarts the daemon onto
the same damaged tree. The doctor imports the modules the daemon actually needs
(`sqlite3`, `greenlet`, `pydantic_core`, then `local_runtime.main`) with the
image's own interpreter, and on failure runs the launcher's own
`self restore`.

That command is PyApp's "remove the installation and install it again", not a
selective re-extract, and it touches more than the image folder:

- it deletes `<runtime>\versions\<version>\pyapp\<platform>\pyapp` outright
  (`self_cmd/restore.rs` calls `remove.rs`, which is `remove_dir_all`);
- it writes the distribution out of the image embedded in `runtime.exe` into
  PyApp's per-user cache, `%LOCALAPPDATA%\pyapp\cache\distributions\<distribution id>`;
- then it unpacks that cache back into the folder it just deleted.

Nothing is downloaded — the distribution is the one embedded in the launcher
already on disk — and `cairnly.db`, chats and workspaces are never opened or
written: the data directory is a sibling of `runtime`, so a rebuild of the
image does not reach it. If the first restore fails, the doctor removes that
one cached distribution (`self cache dist --remove`, which deletes the single
file named by the launcher's own distribution id) and retries once, in case
the cache copy is what was damaged.

Because the repair replaces an interpreter that the running app has mapped,
`-Fix` stops the app and every runtime of that variant first; it does not
silently rebuild underneath a live process.

## In the installed app

The Windows installer already lays all of this down, so there is nothing to copy:
it lives in `<install dir>\diagnostics`, beside the app executable.

| Double-click this | What it runs | What it does |
| --- | --- | --- |
| `cairnly_doctor_diagnose.cmd` | `cairnly-doctor.ps1 -CollectLogs` | Reports what is wrong. Changes nothing |
| `cairnly_doctor_fix.cmd` | `cairnly-doctor.ps1 -Fix -CollectLogs` | The same report, then offers each repair and waits for a yes |
| `cairnly_doctor_restart.cmd` | `cairnly-fix.ps1` | Restarts Cairnly until its runtime and the app both reach the network |

Double-clicking one opens its own console window and leaves it open when the run
finishes, so the whole run can be watched rather than summarised. Each entry
passes the variant this install was built for, so a prod install never reaches
into a beta one.

The restart and fix entries launch Cairnly from inside that console, and Electron on
Windows attaches to the console it was started from by default. Left alone, Cairnly
would therefore join the diagnostics console's process group: closing the window
would kill Cairnly with it (its child processes exit with `0xC000013A`,
`STATUS_CONTROL_C_EXIT`), and the launcher's own "press any key" could not
dismiss a window a still-running attached Cairnly was holding open. Every launch in
`cairnly-doctor.ps1` and `cairnly-fix.ps1` therefore sets `ELECTRON_NO_ATTACH_CONSOLE=1`
first, which is Electron's documented Windows opt-out, so the relaunched app is
independent of this window. Verified 2026-09-21: with the opt-out the app has no
console and survives the window closing; without it, it was attached and died
with the window.

The same three entries are in the app's **Help → Diagnostics** menu, on every
platform. Windows gets the batch files above; macOS and Linux get shell scripts,
described in the next section.

Every run writes its own session folder, `%TEMP%\cairnly-doctor-<date>-<time>\`. What
lands in it depends on which entry ran:

| | `session.log` | `report.txt` | `logs\` | `system\` | `<folder>.zip` |
| --- | --- | --- | --- | --- | --- |
| `cairnly_doctor_diagnose.cmd` | yes | yes | yes | yes | yes |
| `cairnly_doctor_fix.cmd` | yes | yes | yes | yes | yes |
| `cairnly_doctor_restart.cmd` | yes | no | no | no | no |

`session.log` is the whole console session, transcribed as it happens, so it
exists whatever the entry did.

The two diagnostic entries also run `cairnly-doctor.ps1 -CollectLogs -OutputDirectory
<session folder>`, which is what writes `report.txt`, `logs\` (the runtime,
desktop and lock files) and `system\` (ipconfig, routes, sockets, firewall,
Defender, processes). They always pass `-CollectLogs`, so the report and the
bundle are produced on every run, not only when something failed. The bundle
`<session folder>.zip` is the redacted support artifact, and it sits **beside**
the folder rather than inside it. It carries the report, `logs\` and `system\`
and leaves `session.log` out: the launcher is still writing that file while the
bundle is made, so reading it back would fail the whole archive.

`cairnly_doctor_restart.cmd` runs `cairnly-fix.ps1`, which is a restart loop and not a
diagnostic: it writes nothing itself, so that session folder holds `session.log`
and nothing else. No report, no bundle. When a restart needs a report to go with
it, run `cairnly_doctor_diagnose.cmd` as well.

Add `-Json` to a manual run when something will parse `report.json`; the three
entries above do not, because a person reads the result.

That folder is what to attach to a support ticket when the transcript matters:
the bundle holds the redacted report, `logs\` and `system\`, and not
`session.log`, which is the raw console session. Session folders, and the bundles
beside them, are removed once they are seven days old.

None of the three asks for administrator rights, and that is deliberate: the
restart entry must not be elevated, and the repair entry prints which of its
fixes were skipped for lack of elevation.

## On macOS and Linux

The same three scenarios ship as shell scripts inside the app's resources, and the
Help menu starts them in a terminal: on macOS through `open -a Terminal` on the
`.command` file beside each script, on Linux through whichever of
`x-terminal-emulator`, `gnome-terminal`, `konsole`, `xfce4-terminal` or `xterm` is
installed. Nothing is restarted in-process, so the checks still run when the app
itself is the thing that is broken.

```bash
# macOS
bash /Applications/Cairnly.app/Contents/Resources/diagnostics/cairnly_doctor_diagnose.sh
# Linux, from the AppImage or the deb
bash "$(dirname "$(readlink -f "$(command -v cairnly)" 2>/dev/null || echo .)")/resources/diagnostics/cairnly_doctor_diagnose.sh"
```

| Entry | What it runs | Exit codes |
| --- | --- | --- |
| `cairnly_doctor_diagnose.sh` | `cairnly-doctor.sh --collect-logs` | 0 clean, 1 failures found |
| `cairnly_doctor_fix.sh` | `cairnly-doctor.sh --fix --collect-logs` | 0 clean, 1 failures found |
| `cairnly_doctor_restart.sh` | `cairnly-fix.sh` | 0 verified, 1 gave up, 2 ran as root |
| `cairnly_doctor_stop.sh` | `cairnly-fix.sh --stop-only` | 0 stopped, 1 something refused the stop |

The stop entry is a folder convenience only, on every platform: it stops this
variant's app and runtime processes and exits without relaunching. It is
deliberately not in the Help menu - a user who wants Cairnly gone can quit it from
its own window; the entry exists for a clean baseline before a diagnosis, or a
manual upgrade. Windows has the same entry as `cairnly_doctor_stop.cmd`.

The variant comes from `variant.env`, which the packaging step writes for the
variant being built - the POSIX twin of `variant.cmd`, and there for the same
reason: `cairnly-fix.sh` defaults `--variant` to beta, so a prod package that passed
nothing would restart CairnlyBeta. `CAIRNLY_DOCTOR_VARIANT` overrides it, and a copy with
neither - one sent by hand, which has no `variant.env` at all - assumes prod and
says so as it starts, on screen and into the transcript. The restart entry asks for
a confirmation before acting on that assumption and refuses when there is no terminal
to ask on, so a hand-sent folder is usable without ever silently restarting the wrong
installation.

Everything else matches the Windows contract: the session folder is
`${TMPDIR:-/tmp}/cairnly-doctor-<date>-<time>/`, `session.log` is the whole console
session, diagnose and fix add `report.txt` (`--json` adds `report.json`), `logs/`
and `system/`, the redacted bundle is the folder's **sibling** `<folder>.tar.gz`
and carries that same set without `session.log`, restart leaves the transcript
alone in its folder, and the seven-day sweep removes both the folders and the
bundles beside them.

The desktop app starts a new `main.log` on every launch, and each runtime a new
`runtime.log`, `server.log` and `access.log` on every start, so the desktop-log
checks read only the launch that is running. Earlier ones are kept as
`<name>.<YYYY-MM-DD_HH-MM-SS>.log`, and `logs/` carries the previous launch's
`main` and each runtime's previous `runtime` log as well, since a crash before a
restart is recorded there.

Needs bash 3.2 (the macOS default), `curl`, `lsof`, `ping`, `tar`, `ps`, `df`,
`sed`, `awk`, `stat`, and `perl` for redaction - all of which a stock macOS and
Ubuntu install already has. No jq, no python3, no `timeout` command.

### What the POSIX doctor does not do

About two thirds of the Windows script covers Windows-only mechanisms. Those are
absent here rather than approximated, because a plausible-looking substitute would
mislead:

| Windows check | What happens instead |
| --- | --- |
| Windows Filtering Platform drops, and the product that owns the filter | Nothing reads the verdict; a refused process shows up in the egress contrast, which is the check that inferred it on Windows too |
| Defender, Attack Surface Reduction, Controlled Folder Access | No POSIX counterpart |
| Reserved port ranges via `netsh`, `portproxy`, `winhttp` | Linux reports `net.ipv4.ip_local_reserved_ports` and the ephemeral range, macOS the `portrange` sysctls, and a range narrowed to under ten thousand ports is called out |
| Restart Manager, for who holds a database file | `lsof` answers the same question |
| PE import tables and the VC++ redistributable | Windows binaries only |
| The Windows event log | No single equivalent; the report and the runtime logs carry the same evidence |
| A second copy of the daemon's *own* interpreter as an egress control | The runtime is a packaged binary, so a freshly started process is the control instead, which is a weaker signal and is reported as such |

## Just get Cairnly working again

When the app is broken right now and you want it back rather than explained:

```powershell
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -Variant beta -RestartUntilHealthy
```

It stops every Cairnly process and every runtime daemon, relaunches the app, waits
for both the runtime **and the app** to say whether they can reach the network,
and repeats if either cannot. It prints `HEALTHY` and exits `0` only when that
is verified — never because a launch command returned. It skips the diagnosis
entirely.

**Run it without administrator rights.** Elevation makes this worse, in two
ways that between them account for a long run of failures on 2026-09-09:

- `Start-Process` from an elevated shell gives Cairnly an administrator token it
  has no use for, and on affected machines the packet filter refuses the
  elevated process **every** time, where unelevated launches mostly succeed.
- Windows hides an elevated process's image path and command line from an
  ordinary one, and refuses to terminate it. Every lookup here used to match on
  `ExecutablePath`, so once Cairnly was elevated an unelevated run could not see it,
  could not stop it, and relaunched into the same poisoned daemon while
  reporting that it had restarted cleanly.

The script now matches Cairnly's processes on image name and on the pid each
runtime lock records — both readable whatever the integrity level — reports an
elevated Cairnly as a failure in its own right, and when it is itself elevated
hands the relaunch to Explorer so the new Cairnly runs as you.

If Cairnly is already running elevated, quit it from its own window or tray and run
this unelevated; or run this once from the elevated prompt that started it, so
it can stop those processes and then de-elevate the relaunch.

This is a retry, not a repair: each launch is judged independently by a packet
filter (see the egress bullet below), so a run can legitimately fail. Give it
more goes when it does:

```powershell
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -Variant beta -RestartUntilHealthy -RestartRetries 4 -RestartBackoffSeconds 60
```

Note `-RestartRetries` counts *additional* attempts, so `4` means five launches.
If all of them lose, stop restarting and run the full diagnosis — the fix is a
rule in the product that owns the filter, not another launch.

## The same loop, on its own: `cairnly-fix.ps1`

`-RestartUntilHealthy` is the diagnosis-free restart loop. The same loop also
ships as its own script, `cairnly-fix.ps1`, for machines where copying one small
file matters more than having the diagnosis on hand:

```powershell
powershell -ExecutionPolicy Bypass -File .\cairnly-fix.ps1
```

It stops every Cairnly process and every runtime daemon, launches the app again,
and then waits for two independent answers before believing anything: the new
daemon's `/health` says it reached the gateway, and the app's own log for this
launch does not report a refusal. Only when both agree does it print `Cairnly is
working.` and exit `0`. If either answer is missing or bad it launches again,
up to `-Attempts` times.

| Flag | Effect |
| --- | --- |
| `-Variant prod\|beta\|nightly\|dev` | Which install. Default `beta` |
| `-Attempts <n>` | How many launches to try before giving up. Default 5 |
| `-WaitSeconds <n>` | How long to wait after each launch for the verdict. Default 50 |

Exit codes: `0` a launch was verified, `1` none was (or the executable could not
be found), `2` this shell is elevated — it stops everything, then refuses to
relaunch rather than hand Cairnly an administrator token. That last one is the short
version of the only rule for this script: **do not run it elevated.**

Like `-RestartUntilHealthy`, this is a retry of a race, not a repair. When every
attempt loses, run `cairnly-doctor.ps1` for the full diagnosis.

## Running it

### 1. Get the script onto the machine

`cairnly-doctor.ps1` is a single file with no companions, so any transport works —
a USB stick, a chat attachment, a network share, or straight from a checkout:

```powershell
copy \\share\tools\cairnly-doctor.ps1 $env:USERPROFILE\Desktop\
```

From a clone of this repository, the files are at
`scripts\diagnostics\` — `cairnly-doctor.ps1`, and the standalone
restart loop `cairnly-fix.ps1`.

### 2. Unblock it

A file that arrived from the network or a browser carries the Mark of the Web,
and PowerShell refuses to run it with a security warning. This is the single
most common reason the script appears not to work:

```powershell
Unblock-File -Path .\cairnly-doctor.ps1
```

### 3. Run it

Open **Windows PowerShell** in the folder holding the script:

```powershell
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1
```

`-ExecutionPolicy Bypass` applies to that one invocation only; it does not
change the machine's policy. Start **without** administrator rights — everything
diagnostic works unelevated, and the report says which fixes would need
elevation.

The run takes about a minute, most of it waiting for network measurements.

### 4. Read the result

Findings are printed as they are discovered:

```text
  [+] ok        the check passed
  [i] info      context worth knowing, not a problem
  [!] warning   works today, likely to bite
  [X] failure   this is broken
```

The **Root causes** section near the end is the part to read first: it collects
only the findings that explain something, ranks failures above warnings, and
gives each a cause and a remedy. The **Summary** line and the exit code
(`0` clean, `1` something failed) close the run.

### 5. Fix, or collect

To attempt repairs, re-run with `-Fix`. Each one describes itself and waits for
a `y`:

```powershell
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -Fix
```

Several fixes change machine-wide settings and are skipped unless the shell is
elevated. To include those, start PowerShell with **Run as administrator** and
run the same command.

After applying fixes, restart Cairnly and run the script once more — a clean second
run is the proof, not the fix that reported success.

The app restart verifies itself: it waits for the relaunched app to bring up a
daemon and asks that daemon whether it can reach the network, so the mitigation
is reported as `applied` only when the egress actually came back. If it did
not, the fix says so and retries (`-RestartRetries`, default 1 further attempt,
`-RestartBackoffSeconds` apart).

Before each retry it starts a fresh process from the Cairnly install and has it
dial the service hosts. If that brand-new process is refused too, the retries
stop and the report says to take an elevated WFP dump instead — three lost
sessions is a high price for the same answer. See the egress bullet under
**What it usually turns out to be**.

If problems remain, the script writes a zip and prints its path. Attach that zip
to the support ticket:

```text
Unresolved problems remain. Upload C:\Users\<you>\AppData\Local\Temp\cairnly-doctor-20260901-142530.zip
```

### Common invocations

```powershell
# Everything, no changes made
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1

# Diagnose and repair, approving each fix by hand (elevated for the rest)
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -Fix

# Machine with no connectivity at all: skip the network measurements
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -SkipNetwork

# Just build a support bundle, even though nothing failed
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -CollectLogs -Json

# One install only, faster ping sampling, bundle somewhere findable
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -Variant beta -PingCount 4 -OutputDirectory C:\temp\cairnly-report

# Unattended repair on a machine you already trust the diagnosis for
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -Fix -Yes

# Egress that refuses to come back: try the restart three times, waiting
# 90s after each for the new daemon to prove itself
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -Fix -Yes -RestartRetries 2 -RestartWaitSeconds 90

# Prove the script itself is sound, touching nothing
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -SelfTest
```

### If the script itself will not run

| Symptom | Cause and fix |
| --- | --- |
| It runs, reports the same problems, and changes nothing despite `--fix` | `--fix` is not PowerShell. A GNU-style double dash binds nothing **and raises no error**, so the run is a read-only pass. Use `-Fix` (single dash). The script warns when it sees one |
| "is not digitally signed" / a security warning | Mark of the Web. Run `Unblock-File -Path .\cairnly-doctor.ps1` |
| "running scripts is disabled on this system" | The `-ExecutionPolicy Bypass` argument was omitted |
| "The term ... is not recognized" | Started from `cmd.exe`. Run `powershell` first, or use the full `powershell -File` form above |
| No output, returns instantly | Wrong path. `cd` to the folder holding the script, or pass its full path |
| Prompts scroll past without waiting | Input is piped or there is no console. Every fix declines safely; use `-Yes` to approve in advance |

`Get-Help .\cairnly-doctor.ps1 -Full` prints the same options from the script's own
help.

## Why offline matters

The machines where Cairnly fails are usually the machines that cannot reach
anything: no VPN, a proxy that blocks the package index, or an endpoint agent
that quarantines new binaries. A diagnostic tool that needs to download
Sysinternals first is useless exactly when it is needed.

So everything here uses what Windows already ships — `netsh`, the Restart
Manager API, `Get-NetTCPConnection`, Defender's own PowerShell module, the event
log. Sysinternals `handle.exe` is used **if it already exists** on the machine,
and never fetched.

The one exception to "nothing is downloaded" is the fix that installs the VC++
redistributable through `winget`, and that only runs when you approve it.

## What it checks

| # | Area | What it actually does |
| --- | --- | --- |
| 1 | Environment | Which variants are installed, where their data lives, free space, `CAIRNLY_*` and proxy overrides, long-path support, which Cairnly processes are running and whether any daemon has been orphaned |
| 2 | Ping and latency | ICMP min/avg/max, jitter and loss to every service Cairnly needs, plus TCP handshake time to 443 (which is what actually matters when ICMP is blocked), DNS resolution, proxy configuration and TLS interception |
| 3 | Ports | Every port Cairnly uses — read from the runtime lock files, not guessed — and every Windows mechanism that can block one: reserved port ranges, the ephemeral range, firewall rules, `portproxy` entries, and squatting processes. Then it asks the runtime's own `/health` and `/ready` endpoints |
| 4 | Access denied | Probes each database file, sidecar and lock for delete/replace access exactly the way the runtime does before a rebuild, and when that fails names the holding process through the Restart Manager. Also ACLs, Controlled Folder Access, Defender exclusions, ASR rules, quarantine events and cloud-sync reparse points |
| 5 | Binary dependencies | Parses the PE import table of the runtime's `_greenlet.pyd` and walks the loader's DLL search order for `vcruntime140.dll` / `vcruntime140_1.dll`. A missing VC++ runtime leaves the daemon alive but kills the first database migration with "DLL load failed while importing _greenlet" — the classic first-install failure on a clean Windows machine |
| 6 | Runtime egress contrast | Compares what the running daemon can reach with what this script reached seconds earlier over the same link. A daemon that fails every probe while the script succeeds is not a network problem — it is that one process. When that happens it also starts the daemon's **own** `python.exe` fresh and has it dial the same hosts, which removes the binary as a variable and says whether a restart can help at all |
| 7 | Inherited environment | The proxy, `CAIRNLY_*`, `NODE_*`, `ELECTRON_*` and CA-bundle variables this script was handed — and therefore the ones the app inherits from whatever starts it. Invisible in the registry, in WinHTTP settings and in every Windows UI, and a proxy without a loopback bypass here breaks the runtime while a raw TCP test looks perfect |
| 8 | Who refused the connection | Reads the Windows Filtering Platform's own drop log and names the filter that refused the app, with the provider that installed it. This is the only check that reads the verdict rather than inferring it. Needs elevation, or a dump passed with `-WfpDump` |
| 9 | Desktop network errors | Reads the Chromium error codes the desktop app logged during its **current** launch. `ERR_NETWORK_ACCESS_DENIED` is the one that matters: an access denial on the socket, not a dead route, which the runtime's own probes can only report as `connection_failed` |
| 10 | Root causes | Correlates the findings into a ranked list, failures first, each with a cause and a remedy |

### The Windows-specific traps it knows about

- **Reserved port ranges.** Hyper-V, WSL2 and Docker reserve blocks of the
  ephemeral range through `winnat`. Binding inside a reserved block fails with
  **WinError 5** even though nothing is listening. This is the most common
  Windows-only reason the runtime will not start, and it is invisible to
  `netstat`.
- **A missing VC++ runtime that only bites on first install.** The runtime's
  greenlet extension is compiled C++ and links against `vcruntime140_1.dll`,
  which CPython itself does not need and Windows does not ship. The daemon
  starts, `/health` is green — and the very first database migration dies with
  `DLL load failed while importing _greenlet`, shown to the user as
  "Runtime cannot start". The check reads the pyd's real import table and
  resolves each dependency through the same search order the loader uses, so
  it names exactly the DLL the loader would miss.
- **File locks without a holder.** Antivirus real-time scanning and cloud-sync
  agents open Cairnly's SQLite files without `FILE_SHARE_DELETE`. Migration then
  fails with a sharing violation. The delete-share probe reproduces the exact
  failure without touching the database.
- **Loopback through the proxy.** With `HTTPS_PROXY` set and no `NO_PROXY`,
  clients send their local-runtime requests to the corporate proxy. The runtime
  is healthy; the desktop reports it as unreachable.
- **TLS interception.** Python and Node do not read the Windows certificate
  store, so an inspection proxy breaks Cairnly while browsers keep working.
- **Controlled Folder Access.** Ransomware protection reports a blocked write to
  the application as plain access denied.
- **Egress that dies for one process only.** After a VPN transition the runtime
  daemon can lose outbound networking while every freshly started process on the
  machine reaches the same hosts in the same second. The daemon inherits the
  fault from the desktop app that started it, so restarting the daemon does not
  clear it — only a full restart of the app does. Observed on CorpLink
  full-tunnel machines on 2026-09-07 and 2026-09-08; the underlying mechanism is
  still unidentified, which is why the check reports the contrast rather than
  claiming a cause.

  A full app restart is **necessary but not always sufficient**. Measurements
  from 2026-09-09 pin down why:

  - The daemon's probes failed in **2–7 ms**. A connect that crosses a VPN
    cannot fail that fast, so it never left the machine — it was refused
    locally. Electron says the same thing in the desktop log:
    `net::ERR_NETWORK_ACCESS_DENIED`, an access denial rather than a dead route.
  - The daemon's **own `python.exe`, started by hand one second later,
    connected in 220 ms**. Same image, same directory, same signature. So the
    denial is not attached to the binary — it is attached to the process, and
    it is applied when the process is created and never revisited.
  - `ERR_NETWORK_ACCESS_DENIED` is Chromium's name for **WSAEACCES (10013)**,
    "an attempt was made to access a socket in a way forbidden by its access
    permissions". That is a packet filter refusing the process. It is not a
    diagnosis of *which* filter.
  - Launches that day: ✗ 12:04, ✗ 12:11, ✗ 12:15, ✓ 12:22, ✓ 12:46, ✗ 12:55,
    ✗ 12:57, ✗ 12:59, ✓ 13:04, ✗ 13:42, ✓ 13:48, ✗ 13:56, ✓ 13:58. Some
    launches come up working and some do not, minutes apart.

  Four explanations were tested against that data and **all four failed**:

  | Theory | Killed by |
  | --- | --- |
  | A time window in which everything is denied | Successes and failures interleave minutes apart |
  | The launching process tree poisons the app | A launch handed to Explorer was denied like the rest |
  | An inherited proxy or `CAIRNLY_*` variable | No PowerShell profile, no Windows Terminal env block, nothing in `HKCU`/`HKLM` |
  | Broken IPv6 over the tunnel | The service hosts publish no AAAA records |

  What survives: a local filter applies a verdict **per process, at creation**,
  and keeps it for that process's life. `ekrnEpfw` — ESET's firewall helper —
  is the only third-party filter on the affected machine and is the leading
  suspect, but its own log recorded nothing, and naming the filter needs an
  elevated dump the script cannot take:

  ```powershell
  netsh wfp show netevents file=%TEMP%\wfp.xml   # elevated
  ```

  Run on the affected machine at 14:04, that dump settled it. **Filter 190831,
  at layer 48 (`ALE_AUTH_CONNECT_V4`), had dropped 142 outbound connections** —
  126 from the runtime's `python.exe`, 16 from `cairnlybeta.exe`, and one from an
  unrelated `zoom.exe`. Nothing else in the log touched Cairnly. That is the
  WSAEACCES the app reports, measured at its source.

  The timeline in that dump also shows what the filter is keyed on, and it is
  not the executable. Every one of the 142 drops falls between 13:57:44 and
  13:58:15 — one process instance, 31 seconds. That instance was killed at
  13:58:17; the replacement took **zero** drops through the remaining six
  minutes of the recording, while holding established sessions from the *same*
  source address to the *same* destination and port, running the *same* image
  on disk. The verdict is made per process instance, at creation, and kept for
  that process's life. Something races there, and a launch either wins it or
  does not — which is why restarting works about half the time and why no
  property of the launch (which shell, Explorer versus a script, elevated or
  not) predicted the outcome.

  A filters dump named the owner:

  ```powershell
  netsh wfp show filters file=%TEMP%\wfpfilters.xml   # elevated
  ```

  **ESET Security**, provider `{078d858c-80f9-4d81-9cdd-69f6ef58fbca}`. Filter
  190831 is not enumerated by `netsh` — the odd half of each pair never is —
  but its neighbours 190832/190834/190836/190838 are all ESET on the same
  sublayer, 190832 sitting at exactly `FWPM_LAYER_ALE_AUTH_CONNECT_V4`, and no
  other provider holds an id anywhere in that range.

  Those filters are `FWP_ACTION_CALLOUT_TERMINATING` with **zero conditions**:
  ESET is not matching a static rule, its driver is called for every connection
  and decides there. That is the race, and it is why no property of the launch
  predicts the outcome.

  **The durable fix is an allow rule in ESET for both `CairnlyBeta.exe` and the
  runtime's `python.exe`** — the daemon is refused separately from the app, so
  allowing only one leaves Cairnly broken. It needs administrator rights and ESET's
  own console, which is why this script names the remedy instead of applying
  it.

  The script does all of the above by itself now: elevated it collects both
  dumps and resolves the owner; unelevated it prints the two commands and
  accepts the results with `-WfpDump` and `-WfpFilterDump`.

## Fixing

```powershell
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -Fix
```

Every fix prints what it will do, whether it is reversible, and whether it needs
administrator rights, then waits for a yes. Nothing is changed without one.

Available mitigations: remove stale runtime locks, stop orphaned daemons, close
a process holding a database file, release reserved port ranges by restarting
`winnat`, restore permissions on the data folder, add a Defender exclusion, set
`NO_PROXY` for loopback, install the Microsoft Visual C++ 2015-2022
Redistributable through winget when the runtime's compiled extensions are
missing their VC++ DLLs, and fully restart the desktop app when the daemon's
egress is dead while the machine's is not.

Holders of a locked file are re-resolved at the moment the fix runs, not taken
from the diagnosis: by then the orphan stop and the app restart have usually
released the file already, and the honest outcome is `skipped`, not a failure
to kill a pid that no longer exists.

`-Yes` approves everything in advance for unattended repair. Run from an
elevated prompt for the fixes that need it — the others still work without.

## The log bundle

Written automatically whenever something failed, or on demand with
`-CollectLogs`:

```text
cairnly-doctor-<timestamp>.zip
  report.txt            findings, ranked root causes, mitigations attempted
  report.json           the same, machine-readable (with -Json)
  logs\                 runtime.log, server.log, access.log, setup.ndjson,
                        desktop logs, and the runtime lock files
  system\               ipconfig, routes, listening sockets, reserved port
                        ranges, portproxy, firewall, Defender, processes,
                        systeminfo, matching event-log entries
```

**The transcript is not in it.** `session.log` is written by the launcher and is
still open while the archive is built, so the folder carries it — attach the
folder when the console session matters.

**Everything is redacted before it is written** — session tokens, bearer
headers, GitLab PATs, JWTs, passwords in URLs and email addresses. Log files are
tail-capped rather than copied whole.

## Options

| Flag | Effect |
| --- | --- |
| `-Variant prod\|beta\|dev\|all` | Which install to inspect. Default `all` |
| `-Fix` | Offer mitigations. Each one still asks |
| `-Yes` | Approve every mitigation in advance |
| `-CollectLogs` | Write the bundle even when nothing failed |
| `-OutputDirectory <path>` | Where the report and bundle go. Default a timestamped folder under `%TEMP%` |
| `-PingCount <n>` | Echo requests per target. Default 10 |
| `-RestartRetries <n>` | Further restart attempts if the relaunched daemon still cannot reach the network. Default 1 |
| `-RestartWaitSeconds <n>` | How long to wait after each relaunch for the new daemon's verdict. Default 45 |
| `-RestartBackoffSeconds <n>` | Pause between restart attempts. Default 120, because the block clears on its own timescale, not on the script's |
| `-WfpDump <path>` | Parse a `netsh wfp show netevents` dump taken elsewhere, instead of collecting one (which needs elevation) |
| `-WfpFilterDump <path>` | Parse a `netsh wfp show filters` dump, to name the product that owns the filter |
| `-SkipNetwork` | Local checks only |
| `-Json` | Also write `report.json` |
| `-RestartUntilHealthy` | Skip the diagnosis: restart Cairnly until its runtime reaches the network, verifying each attempt. Exits 0 only on a verified success |
| `-SelfTest` | Run the built-in assertions and exit. Touches no user data; removes the one temp file it writes |
| `-Verbose` | Show suppressed detail: inspection failures, and the raw output of the commands the fixes ran |

Exit codes: `0` nothing failed, `1` at least one failure remains.

## Self-test

```powershell
powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -SelfTest
```

The assertions cover the pure helpers and a few real binaries — latency
statistics, `netsh` output parsing, port-range membership, redaction, severity
ordering, the per-process egress signature, Electron main-process selection,
orphan selection against serving daemons, file holders that are the live
runtime, the post-restart egress verdict, fresh-process probe parsing and
deny-window detection, inherited environment selection and loopback-bypass
checking, desktop log error scoping, WFP drop parsing with its hex-encoded
application paths, filter-to-provider resolution including the neighbouring-id
inference, security-product remedy text, double-dash argument detection, the PE
import-table reader, the DLL search path and the machine architecture reader.

The run prints how many it actually ran, so trust that line over this file:
assertions that depend on a binary being present are skipped rather than failed.

It changes nothing that outlives the run and touches no user data — it does read
the host process image and `ntdll`, and writes one temporary file it removes —
so it is safe to run anywhere, including as a CI check on a Windows runner.

The parsers are separated from the commands that produce their input precisely
so they can be tested against captured output. When `netsh` formatting differs
on a locale or Windows build, the fix belongs in `Get-ExcludedPortRange` or
`Get-DynamicPortRange` and gets a case in `Invoke-SelfTest`.

## Requirements

Windows PowerShell 5.1 (in-box on Windows 10 and 11) or PowerShell 7. No
modules to install. Administrator is optional and only needed for the fixes
that change machine-wide settings.
