# Cairnly Doctor - offline diagnostics

Three entry points for the Cairnly desktop app and its local runtime, on macOS and
Linux. The app opens them for you from **Help -> Diagnostics**; they work just as
well from this folder, and none of them needs a working network to run.

## What each file is

| File | What it is |
| --- | --- |
| `cairnly_doctor_diagnose.sh` | Collect diagnostics and write a report. Changes nothing |
| `cairnly_doctor_fix.sh` | The same diagnosis, then asks before each repair |
| `cairnly_doctor_restart.sh` | Restarts Cairnly until it can reach the network |
| `cairnly_doctor_stop.sh` | Stops Cairnly (this build only) and exits; starts nothing. Not in the app's Help menu - a folder convenience for a clean baseline before a diagnosis, or a manual upgrade |
| `cairnly_doctor_diagnose.command`, `cairnly_doctor_fix.command`, `cairnly_doctor_restart.command`, `cairnly_doctor_stop.command` | The same four, for double-clicking on macOS. Each is three lines that hand over to the `.sh` beside it, so there is only ever one copy of the logic |
| `cairnly_doctor_run.sh` | The launcher the three share: session folder, transcript, variant rules, exit reporting, the seven-day sweep |
| `cairnly-doctor.sh` | The checks themselves: six groups, ranked root causes, the report and the bundle |
| `cairnly-fix.sh` | The restart loop |
| `platform.sh` | This platform's hooks: how the app is relaunched, and whether the window is held open at the end. A macOS install carries the macos one, a Linux install the linux one; the entries above are the same on both |
| `variant.env` | Written at packaging time: the variant this copy belongs to, and the pinned `TMPDIR=/tmp` the session folder is written under |

They are not independent. `cairnly_doctor_run.sh` sources `cairnly-doctor.sh` for the
shared helpers, and the restart entry needs `cairnly-fix.sh` beside it, so keep the
folder together. The differences between macOS and Linux live in `platform.sh`
alone - the relaunch (open -a on the bundle versus the packaged command name) and
the end-of-run window hold (Linux prompts for Enter because its terminal emulators
close the window; macOS leaves it to Terminal) - so a fix to a check or to the
restart loop is one edit that reaches both platforms.

## Running them

On macOS, double-click the `.command` of the same name: Terminal opens, shows the
run as it happens, and keeps the window open at the end. Linux has no `.command`,
so run the `.sh`, or double-click it and let the file manager ask:

```bash
bash cairnly_doctor_diagnose.sh
bash cairnly_doctor_fix.sh
bash cairnly_doctor_restart.sh
bash cairnly_doctor_stop.sh
```

On Linux the terminal emulator closes its window as soon as the script exits, so the
run ends by waiting for you to press Enter - otherwise the report is gone before it
can be read. That wait only happens when a terminal is attached: run from a pipeline,
a script or CI and it does nothing.

### Which installation it touches

These scripts act on one variant: prod (Cairnly, `~/.cairnly`), beta (CairnlyBeta, `~/.cairnly-beta`)
or dev (`~/.cairnly-dev`). `CAIRNLY_HOME` overrides the data directory if you have moved it.

Which one they use is decided in this order: `variant.env` beside these scripts,
which is what an installed copy has; then `CAIRNLY_DOCTOR_VARIANT`; and a copy that has
neither - one sent by hand, say - **assumes prod** and says so as it starts.
`cairnly_doctor_restart.sh` asks for a confirmation before it acts on that assumption,
and refuses when there is no terminal to ask on. To aim somewhere else:

```bash
CAIRNLY_DOCTOR_VARIANT=beta bash cairnly_doctor_diagnose.sh
```

### What a run leaves behind

```text
${TMPDIR:-/tmp}/cairnly-doctor-<date>-<time>/
  session.log      the whole console session, as it was printed
  report.txt       the findings and the ranked root causes
  logs/            runtime, server and desktop logs, and the runtime locks
  system/          processes, listening ports, routes, the runtime's own verdict
${TMPDIR:-/tmp}/cairnly-doctor-<date>-<time>.tar.gz     the redacted bundle
```

