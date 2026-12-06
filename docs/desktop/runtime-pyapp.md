# Runtime PyApp Launcher

`cairnly-runtime-bindings` ships a per-platform PyApp single-file launcher as the
runtime launcher/bootstrap wrapper. It is built and staged by the release
pipeline. This document records how it is built, its platform/SSH scope, and the
validation contract.

## Goal

PyApp makes `cairnly-runtime-bindings` responsible for local and SSH runtime
availability across macOS, Linux, and Windows. Managed Python and package
indexes are build-time inputs; the resulting per-platform launcher is the
offline runtime distribution unit.

That goal includes the remote case, not only the local launcher case. A Mac
client must be able to connect to a Linux or Windows SSH target, identify the
remote platform, stage the matching runtime launcher there, and start the remote
daemon without requiring public GitHub, PyPI, or Astral access from the remote
machine.

The build keeps these release invariants intact:

- The embedded wheel is exactly `cairnly-local-runtime==<runtime-version>` and
  vendors the matching `cairnly_sdk/` package.
- The completed image contains only the generated minimal runtime constraints;
  build assembly remains wheel-only.
- PyApp runs with `PYAPP_FULL_ISOLATION` and `PYAPP_SKIP_INSTALL`, with no
  embedded uv bootstrap. Its automatic project installer is disabled; the
  explicitly exposed `self pip` command remains available for online optional
  feature installs after baseline readiness.
- A cold target starts from an empty cache without DNS, HTTP, PyPI, private
  index, GitHub, or Astral access.
- If the embedded distribution is damaged, PyApp runs `self restore` once and
  retries it. A failed restore is terminal; there is no uv-installed fallback.
- Document tools remain an optional online install. They start in
  the background only after the offline baseline runtime is ready. The
  shell-command parser (`safecmd` + `shfmt-py`) is a core dependency in the
  baseline image, so shell checks work offline and on SSH remotes. So is
  `cairnly-ripgrep`, the `rg` the console grep tool runs.

## Platform Scope

The runtime-bindings package must eventually own a manifest that maps runtime
version and channel to every supported target artifact:

| Target | Local app | SSH target | Notes |
| --- | --- | --- | --- |
| `darwin-arm64` | yes | unlikely | Required for Apple Silicon Desktop/CLI/VS Code. |
| `darwin-x64` | yes | unlikely | Required while Intel Macs are supported. |
| `linux-x64` | yes | yes | Primary remote target for Desktop/VS Code SSH. |
| `linux-arm64` | yes | yes | Needed for ARM Linux workstations and dev boxes. |
| `win32-x64` | yes | yes | Requires a separate PowerShell/OpenSSH bootstrap path. |
| `win32-arm64` | no | no | Not supported by Desktop/runtime executable builds in this phase. |

PyApp does not remove the need for per-target artifacts. The client host can be
macOS while the runtime target is Linux or Windows, so `runtime-bindings` must
select by the target machine, not by `process.platform` on the client. If we
cannot produce and publish the Linux/Windows artifacts in CI, PyApp is not
enough for the SSH goal. The simple `cargo install pyapp` build path is useful
for host-native smoke tests; cross-target builds need the PyApp source build
path and a CI runner/toolchain that can actually produce each target.

`release/prereqs.lock.json` pins the managed Python input for every target.
Build-time `uv` installs the target wheel closure into that distribution, then
the builder flattens and embeds the completed Python image. The target launcher
does not carry or download uv. The separate managed uv inventory remains an
onboarding/workspace-tool prerequisite and supports the legacy
`--no-offline-bundle` build mode only.

The managed Python URL resolver selects python-build-standalone's
`install_only_stripped` archive on every platform. It is the same optimized
interpreter and retains pip, headers, and import libraries; only native debug
symbols are omitted from the shipped image. Python tracebacks remain available.

## Build Harness

```sh
npm run build:runtime-binary -- --dry-run --emit-env
```

Offline bundling is the default for source builds. Use
`--no-offline-bundle` only to exercise the legacy first-run installer path.

The harness intentionally fails closed when PyApp would use its default Python
distribution source:

