# Installer Architecture

This document describes how the desktop stack installs and updates.

## Roles

- Desktop install/update is handled by `electron-builder` and `electron-updater`.
- The release tooling builds `cairnly-runtime-bindings`, `cairnly-cli`, `cairnly-local-runtime`, `cairnly-sdk`, the Electron update assets and the VSIX. Hosting them is up to the deployment; see [../../RELEASING.md](../../RELEASING.md).
- `cairnly-runtime-bindings/node` is the Node-only runtime bootstrap entrypoint used by Desktop main, CLI, and VS Code extension host code.
- Local runtime startup is Node-owned. Packaged Desktop requires the bundled
  `runtime-bin/` launcher and fails closed if that launcher or its embedded
  distribution cannot be restored.
- There is no remote bootstrap script anymore. Desktop provisions POSIX SSH remotes by streaming the PyApp runtime launcher over SSH (see SSH Flow below); `runtime-bindings/scripts/runtime-bootstrap/` retains only the runtime-constraints files consumed by the local packaged runtime.

Renderer and React-safe runtime-bindings entrypoints (every subpath except
`./node` and the node-runtime lifecycle exports) must not import runtime
lifecycle helpers.

## Local First Install

```mermaid
flowchart TD
  User["User opens desktop app"] --> Main["Desktop main process"]
  Main --> Setup["Renderer setup walkthrough"]
  Setup --> Cleanup["Clean stale runtime-home directory if needed"]
  Cleanup --> Tools["Download managed uv, Python, Node, and git in parallel"]
  Tools --> Bootstrap["Bootstrapping runtime"]
  Bootstrap --> Packaged["Resolve bundled runtime-bin launcher and prepare runtime metadata"]
  Packaged --> Warm["Run embedded PyApp distribution"]
  Warm -->|healthy| Ready["Start runtime and poll /ready"]
  Warm -->|damaged| Restore["Run PyApp self restore"]
  Restore -->|restored| Ready
  Restore -->|failed| Error["Show packaged runtime failure"]
  Ready --> Login["Continue to login"]
```

The desktop app owns setup UX. Local prereqs install only managed tools used by skills and local workspace commands (`uv`, Python, Node, and git). The local runtime daemon itself is not a prereq and is not installed with `uv tool install` on packaged Desktop; it starts through the packaged runtime launcher. The Python runtime serves APIs, migrations, health, remote startup, and compatibility checks; it does not own desktop updates or OS service registration in desktop mode.

## Desktop Updates

```mermaid
flowchart TD
  Release["npm run release:build -- --channel"] --> Builder["electron-builder"]
  Builder --> Store["Artifact store: installers + channel metadata"]
  App["Packaged desktop"] --> Updater["electron-updater"]
  Updater --> Gateway["Gateway /v1/store/desktop-updates"]
  Gateway --> Marketplace["Marketplace active build resolver"]
  Marketplace --> Store
  Updater --> Toast["Renderer update toast"]
  Toast --> Apply["quitAndInstall on user accept"]
```

We do not hand-roll DMG/EXE replacement. Electron Updater owns download, verification, progress, and install/restart.
Stable releases use Electron's `latest` feed. Beta releases produce and check
`beta` metadata, and the packaged app reads that channel from its generated
updater config.

macOS metadata is deliberately split by architecture. The existing
`latest-mac.yml`/`beta-mac.yml` filenames remain ARM64-only so installed clients
keep their current behavior. Intel packages embed the same Marketplace feed URL
with `?arch=x64`; Marketplace maps electron-updater's request for the standard
Mac channel filename to `latest-mac-x86.yml` or `beta-mac-x86.yml`. Direct
download discovery also reads the x86 file. This avoids replacing the legacy
metadata while allowing new Intel packages to update independently.

Beta is also a separate variant. Stable packages use the `prod` manifest
(`Cairnly`, `com.cairnly`, `~/.cairnly`, `cairnly-local-runtime`, `latest`). Beta packages use
the `beta` manifest (`CairnlyBeta`, `com.cairnly.beta`, `~/.cairnly-beta`,
`cairnly-local-runtime-beta`, `beta`). The same manifest is bundled into
runtime-bindings, CLI, VS Code, and the Python runtime before
release builds, so beta and stable do not share runtime install state or
runtime data.

## Diagnostics Entry Points

Every installer also drops an offline troubleshooting kit. Windows puts it in
`<install dir>\diagnostics`, beside the executable; macOS and Linux put the shell
equivalent in `<resources>/diagnostics`, which is what `process.resourcesPath`
resolves to in both the `.app` and the AppImage.