The bundle sits **beside** the folder, as `<folder>.tar.gz beside it`, not inside it.
It carries the report, `logs/` and `system/`, and not `session.log`: the transcript
stays in the folder, so attach the bundle on its own, or the whole folder when the
transcript is wanted too. Restart is a restart loop: its folder holds the transcript
and nothing else, so run Diagnose as well when a restart needs a report. Session
folders, and the bundles beside them, are removed once they are seven days old.

`report.json` is not among them: that takes `--json`, which these three do not pass,
because a person reads the result.

Anything that looks like a credential - tokens, bearer headers, JWTs, passwords in
URLs, e-mail addresses - is replaced before it reaches the report, the logs or the
bundle. The transcript is the console output itself, which is already redacted at the
point it is printed.

## Running the scripts directly

The entry points only pick a scenario, a variant and a log folder. Both scripts
below can be run on their own, which is exactly what they do.

### `cairnly-doctor.sh [options]`

| Option | Effect |
| --- | --- |
| `--variant prod\|beta\|dev\|all` | Which install to inspect. Default `all`, which is why an entry point always pins one |
| `--fix` | Offer mitigations. Each one is described and still asks |
| `--yes` | Approve every mitigation in advance |
| `--collect-logs` | Write the bundle even when nothing failed. The entry points always pass this |
| `--output-dir DIR` | Where the report and bundle go. Default a timestamped folder under the system temp directory |
| `--ping-count N` | Echo requests per target. Default 10 |
| `--skip-network` | Local checks only |
| `--json` | Also write `report.json` |
| `--verbose` | Show the probes that succeeded quietly |
| `--self-test` | Run the built-in assertions and exit |

Exit codes: `0` no failures, `1` failures found, `2` bad usage. The self-test writes
nothing outside a temporary directory of its own, so it is safe to run first on a
machine that is already misbehaving.

### `cairnly-fix.sh [options]`

| Option | Effect |
| --- | --- |
| `--variant prod\|beta\|dev` | Which install. Default `beta`, which is why the launcher always passes one |
| `--attempts N` | How many launches to try. Default 5 |
| `--wait-seconds N` | How long to wait after each launch for the verdict. Default 50 |
| `--stop-only` | Stop the processes and exit; do not relaunch. What `cairnly_doctor_stop.sh` runs |

Exit codes: `0` a launch was verified, `1` none was, `2` started as root - it stops
everything and refuses to relaunch, because a Cairnly started as root is owned by root
from then on.

## Downloaded rather than installed?

A copy that arrived over the network carries macOS's quarantine flag, and opening a
`.command` that has it is refused with "cannot be opened because the developer cannot
be verified". Either allow it in System Settings -> Privacy & Security (Open Anyway),
or clear the flag once, in this folder:

```bash
xattr -dr com.apple.quarantine .
```

Archiving tools, and moving the folder between operating systems, do not always keep
the executable bit. If the entries will not start, restore it:

```bash
chmod +x *.sh *.command
```

Nothing here is downloaded, and nothing asks for an administrator password. Do not
run these through sudo: this tool exists for machines where an elevated application
is the one being refused the network, so an elevated run is the case that fails.

## What is not here

This is not a port of every Windows check. The Windows Filtering Platform and the
product that owns a dropping filter, Defender and Attack Surface Reduction, URL
reservations and portproxy, PE import tables and the VC++ redistributable, and the
Windows event log have no counterpart on macOS or Linux, so they are absent rather
than approximated - a plausible-looking substitute would mislead. What replaces what:
`lsof` answers "who is holding this file" where Windows asks the Restart Manager, the
Linux reserved-port and ephemeral-range sysctls answer for Windows' reserved port
ranges, and a freshly started process is the egress control where Windows can start a
second copy of the daemon's own interpreter.