```text
Refusing PyApp build with public runtime build/download sources
```

For a local mechanics-only baseline, public defaults can be enabled explicitly:

```sh
npm run build:runtime-binary -- --allow-public-downloads
```

For the fit test we actually care about, use mirrored or embedded runtime
sources:

```sh
npm run build:runtime-binary -- \
  --distribution-source https://<mirror>/python/cpython-3.12-<platform>.tar.zst \
  --distribution-embed
```

If the legacy PyApp uv mode is evaluated, opt out of the offline bundle and uv
must also come from a mirror:

```sh
npm run build:runtime-binary -- \
  --no-offline-bundle \
  --uv-enabled \
  --uv-source https://<mirror>/uv/uv-<version>-<platform>.tar.gz \
  --distribution-source https://<mirror>/python/cpython-3.12-<platform>.tar.zst \
  --distribution-embed
```

## Smoke Contract

For each built artifact:

```sh
EXE=.generated/runtime-pyapp/<platform>-<arch>/<platform>-<arch>/cairnly-local-runtime
INSTALL_ROOT="$(mktemp -d)"
INSTALL_DIR="$INSTALL_ROOT/cairnly-local-runtime-install"
DATA_DIR="$(mktemp -d)"
HOME_DIR="$(mktemp -d)"

env \
HOME="$HOME_DIR" \
'PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME='"$INSTALL_DIR" \
CAIRNLY_DATA_DIR="$DATA_DIR" \
"$EXE" --version

env \
HOME="$HOME_DIR" \
'PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME='"$INSTALL_DIR" \
CAIRNLY_DATA_DIR="$DATA_DIR" \
"$EXE" serve --print-port-and-detach

env \
HOME="$HOME_DIR" \
'PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME='"$INSTALL_DIR" \
CAIRNLY_DATA_DIR="$DATA_DIR" \
"$EXE" status --json

env \
HOME="$HOME_DIR" \
'PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME='"$INSTALL_DIR" \
CAIRNLY_DATA_DIR="$DATA_DIR" \
"$EXE" stop
```

PyApp's install-dir override uses the literal uppercased project name. For
`cairnly-local-runtime`, that means the environment variable contains hyphens:
`PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME`. JS callers should pass this through the
`env` object passed to `spawn`; shell callers need `env 'KEY=value'`.
The override must point at a path that does not exist yet. PyApp uses directory
existence as its initialized-install check.

The artifact is not fit unless this works on warm and cold starts.

## Local macOS Baseline

Baseline run on `darwin-arm64` with public PyApp Python defaults explicitly
enabled:

- build succeeded with PyApp `0.29.0`;
- launcher size: about `2.9M`;
- generated manifest: `.generated/runtime-pyapp/darwin-arm64/manifest.json`;
- PyApp default Python source was
  `https://github.com/astral-sh/python-build-standalone/releases/...`;
- private-index-only runtime install failed because `aiofile==3.9.0` was not
  present in the configured index;
- private index plus public PyPI extra completed first install;
- cold install to a controlled install dir took about `69s`;
- warm `--version` took about `0.44s`;
- PyApp cache under the isolated home was about `372M`;
- controlled installed runtime tree was about `243M`;
- `serve --print-port-and-detach` returned a port, PID, and version;
- `status --json` reported `running: true` and `healthy: true`;
- `/health` reported `ok: true`, version `26.605.0-beta.5`, API version `2`;
- runtime log showed `Database initialized (prod mode, alembic)`;
- `stop` succeeded and status then reported `running: false`.

This proves PyApp can mechanically run the runtime daemon on local macOS. It
does not prove firewall fitness because the successful baseline required public
Python and public PyPI fallback.

## Mirrored Python Baseline

Baseline run on `darwin-arm64` with the Desktop prereq Python mirror:

```sh
npm run build:runtime-binary -- \
  --distribution-source $ARTIFACT_BASE_URL/binaries/python/3.12.7/darwin-arm64.tar.gz \
  --distribution-path-prefix python \
  --extra-index-url null
```

Results:

- dry run passed the no-public-download guard;
- PyApp built a launcher that uses the mirrored Python archive;
- first run downloaded the runtime wheel from the private index;
- first run then failed on `aiofile==3.9.0` because that pinned dependency was
  not present in the configured private PyPI index.

This proves the custom Python distribution path is viable for macOS, including
our `python/` archive prefix. It also proves the private-index-only runtime
wheel universe is incomplete, so a firewalled PyApp install is not fit until all
pinned transitive wheels are mirrored or the runtime is packaged in a fully
embedded form.

Diagnostic run with the same mirrored Python source plus public PyPI as an
explicit fallback:

```sh
npm run build:runtime-binary -- \
  --allow-public-downloads \
  --distribution-source $ARTIFACT_BASE_URL/binaries/python/3.12.7/darwin-arm64.tar.gz \
  --distribution-path-prefix python \
  --extra-index-url https://pypi.org/simple
```

Results:

- cold `--version` completed and printed `26.605.0-beta.5`;
- cold install took about `93s`;
- warm `--version` took about `0.36s`;
- PyApp cache under the isolated home was about `127M`;
- controlled installed runtime tree was about `243M`;
- `serve --print-port-and-detach` returned a port, PID, and version;
- `status --json` reported `running: true` and `healthy: true`;
- `/health` reported `ok: true`, API version `2`, and the expected runtime
  version;
- `stop` succeeded and status then reported `running: false`.

This isolates the failure: PyApp can run with our mirrored Python tarball, but
the private index did not contain the pinned transitive dependency set.

## Offline Dependency Image

The build selected the prebuilt-environment route. It combines
`runtime-constraints-minimal.txt` and the current runtime wheel, installs them
into managed Python with target platform resolution, writes
`cairnly-runtime-image.json`, and embeds the flattened archive. The runtime-bin
manifest records the image hash, source-distribution hash, constraints hash,
offline flag, and an empty bundled-optional-groups list.

Before the image is sealed, the build also does the following (all in
`scripts/build-runtime-pyapp.mjs`):

- **Bytecode.** Every `.py` outside test directories is precompiled with the
  build-host Python of the image's minor version (a cross build fetches the
  mirrored host Python when `uv` has none). The stdlib's bytecode is
  unchecked-hash. Site-packages' is checked-hash, because packages installed
  later (`self pip`, lazy installs) leave the shipped bytecode in place and an
  unchecked pyc would keep running the old code. `cairnly-runtime-image.json`
  records this as `bytecode`, and the archive as `packageArchive`; both are
  informational (nothing reads them at run time, so they are not a guard).
- **Windows package archive.** On win32 only, zip-safe pure-Python packages move
  into `Lib/site-packages/cairnly-packages.zip` (stored, with directory entries and
  the `.py` sources, no ZIP64) behind a `cairnly-packages.pth`. Defender scans every
  `.pyc` open and every file the launcher writes, so fewer files unpack and
  import faster. A package stays on disk when it has native files or data it may
  read through `__file__`, uses an import hook, is a namespace package, is named
  by a `.pth`, shares a distribution with a held package, lists or reads a file
  located through `__file__`/`__path__` (`listdir`, `scandir`, `iterdir`,
  `glob`, `walk`, `open`, `read_text`; code under an `if __name__ == "__main__"`
  guard is ignored), or is one of the runtime's own packages
  (`local_runtime`, `cairnly_runtime`, `cairnly_sdk`), or `safecmd`, whose `bashxtract.py` the runtime loads by file path. The build log names every held
  package and why. Docs and unreferenced JSON/YAML files do not hold a package
  back.