```text
Windows                          macOS / Linux
cairnly_doctor_diagnose.cmd          cairnly_doctor_diagnose.sh + .command   report only
cairnly_doctor_fix.cmd               cairnly_doctor_fix.sh + .command        report, then repair
cairnly_doctor_restart.cmd           cairnly_doctor_restart.sh + .command    restart until online
cairnly_doctor_stop.cmd              cairnly_doctor_stop.sh + .command       stop, no relaunch (folder-only)
cairnly_doctor_run.ps1               cairnly_doctor_run.sh                   shared launcher
variant.cmd                      variant.env                         written at packaging time
cairnly-doctor.ps1 cairnly-fix.ps1       cairnly-doctor.sh cairnly-fix.sh            the checks themselves
README.txt                       README.md
```

The stop entries are deliberately absent from the Help menu: they stage with the
rest of the payload and are usable only from the diagnostics folder, for a clean
baseline before a diagnosis or a manual upgrade.

Constraints worth keeping:

- **Staged by platform, not by a shared array.** `win.extraFiles` carries the batch
  files, and the `afterPack` hook copies the payload for the platform it is packing
  — `win32` beside the executable, `darwin` and `linux` into the packaged
  resources. `extraResources` would have said the POSIX half declaratively, but a
  platform-level array there can replace the shared one and take
  `runtime-bootstrap` with it, so the copy happens where the platform is known.
- **Batch files and shell scripts, not executables.** The Windows package is
  cross-built in the Wine container, which has no C# or mingw toolchain, so neither
  platform ships a compiled stub. The POSIX entries keep an executable bit because
  macOS will not open a `.command` without one, and the launcher restores it at
  start-up in case packaging dropped it.
- **The variant is baked in on both sides.** `variant.cmd` and `variant.env` are
  generated per variant because the restart script defaults to beta: without them a
  prod package would restart CairnlyBeta. The Windows launcher refuses to run when the
  file is missing rather than guessing; the POSIX one assumes prod, prints that it
  did, and makes the restart entry confirm first, because a folder sent by hand has
  no `variant.env` and refusing outright would leave it unusable.
- **One README, framed at packaging time.** The POSIX folder carries a single
  `README.md`, which is both the repository document and the shipped one. Packaging
  reads it and adds the two lines that only the installed copy can know: where these
  entries are reachable from, and which variant this copy is. Read rather than
  copied, precisely so the two cannot drift apart.