- **Archive self-check.** The archived files are moved aside, and for each
  archived top-level package a child interpreter (`-I -B`, no inherited
  environment, scratch HOME/TMP/cwd; network is not blocked) imports every module
  under it (named from the files; tests and `__main__` excluded), once from the
  files and once from the archive. A module that imports from files but not
  from the archive fails the build, as does a probe that crashes or times out;
  the archive and the moved-aside files are put back first, so a failed build
  leaves the tree as it was. Each module is imported once, and loads that start
  and never finish are recorded, so a failure cannot be hidden by a retry. On a
  cross build the image's Windows extension modules (`.pyd`) cannot load on the
  build host, so the probe stands in for them with permissive stubs: pydantic,
  openai, anthropic and the packages built on them are judged. A few packages
  still fail from files (for example ones that need `orjson` or `rpds`
  behaviour at import) and are listed in the log as "not judged". The check
  proves importability only. It cannot see code that locates a package's files by
  path *after* import. Those cases are covered by the keep-on-disk list, the
  static rule above, and a release test that scans `local_runtime` for
  `locate_file("<pkg>/...")` lookups and requires every such package to be on that
  list (that is how `safecmd` got there: archiving it denied every read-only
  execute on Windows). There is no automated Windows run of the archived image in
  CI; behaviour beyond imports is checked by hand on a Windows host (`/health`, a
  read-only execute, a chat turn).
- **Uninstalling.** Archived files are not individually removable: `pip
  uninstall` of an archived distribution deletes its metadata but its code stays
  importable from the archive. Installing a newer version later shadows the
  archived copy (the archive is last on `sys.path`), and uninstalling that newer
  copy brings the bundled version back. No Cairnly flow uninstalls runtime packages;
  `self pip` and the lazy dependency groups only install pinned versions.
- **Tracebacks.** Bytecode in the archive names its file as
  `site-packages/cairnly-packages.zip/<package>/<module>.py`, relative to the
  interpreter's `Lib/` like the stripped paths of files on disk (zipimport never
  restores the real path). Source lines still show, because the archive keeps the `.py` files.
- **Windows trim.** `tcl/`, `Lib/tkinter`, `idlelib`, `turtledemo` and the Tk
  DLLs are dropped. The image's interpreter is the `python` an agent shell can
  reach, so after this `import tkinter` raises `ModuleNotFoundError` instead of
  failing on a missing display; Tk is a capability the Windows image no longer
  has. `pip`, `include/` and `libs/` stay for `self pip` and sdist
  builds in lazy installs.

The older public/private-index first-run experiments below remain historical evidence;
they are not the current release install model.

## Cross-Target Build Probe

The prototype harness now fails closed if a target triple is passed without a
PyApp source checkout:

```sh
npm run build:runtime-binary -- \
  --dry-run \
  --target x86_64-unknown-linux-gnu \
  --distribution-source $ARTIFACT_BASE_URL/binaries/python/3.12.7/darwin-arm64.tar.gz \
  --distribution-path-prefix python \
  --extra-index-url null
```

Result:

```text
--target requires --pyapp-source-dir because PyApp cross-target builds are not supported through cargo install.
```

This does not prove that Linux/Windows artifacts cannot be built. It proves that
the easy host-native build path cannot be treated as a cross-platform answer.
The real CI path needs either per-platform runners or a source-build/cross
toolchain that is validated for every target.

Follow-up cross-toolchain smoke from an Apple Silicon Mac:

### Linux x64

- Build path: Docker Desktop, `--platform linux/amd64`, Rust container, PyApp
  source checkout copied from the Cargo cache.
- Target: `x86_64-unknown-linux-gnu`.
- Result: build succeeded in about `5m` under amd64 emulation.
- Artifact: `.generated/runtime-pyapp/linux-x64/linux-x64/cairnly-local-runtime`.
- Artifact type: `ELF 64-bit LSB pie executable, x86-64`.
- Artifact size: about `3.8M`.
- Smoke: running the artifact in an amd64 Linux container printed
  `26.605.0-beta.5`.
- Daemon smoke: `serve --print-port-and-detach` returned a port/PID/version;
  `status --json` reported `running: true` and `healthy: true`; `/health`
  reported `ok: true`; `stop` succeeded.

### Windows x64

- Build path: Docker Desktop, `--platform linux/amd64`, Rust container with
  rustup-installed `x86_64-pc-windows-gnu` target and MinGW.
- Target: `x86_64-pc-windows-gnu`.
- Result: build succeeded in about `4m` after toolchain setup.
- Artifact: `.generated/runtime-pyapp/win32-x64/win32-x64/cairnly-local-runtime.exe`.
- Desktop copy: `~/Desktop/cairnly-local-runtime-pyapp-win-x64.exe`.
- Artifact type: `PE32+ executable (console) x86-64`.
- Artifact size: about `3.7M`.
- Smoke environment: Parallels Desktop Windows 11 ARM64 VM, running the x64
  executable through Windows emulation.
- Cold smoke: `--version` completed and printed `26.605.0-beta.5`, but first
  install took several minutes because PyApp ran `pip install` for the full
  runtime dependency set.
- Warm smoke: `--version` printed `26.605.0-beta.5`; `status --json` ran and
  reported no daemon running.
- Daemon smoke: `serve --print-port-and-detach` printed a port/PID/version and
  the daemon became healthy; `/health` reported `ok: true`; `stop` succeeded.
- Windows caveat: the `serve --print-port-and-detach` caller did not return
  after printing the JSON payload. It exited only after a separate `stop`.
  Runtime-bindings would need a Windows-specific spawn contract here instead of
  assuming POSIX-style detach semantics.

This changes the runner answer: PyApp can produce Linux x64 and Windows x64
launcher artifacts from a Mac-hosted workflow when Docker/emulation is available.
It still does not remove the target artifact matrix or the target validation
matrix. We also still need mirrored Python/dependency sources for firewalled
first runs.

## Rebased Phase 1 E2E

Validation run after rebasing `feature/switch-to-runtime-binary` on top of
`origin/feature/platform-independent-prereqs`:

- Rebase status: the platform-independent prereqs branch is an ancestor of the
  current branch.
- Managed prereq lock: Python `3.12.13`, uv `0.11.11`, full prereq platform
  matrix.
- PyApp uv handling: source builds use stock PyApp. `PYAPP_UV_SOURCE` must
  point at a managed copy whose basename is the upstream uv archive name, for
  example `uv-aarch64-apple-darwin.tar.gz` or
  `uv-aarch64-unknown-linux-gnu.tar.gz`.
- Prereq behavior: prereq verification checks the managed uv and
  Python archives that PyApp needs during first run.
- macOS launcher: `darwin-arm64` PyApp source build succeeded and was staged
  into `runtime-bindings/runtime-bin`.
- Linux launcher: native `linux/arm64` Docker build with `rust:1-bookworm`
  succeeded and produced an `ELF 64-bit LSB pie executable, ARM aarch64`.
- Packed local artifacts:
  `cairnly-runtime-bindings-26.605.0-beta.5.tgz`,
  `cairnly-cli-beta-26.605.0-beta.5.tgz`, and
  `cairnly-local-client-core-26.605.0-beta.5.tgz` in
  `/tmp/cairnly-pyapp-pack-current-aoluyY`.
- macOS CLI install: installing the local CLI and runtime-bindings tarballs
  worked; `cairnly-beta version` printed `26.605.0-beta.5`; runtime-bindings
  resolved the packaged `darwin-arm64` PyApp launcher; `runtime start
  --user-id pyapp-smoke` completed; `runtime status --json` reported
  `running: true`, `healthy: true`, and version `26.605.0-beta.5`; `runtime
  stop` succeeded.
- Linux arm64 CLI install: installing the same tarballs inside a
  `node:22-bookworm` container running as `linux/arm64` worked; `cairnly-beta
  version` printed `26.605.0-beta.5`; runtime-bindings resolved the packaged
  `linux-arm64` PyApp launcher; `runtime start --user-id pyapp-smoke`
  completed; `runtime status --json` reported `running: true`, `healthy: true`,
  and version `26.605.0-beta.5`; `runtime stop` succeeded.
- Ubuntu arm64 CLI install: installing Node `22.16.0` inside an
  `ubuntu:24.04` container running as `linux/arm64`, then installing the same
  local CLI and runtime-bindings tarballs, also worked. The packaged
  `linux-arm64` PyApp launcher started successfully; `runtime status --json`
  reported `running: true`, `healthy: true`, and version `26.605.0-beta.5`;
  `runtime stop` succeeded.