- **Sessions are transcribed, never piped.** `cairnly-doctor.ps1 -Fix` asks for a yes on
  every repair with `Read-Host`, so piping its output would silently turn each
  prompt into a no. Every run writes a session folder —
  `%TEMP%\cairnly-doctor-<timestamp>\` on Windows, `${TMPDIR:-/tmp}/cairnly-doctor-<date>-<time>/`
  on POSIX — holding `session.log`. The two diagnostic entries also pass the
  output-directory and collect-logs flags, so they add `report.txt`, `logs/`,
  `system/` and a redacted `<folder>.zip` / `<folder>.tar.gz` **beside** the folder.
  The restart entry writes nothing itself and leaves the transcript alone.
- **The bundle excludes the transcript, on both platforms.** `session.log` is named
  out of the archive. On Windows that is not a preference: the launcher holds the
  file open for the whole run, and an archive that reads it back fails entirely on a
  sharing violation — the bundle, not just that one member. On POSIX `tar` would read
  it happily, but the same contract is kept, and neither platform would get a
  complete transcript anyway: the session does not end until after the bundle is
  written. The folder keeps it, so a run that needs the transcript attaches the
  folder.
- **Sessions are swept, bundles included.** The folders and the archives beside
  them are both removed once they are seven days old, on both platforms. Matching
  only directories used to leave every bundle behind for good.
- **No elevation.** An elevated Cairnly is refused the network on the machines this kit
  exists for, so Windows asks for no UAC, and the POSIX restart refuses to relaunch
  when it finds itself running as root.

The same three scenarios appear in the app's Help menu under `Diagnostics`
(`src/main/app/menu.ts` and `src/main/diagnostics/launch.ts`) on every platform.
What differs is only how each entry is started: Windows uses `shell.openPath` — the
ShellExecute path a double click takes — macOS opens the `.command` through
`open -a Terminal`, and Linux tries the common terminal emulators in turn and hands
each `bash <script>`, so a lost executable bit cannot matter. macOS reaches the
menu through the system menu bar, since it has no custom title bar by default.

`CAIRNLY_DIAGNOSTICS_DIR` points the menu at a payload of its own, and it is the only
way to run the entries before packaging: in a development build
`process.resourcesPath` is Electron's own Resources directory, where nothing was
ever staged, so without it the menu items are present and refuse. It is read before
any platform branch, so one variable covers the batch files on Windows and the shell
entries elsewhere. Stage the payload for the platform you are on - both generators
run anywhere - and start the app against it, from `apps/desktop`:

```powershell
# Windows: <payload>\cairnly_doctor_diagnose.cmd and the other two
node -e "require('./scripts/desktop-diagnostics-payload.cjs').prepareDesktopDiagnosticsPayload({variant:'dev', appName:'Cairnly Dev'})"
set CAIRNLY_DIAGNOSTICS_DIR=%CD%\..\.generated\desktop-diagnostics\dev
npm run dev
```
```sh
# macOS and Linux: <payload>/cairnly_doctor_diagnose.sh and .command
cd apps/desktop
node -e "require('./scripts/desktop-diagnostics-payload.cjs').prepareLinuxDiagnosticsPayload({variant:'dev'})"
CAIRNLY_DIAGNOSTICS_DIR="$PWD/../.generated/desktop-diagnostics/dev-linux" npm run dev
```

Use an absolute path: the entry point is started with the payload directory as its
working directory, so a relative value would resolve against a working directory the
app does not control. Point it at a staged payload rather than at
`scripts/diagnostics/{common,linux}`: only the staged copy carries `variant.env`
(or `variant.cmd`), and without it the POSIX entries assume prod and the restart
entry asks for a confirmation, since it would be acting on an assumption. A packaged
build ignores the variable unless it is set, and keeps resolving its own
`resources/diagnostics/<platform>` - or, on Windows, the `diagnostics` folder
beside the executable.

Sources: `scripts/diagnostics/windows/` for the Windows entries and
scripts, `.../diagnostics/common/` for the shared POSIX core, `.../diagnostics/macos/`
and `.../diagnostics/linux/` for the per-platform entries and hooks, and
`desktop/scripts/desktop-diagnostics-payload.cjs` for the staging.

## Runtime Bootstrap

Runtime startup is client-driven. Desktop, CLI, and VS Code call the shared `cairnly-runtime-bindings/node` bootstrap API before they supervise the runtime process:

```text
resolve package runtime-bin -> start runtime binary -> poll /ready
```

Packaged Desktop requires the packaged binary path:

```text
resolve packaged runtime-bin/resource launcher -> prepare runtime metadata -> extract embedded runtime image -> start runtime binary -> poll /ready
```

Desktop runs the embedded distribution directly. If the distribution is
damaged, PyApp runs `self restore` once and retries it. A missing launcher,
wrong version, or failed restore surfaces packaged-runtime reinstall/update
guidance. Packaged Desktop does not fall back to `uv tool install`.

Electron main starts the local PyApp image warmup immediately after app
readiness, in parallel with Desktop MCP startup and renderer loading. The
daemon launch awaits both image warmup and Desktop MCP readiness. One shared
warmup promise prevents automatic startup and onboarding from racing the same
versioned install directory or repeating a failed self-restore; explicit user
repair is the only path that resets a failed warmup for another attempt.

Release builds stage the runtime binary into `runtime-bindings/runtime-bin` via
`npm run build:runtime-binary`. Desktop, CLI, and VS Code resolve local runtime
bootstrap through `cairnly-runtime-bindings/node`.

Service routing, the mesh secret, and the complete
release variant manifest are embedded in the packaged runtime. The user's IANA
timezone remains machine-specific and is passed to each runtime process as
`RUNTIME_USER_TIMEZONE`; no generated `config.json` or runtime `variant.json`
is required.
The packaged PyApp image contains the runtime wheel, its vendored `cairnly_sdk/`,
and the pinned minimal runtime constraints. The target machine does not resolve
the baseline from a package index. The shell-command parser (`safecmd` +
`shfmt-py`) is part of that baseline: every shell check fails closed without
it, and SSH remotes never run Desktop's lazy installer. Document tools
remain an optional online feature group and are not installed in the
baseline image.
After the runtime is ready, its pinned constraint group continue installing
in the background.

Desktop SSH bootstrap is side-loaded from the packaged app. The desktop
resolves the remote platform's PyApp launcher through `cairnly-runtime-bindings`.
The packaged `runtime-bin` manifest contains the host launcher and an
`artifactManifest` pointer; non-host targets are selected from that canonical
full-platform manifest. The remote reuses a matching versioned launcher when
available or downloads the manifest-authorized URL directly; if that download
fails, Desktop materializes the verified local fallback and streams it over
SSH stdin. The remote verifies sha256 and size before warming and activation;
there is no public shell installer. Stable and beta behavior comes from the
variant embedded in the runtime wheel and the client version, so the same flow
installs the correct launcher for either channel.

Remote installs use the same variant-owned home as local installs:
`~/.cairnly/runtime` for stable, `~/.cairnly-beta/runtime` for beta, and
`~/.cairnly-dev/runtime` for development. Runtime data remains under the matching
variant home and is scoped below it by authenticated user ID.

The staged artifact layout also matches the local packaged runtime contract:
`versions/<version>/packaged/<platform>/runtime`,
and `versions/<version>/pyapp/<platform>/pyapp`.
SSH publishes its shim through one atomic `current-runtime`
pointer and keeps `current-version` synchronized for local tooling.
Both local and SSH path construction consume the host-neutral layout contract
from `cairnly-runtime-bindings/node`; SSH only joins those segments against the
remote `$HOME` with POSIX separators.

Runtime-bindings owns the local runtime-home/toolchain inventory and managed
`uv`, Python, Node, and git downloads for Desktop onboarding. Its React-safe
subpaths carry the runtime API contracts, streaming, and shared UI-facing
helpers.

## SSH Flow

SSH remotes are POSIX-only for v1.

```mermaid
flowchart TD
  App["Renderer finishes loading"] --> Hosts["Start each configured SSH host independently"]
  Hosts --> Probe["Probe remote runtime launcher"]
  Probe -->|missing or mismatch| Detect["Detect remote platform (uname/glibc)"]
  Detect --> Resolve["Resolve host launcher or follow canonical runtime manifest"]
  Resolve --> Send["Reuse/download launcher or stream fallback + verify sha256"]
  Send --> Configure["Write shim, warm launcher (self restore on failure)"]
  Configure --> Activate["Publish current-runtime shim pointer and current-version"]
  Activate --> RemoteUp["remote-up --json"]
  Probe -->|compatible| RemoteUp
  RemoteUp --> Tunnel["Create one runtime tunnel for the host"]
  Tunnel --> Workspaces["Register and reveal workspaces under that host"]
  Probe -->|failure| Backoff["Retry with backoff, up to 3 attempts"]
  Backoff --> Probe
  Backoff -->|final failure| Toast["Mark host unavailable and notify user"]