Observed prereq availability:

| URL shape | macOS arm64 | Linux arm64 |
| --- | --- | --- |
| Inventory uv path, for example `uv/0.11.11/linux-arm64.tar.gz` | `200` | `200` |
| PyApp uv alias, for example `uv/0.11.11/uv-aarch64-unknown-linux-gnu.tar.gz` | `404` | `404` |
| Python inventory path, for example `python/3.12.13/linux-arm64.tar.gz` | `200` | `200` |

Current builds require the managed uv URL basename to match the upstream PyApp
archive name. If the alias is missing, mirror or alias the uv archive under that
upstream basename before building.

Current E2E caveat: the no-public path depends on the configured indexes
resolving the full pinned transitive runtime set. The first historic missing package was
`aiofile==3.9.0`; treat any similar failure as a managed-index gap, not as a
PyApp packaging bug.

The CI-facing managed-index gate now makes this failure explicit:

```sh
node scripts/release-cli.mjs verify-runtime-wheels --channel=beta linux-arm64
```

The command is read-only. It runs `uv pip compile --only-binary :all:` for the
selected targets using `cairnly-local-runtime==<VERSION>` plus the generated
constraints. A failure means a pinned package or platform wheel must be promoted
into the managed index path.

## CI Requirements

To make this compile and validate in CI:

- Build the PyApp source checkout, not `cargo install pyapp`, for cross-target
  artifacts when the host toolchain cannot produce the target through the simple
  install path.
- The builder pins PyApp to `0.29.0`. When managed uv inventory URLs require
  source builds, it uses `PYAPP_SOURCE_DIR` if set, reuses
  `.generated/runtime-pyapp/pyapp-source` when present, or prepares that source
  checkout from `PYAPP_SOURCE_ARCHIVE`, `PYAPP_SOURCE_URL`, or the pinned
  crates.io archive. Restricted CI should mirror the crate and set
  `PYAPP_SOURCE_ARCHIVE` or `PYAPP_SOURCE_URL`.
- For the host-native macOS arm64 launcher, this command is validated from
  the repo root after the PyApp source checkout exists:
  `npm run build:runtime-binary -- --preserve-package-runtime-bin
  --extra-index-url=https://pypi.org/simple --allow-public-downloads`.
- Use a Rust toolchain that can actually build the requested target. Homebrew
  Rust on macOS is not enough for `aarch64-unknown-linux-gnu`; use rustup with
  target stdlib plus a linker/sysroot, a native target runner, or Docker.
- For Linux arm64 from a Mac workflow, Docker with `--platform linux/arm64` and
  `rust:1-bookworm` is validated. The container must have Node available to run
  `scripts/build-runtime-pyapp.mjs`, `PATH` must include
  `/usr/local/cargo/bin`, and it should receive the same prepared PyApp source
  path or source archive. Build with `--skip-package-copy`, then stage the
  resulting launcher from the host with `scripts/build-runtime-pyapp.mjs
  --input-binary <linux-arm64-binary> --platform linux --arch arm64
  --preserve-package-runtime-bin`.
- For Linux arm64 runtime validation, an `ubuntu:24.04` arm64 container with
  Node `22.16.0` is validated for package install plus cold
  `runtime start/status/stop`.
- Cache Cargo registry/git/target directories; cold PyApp source builds are
  slow enough to matter in CI.
- Host or verify managed prereqs before first-run validation: Python
  inventory archives and uv inventory archives for every target.
- Keep `PYAPP_PIP_EXTRA_ARGS` pointed at the configured primary index
  (`PYPI_INDEX_URL`, default `https://pypi.org/simple`) first and the optional
  fallback (`CAIRNLY_PYPI_EXTRA_INDEX_URL`) second. For firewalled validation,
  point both at managed indexes. If the
  managed index path cannot resolve the pinned set, promote the missing wheels
  rather than adding PyPI/GitHub fallbacks to the user-machine install path.
- `shfmt-py` is platform-tagged and pinned by direct wheel URLs in
  `tool.uv.sources`. The wheel host must carry the `4.0.0` wheels for
  `manylinux2014_x86_64`, `manylinux2014_aarch64`, `macosx_10_9_x86_64`,
  `macosx_11_0_arm64`, and `win_amd64`. `win32-arm64` is not part of the
  Desktop/runtime executable matrix in this phase.
- `cairnly-ripgrep` is pinned the same way, for the same five targets. Its wheels
  hold the official BurntSushi/ripgrep release binaries (static musl builds on
  Linux) and are built, checksum-verified, by
  `scripts/build-ripgrep-wheels.py`; the wheel host must carry its `15.2.0`
  wheels.
- Add `npm run release:verify-runtime-wheels` to CI before no-public PyApp
  validation. It runs `uv pip compile --only-binary :all:` for the
  supported target matrix against `PYPI_INDEX_URL` plus
  `CAIRNLY_PYPI_EXTRA_INDEX_URL`, using
  `cairnly-local-runtime==<VERSION>` plus the generated runtime constraints.
- Run package-level gates: release tests, workspace builds, `npm pack`, local
  install of `cairnly-cli-beta` plus `cairnly-runtime-bindings`, resolver checks, and a
  cold first-run runtime probe per target.

Latest local validation from rebuilt managed-prereq PyApp launchers:

- macOS arm64 CLI cold start from packed `cairnly-runtime-bindings` and
  `cairnly-cli-beta`: runtime healthy in `79s`, then stopped cleanly.
- Ubuntu 24.04 arm64 Docker CLI cold start from the same tarballs: runtime
  healthy in `108s`, then stopped cleanly.

## SSH Contract

For SSH, `runtime-bindings` must be able to:

1. Probe remote OS and architecture.
2. Resolve the remote platform key to a channel/version-specific artifact.
3. Pick a local packaged artifact or download the matching artifact from a known
   mirror.
4. Upload it to a channel/version-specific runtime home on the remote machine.
5. Run first-time setup without public network access from the remote machine.
6. Start the daemon and return the same `remote-up` readiness payload.

POSIX remotes are provisioned this way today: `desktop/src/main/ssh/bootstrap.ts`
detects the remote platform and asks `cairnly-runtime-bindings/node` to resolve the
launcher. The packaged manifest supplies the host launcher and points to the
canonical full-platform manifest; non-host launchers are verified and cached
locally with that canonical manifest before being streamed over SSH stdin.
The remote verifies the sha256, warms via `warmPackagedRuntimeAssets`, and
flips the remote `current-version` pointer. The legacy
`remote-posix-install.sh` uv installer has been removed. Windows OpenSSH needs
a separate PowerShell path because the launcher, path separators, and
process-detach behavior differ.

The remote runtime root follows the same variant-owned layout as local:
`~/.cairnly/runtime`, `~/.cairnly-beta/runtime`, or `~/.cairnly-dev/runtime`. The launcher
also exports the corresponding `CAIRNLY_HOME`, `CAIRNLY_DATA_DIR`, `CAIRNLY_RUNTIME_HOME`,
and `CAIRNLY_LOG_DIR` values so daemon state, scoped data, and logs resolve through
the same path contract on local and SSH machines. The remote artifact, PyApp
environment, config, and variant manifest use the same version/platform paths
as local under `runtime/versions/<version>/`; SSH adds a single atomic
`current-runtime` pointer for publishing the active version and platform.
Those paths come from the same host-neutral layout helper exported by
`cairnly-runtime-bindings/node`; the desktop SSH layer only applies remote POSIX
joining and owns transport and activation commands.

For VS Code-like SSH behavior, the user-facing flow should be:

1. "Installing runtime server" on the first connection to a target/version.
2. Reuse the installed remote runtime on subsequent connections.
3. Reinstall only when the runtime-bindings package requires a newer runtime or
   the installed artifact fails health/version checks.
4. Keep remote runtime state under a deterministic per-user, per-channel home so
   Desktop, CLI, and VS Code do not trample each other unintentionally.

The SSH validation matrix is separate from the local matrix:

| Client host | Remote target | Required proof |
| --- | --- | --- |
| macOS | Linux x64 | Upload, install, `serve --print-port-and-detach`, `status --json`, `/health`. |
| macOS | Linux arm64 | Same proof, with ARM artifact selection. |
| macOS | Windows x64 | PowerShell install, Windows daemon detach, `status --json`, `/health`. |
| Windows | Linux x64 | Client-side path handling and SSH upload from Windows. |
| Linux | Linux x64 | Local/remote parity for CLI and VS Code extension host. |

## Code Signing and Notarization

A separate Developer-ID notarization pipeline for the six launchers is **not**
required by the current distribution model. The requirement is driven entirely
by how each OS encounters the binary, and the npm/VSIX/app-bundle channels avoid
the triggers.

macOS:

- arm64 Mach-O must be signed *at all* to execute, but cargo's native build
  ad-hoc (linker) signs it automatically — no Developer ID needed to run.
- Notarization / Developer-ID signing is required only when a binary is
  quarantined (browser download, `com.apple.quarantine`) or lives inside a
  notarized app bundle.
  - CLI and VS Code ship the launcher via npm / VSIX; that extraction does not
    set quarantine, so the launcher runs with just the ad-hoc signature.
  - Desktop: a launcher bundled in the `.app` is re-signed and notarized as part
    of the existing app signing (electron-builder signs nested Mach-O), so its
    as-built signature state does not matter. A launcher downloaded at runtime by
    the app is not quarantined either.

Windows: SmartScreen / Authenticode only gate binaries carrying Mark-of-the-Web
(browser downloads). npm/VSIX-delivered launchers and a `.exe` inside an
already-signed installer do not get MOTW, so per-launcher Authenticode is not
needed for these channels.

Linux: no execution-time signing concept. N/A.

Observed `codesign` state of the built binaries (built on `darwin-arm64`):

| Target | Type | Signature |
| --- | --- | --- |
| `darwin-arm64` | Mach-O arm64 | `adhoc, linker-signed` — valid on disk, satisfies its Designated Requirement, runs on Apple Silicon. |
| `darwin-x64` | Mach-O x86_64 | "not signed at all" — cross-built x86_64 is not auto-signed, but x86_64 does not require a signature to run (native on Intel, under Rosetta on Apple Silicon). |
| `linux-x64` / `linux-arm64` | ELF | N/A. |
| `win32-x64` | PE32+ | N/A. |

Guardrails instead of a notarization pipeline:

- Keep Apple targets on native `cargo build` (ad-hoc signs arm64); `needsZig`
  already routes apple targets away from zigbuild, whose linker may not sign.
- Optionally ad-hoc sign `darwin-x64` (`codesign -s - <bin>`) for consistency;
  not required for execution.
- When Desktop bundles the launcher, rely on the app's existing
  codesign + notarize to cover the nested binary and verify nested-Mach-O signing
  is enabled (electron-builder default).

Real Developer-ID signing + notarization (macOS) and Authenticode (Windows)
become required only if a browser/direct-download distribution of the standalone
launchers is added later, or for an SSH target that gatekeeps uploaded binaries.

## Decision Gates

PyApp is a good fit only if it beats the existing uv bootstrap on these points:

- fewer client-owned bootstrap branches,
- observable first-run progress,
- no public-network dependency in mirrored/offline mode,
- reliable daemon detach on macOS, Linux, and Windows,
- clear per-platform artifact matrix for CI,
- target-platform selection for SSH instead of client-platform selection,
- better SSH ergonomics than side-loading a shell script that installs uv first.

Current verdict: the dependency-distribution blocker is removed in the build
model. The `darwin-arm64` launcher has been built at about 79 MiB and validated
from empty install/cache directories with outbound HTTP(S) forced to an
unreachable proxy: `--version`, `serve`, `/health`, `status`, `stop`, imports,
self restore, and fail-closed behavior before safe-shell installation succeeded
without a uv cache. Native/cross CI must apply the same cold offline smoke to
Linux, Windows, and Intel macOS before the release matrix is considered
complete.