```

SSH is not part of Electron's app-ready or workspace-restore critical path.
The post-render trigger is fire-and-forget, and hosts connect concurrently, so
an offline machine cannot delay local runtime startup or another SSH host.
Connection and tunnel ownership use a stable SSH host identity; selecting a
workspace reuses that host connection. Persisted workspace rows remain visible
under a disconnected host, but the renderer keeps them muted and collapsed
until that host tunnel is connected.

## Release Flow

`scripts/release-cli.mjs` is the release entrypoint. It applies
the date/channel version resolver, runs sanity checks, generates variant and
bootstrap files, then calls `scripts/release.mjs` for the build/verify
graph. Nothing is uploaded.

```text
prepare generated runtime-constraints assets
build and stage runtime binary into runtime-bindings
build runtime-bindings
build CLI, desktop, VSIX, runtime wheel, and SDK wheel in parallel
verify artifacts and package boundaries
run isolation-check for the selected units
```

Build is the first atomic gate: verify does not start until every build
succeeds. `isolation-check` is the final gate before artifacts are handed to a
distribution channel: it checks channel/version alignment, desktop updater
metadata, wheel versions, npm package identity, runtime constraints, and
generated variant manifests.

## Data Guard And Migrations

Installers never migrate user data. Runtime startup owns migrations. Since there are no users yet, the current schema is consolidated into one initial migration and untracked DBs are recreated.

After startup succeeds, the runtime writes schema-compatibility metadata to the data sidecar and mirrors it into SQLite. Ordinary runtime starts preserve that compatibility floor so patch/beta downgrades can reopen compatible data. A migration should raise `minimum_runtime_version` only when it makes older runtimes unsafe; if an older runtime falls below that floor, `/ready` returns structured unhealthy status and normal APIs are refused.

## Troubleshooting

- Desktop update does not appear: verify the gateway update feed (`DESKTOP_UPDATE_GATEWAY_URL` or `API_GATEWAY_URL`) and the generated channel metadata in the Electron Builder output.
- Artifact host unreachable during Desktop onboarding: managed tool prereqs fail during manifest/download before runtime bootstrap starts; verify access to `ARTIFACT_BASE_URL`.
- Packaged runtime missing or broken: reinstall/update Desktop so the bundled `runtime-bin` payload is restored.
- Runtime artifact unavailable during SSH bootstrap: verify that the desktop can load the packaged manifest's canonical pointer and download the target platform's PyApp launcher.
- VS Code update: install the new VSIX manually.
- Runtime too old for data: reopen/repair through Desktop, CLI, or VS Code so the shared bootstrap installs the required runtime.
- Migration failure: runtime stays alive enough to serve structured unhealthy status.
- Signing failure: check Electron Builder signing variables and `SKIP_NOTARIZE`.
