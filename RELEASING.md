# Releasing The Cairnly Desktop Stack

The release tooling in this directory builds and verifies every client from one
checkout. It does not upload anything: distribution (package registries, file
hosting, update feeds) is left to whoever operates a deployment.

What a build produces:

- `desktop/release/`: Desktop installers and Electron update metadata from
  `electron-builder`.
- `runtime-bindings`, `cli` and `vscode` packages (npm tarballs / `.vsix`).
- `cairnly-local-runtime` and `cairnly-sdk` wheels, plus the PyApp runtime launchers
  staged into `runtime-bindings/runtime-bin`.

Beta CLI builds use a separate npm package name (`cairnly-cli-beta`, binary
`cairnly-beta`) so stable and beta binaries can live on the same PATH.

## Compatibility note for the Runtime stability release

Include the [older Beta history repair note](./docs/flows/desktop-runtime/legacy-beta-history-repair.md)
when releasing the Runtime stability fixes. Tail quarantine prevents new torn
writes from becoming interior corruption; it does not rewrite already affected
transcripts. A chat rejected by rebuild with `invalid_segment` may need a
targeted repair of a preserved copy. Keep Runtime and SDK on the matching
release.

## Build cycle

From the repo root:

1. Check what would be built and clear stale generated files when switching
   channels:

```sh
make status CHANNEL=stable
make clean-generated
```

2. Build, verify and run the channel-isolation gate:

```sh
node scripts/release-cli.mjs build --channel=stable
node scripts/release-cli.mjs verify --channel=stable
node scripts/release-cli.mjs isolation-check --channel=stable
```

For beta, use `--channel=beta`. `isolation-check` validates version/channel
alignment, desktop metadata, wheels, npm package identity, constraints and the
generated variant manifests. Run it before you hand artifacts to any
distribution channel.

The npm script equivalents are:

```sh
npm run release:build
npm run release:verify
npm run release:isolation-check
npm run release:build:no-desktop
npm run release:verify:no-desktop
```

`--only=<unit>[,<unit>]` and `--except=<unit>[,<unit>]` scope a build or verify
to some of `runtime-bindings`, `cli`, `runtime`, `sdk`, `vscode` and `desktop`.

Release channels are `stable` and `beta`. Stable maps to Electron's `latest`
metadata feed.

## Versions

`version` resolves the next version from the calendar, the channel and the
checked-in `VERSION`:

```sh
node scripts/release-cli.mjs version --channel=beta
node scripts/release-cli.mjs version --channel=stable --hotfix
node scripts/release-cli.mjs version --channel=beta --release-date=2026-05-13
npm run release:version:stable
npm run release:version:beta
npm run release:version:hotfix
```

Stable releases are scheduled for Friday. Beta releases always target the next
scheduled release day: a beta cut on Wednesday, May 13, 2026 resolves to
`26.515.0-beta.1`; a beta cut on Friday, May 15, 2026 resolves to
`26.522.0-beta.1`. Repeated cuts for the same target day increment the beta
number (`26.515.0-beta.2`, `26.515.0-beta.3`, ...).

Versions use `YY.MDD.H`. Normal releases use patch `0`, so May 15, 2026 is
`26.515.0`. Hotfixes use patches `1` through `99`, so the first hotfix for May
13, 2026 is `26.513.1`. This keeps later dates ordered above earlier hotfixes,
so May 26 (`26.526.0`) is newer than the May 13 hotfixes, and keeps a May 11
stable release (`26.511.0`) distinct from the first hotfix on May 1
(`26.501.1`).

If you apply a version first and then run the remaining stages by hand, use
`build --no-apply-version` so the beta number is not regenerated:

```sh
node scripts/release-cli.mjs version --channel=beta --apply
node scripts/release-cli.mjs sanity --channel=beta
node scripts/release-cli.mjs generate --channel=beta
node scripts/release-cli.mjs build --channel=beta --no-apply-version
node scripts/release-cli.mjs verify --channel=beta
node scripts/release-cli.mjs isolation-check --channel=beta
```

Python package metadata and constraints use the PEP 440 spelling, so the
matching Python beta is pinned as `26.515.0b1`.

Beta is a separate runtime/app variant, not just a different updater feed. A
stable build generates the `prod` manifest (`Cairnly`, `com.cairnly`, `~/.cairnly`,
`~/.cairnly-runtime`, `latest`). A beta build generates the `beta` manifest
(`CairnlyBeta`, `com.cairnly.beta`, `~/.cairnly-beta`, `~/.cairnly-runtime-beta`, `beta`).
That manifest is copied into runtime-bindings, CLI, VS Code and the Python
runtime before build, so beta clients install and use the beta runtime and do
not share the stable data directory.

`verify` is strict about the desktop output. It scans `desktop/release` and
fails if a distributable artifact belongs to another version or the opposite
updater channel, if the current-version installer is missing, if channel
updater metadata is missing, if a DMG/ZIP lacks its `.blockmap`, or if a
`.blockmap` has no parent artifact. Re-run the build or clean
`desktop/release` before retrying.

For macOS, `latest-mac.yml`/`beta-mac.yml` remains the ARM64 feed. Each Intel
build is snapshotted separately as `latest-mac-x86.yml`/`beta-mac-x86.yml`. An
x64-only build also removes electron-builder's standard Mac metadata output so
it cannot replace the ARM64 feed accidentally.

The CLI runs sanity checks before `build`: command availability,
version/channel alignment, baked runtime environment validation and
`git diff --check`. It also regenerates variant manifests and runtime bootstrap
assets before packaging.

## Environment

The repo-root `infra.env` is the local source of truth. The release script
loads it without overriding explicit shell/CI variables and redacts secret
values in command output.

Service endpoints default to a local stack and are overridden by environment
variables:

| Variable | Default |
|---|---|
| `RUNTIME_API_GATEWAY_URL` / `CAIRNLY_API_GATEWAY_URL` | `http://localhost:8000` |
| `RUNTIME_REGISTRY_URL` / `CAIRNLY_REGISTRY_URL` | `http://localhost:8001` |
| `WEB_CLIENT_URL` / `CAIRNLY_WEB_CLIENT_URL` | `http://localhost:3000` |

The dev variant (`CAIRNLY_VARIANT=dev`) reads the `CAIRNLY_DEV_` prefixed forms
instead (`CAIRNLY_DEV_API_GATEWAY_URL`, ...).

Python package indexes:

| Variable | Purpose | Default |
|---|---|---|
| `PYPI_INDEX_URL` / `CAIRNLY_PYPI_INDEX_URL` | Primary index for runtime builds and wheel verification | `https://pypi.org/simple` |
| `CAIRNLY_PYPI_EXTRA_INDEX_URL` / `PYPI_EXTRA_INDEX_URL` / `UV_EXTRA_INDEX_URL` | Lowest-priority fallback index | unset |
| `CAIRNLY_RUNTIME_PYPI_INDEX_URL` | Index baked into runtime-bindings for first-run installs | unset (runtime default) |
| `ARTIFACT_BASE_URL` | Base URL baked into clients for managed binary downloads | unset |
| `CAIRNLY_RUNTIME_BINARY_BASE_URL` | When set, adds download URLs to the runtime-binary manifest | unset |

Electron download mirrors are only set when `CAIRNLY_ELECTRON_MIRROR` /
`CAIRNLY_ELECTRON_BUILDER_BINARIES_MIRROR` are present; otherwise electron-builder
uses its own defaults.

macOS/Windows signing uses the standard electron-builder variables.
`SKIP_NOTARIZE=1` skips Apple notarization for local testing only.

Packaged desktop clients and the runtime wheel embed the runtime edge-service
URLs above plus `WEB_CLIENT_BFF_URL`, and the sign-in project from
`RUNTIME_SUPABASE_URL` and `RUNTIME_SUPABASE_ANON_KEY` (aliases `SUPABASE_URL`
/ `SUPABASE_ANON_KEY`). The runtime wheel also embeds `CAIRNLY_MESH_SECRET`. The
Supabase values have no default: a build without them fails the baked-env check
unless `CAIRNLY_ALLOW_DEFAULT_RELEASE_ENV=1` is set, and a runtime built without
them cannot sign anyone in.

The Supabase anon key is a public client key and ships in every artifact, like
the mesh secret, which is extractable from shipped artifacts and is not a
confidentiality boundary. Never set the service-role key as either variable.

Packaged desktop clients no longer embed an encrypted secret-bundle pointer
(`CAIRNLY_DESKTOP_SECRETS_KEY` is ignored); it only carried the private update
feed's token. Runtime bootstrap must not pass `CAIRNLY_PUBLIC_SECRETS_*` to the
runtime process.

## Distributing builds

Nothing in `scripts/` uploads artifacts. `release.mjs` runs electron-builder
with `--publish never`.

Packaged apps update from GitHub Releases. `apps/desktop/electron-builder.config.cjs`
always configures the `github` publish provider (electron-builder only writes
`latest*.yml` updater metadata when one is set) and writes the matching
`app-update.yml` into the package:

| Variable | Default | Meaning |
| --- | --- | --- |
| `CAIRNLY_UPDATE_GITHUB_OWNER` | `OWNER` (placeholder) | Repository owner. Set it before shipping. |
| `CAIRNLY_UPDATE_GITHUB_REPO` | `cairnly` | Stable channel repository. |
| `CAIRNLY_UPDATE_GITHUB_REPO_BETA` | `<repo>-beta` | Beta channel repository. |
| `CAIRNLY_UPDATE_GITHUB_REPO_NIGHTLY` | `<repo>-nightly` | Nightly channel repository. |

`CAIRNLY_GITHUB_RELEASE_OWNER` and `CAIRNLY_GITHUB_RELEASE_REPO` are accepted as older
spellings. Each channel is a separate app (Cairnly, CairnlyBeta, Cairnly Nightly), so each
has its own repository: within one repository electron-updater would offer a
beta install the stable `Cairnly` bundle. Stable and nightly publish ordinary
releases; beta publishes prereleases. On macOS the GitHub feed's
`<channel>-mac.yml` lists both the arm64 and the x64 files.

To upload, set `GH_TOKEN` and run electron-builder from `apps/desktop/`:

```sh
npx electron-builder --config electron-builder.config.cjs --publish always
```

The Cairnly Cloud gateway feed (`<gateway>/v1/store/desktop-updates/<track>`) is
opt-in: set `DESKTOP_UPDATE_GATEWAY_URL`. Intel Mac packages then add
`?arch=x64`, so the gateway can answer `latest-mac.yml` requests with
`latest-mac-x86.yml`.

## Shared JS Package Rule

`cairnly-runtime-bindings` is shared by Desktop, CLI and VS Code. Any change to it
requires rebuilding every client:

```text
runtime-bindings npm package
CLI npm package
Desktop installer/update metadata
VS Code VSIX
```

The CLI and VS Code extension bundle the shared JS code at build time.

## Runtime binaries

Release builds stage the packaged Python runtime into
`runtime-bindings/runtime-bin` with `npm run build:runtime-binary`.
`scripts/release.mjs` builds the full target matrix (`darwin-arm64`,
`darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`) into the shared
`runtime-bin`, then asserts the merged `manifest.json` lists every target with
its launcher present. Scope it with
`CAIRNLY_RUNTIME_BINARY_PLATFORMS=linux-x64,linux-arm64`.

The matrix is produced from a single macOS host via `cargo-zigbuild`: Apple
targets link natively and Linux/Windows are cross-linked through zig. Install
the toolchain once with `make runtime-binary-toolchain`. Set
`PYAPP_SOURCE_DIR`, or let `scripts/build-runtime-pyapp.mjs` fetch the pinned
PyApp crate from crates.io into `.generated/runtime-pyapp/pyapp-source`. Cache
the Cargo registry and `.generated/runtime-pyapp/pyapp-source/target` to keep
cross builds fast. See [docs/runtime-pyapp.md](docs/runtime-pyapp.md).

The launcher embeds the configured primary index and, when set, the fallback
index. Release builds the `cairnly-local-runtime` wheel first; it vendors the
matching `cairnly_sdk/` package, and the launcher embeds that wheel, so first run
resolves only third-party dependencies. Pinned direct wheels such as
`shfmt-py` and `cairnly-ripgrep` come from `tool.uv.sources`;
`scripts/build-ripgrep-wheels.py` builds the ripgrep wheels from the official
release binaries. Windows ARM64 is not supported.

To check that every pinned runtime dependency has a wheel for every target, run:

```sh
npm run release:verify-runtime-wheels
```

It resolves `cairnly-local-runtime==<VERSION>` plus the pinned constraints with
`uv pip compile --only-binary :all:` for each target. A failure names the
platform wheel that is missing from the configured indexes.

## Updates

Desktop updates are owned by Electron:

```text
electron-builder creates installer + channel metadata -> operator hosts the verified set -> gateway resolves the active build -> electron-updater checks the packaged channel -> user accepts restart -> quitAndInstall
```

Stable clients read `latest` metadata; beta clients read `beta`. The packaged
app reads the generated `app-update.yml` channel before falling back to the
bundled variant manifest, so updates stay on the channel that produced the
installer.

Runtime updates are client-bootstrap driven. Desktop/CLI/VS Code verify the
runtime launcher/version and run the shared bootstrap when the runtime is
missing or incompatible.

Runtime installs use the variant in the path and launcher name: stable uses
`cairnly-local-runtime` under the stable runtime home, beta uses
`cairnly-local-runtime-beta` under the beta runtime home. Installs are constrained
by the generated `runtime-constraints.txt`, which must not include `cairnly-sdk`.
Because FastMCP 3.3 split the importable package into `fastmcp-slim`, the
minimal and full constraints must pin `fastmcp>=3.3` and `fastmcp-slim` at the
same version. Builds fail before packaging if this breaks. Constraints resolve
with `UV_NO_CONFIG=1`, so `[tool.uv]` settings in the repository's own
`pyproject.toml` never reach the runtime's dependency set.

### Channel isolation invariants

Every beta-owned artifact must land at a path/name distinct from its stable
sibling, so a stable install cannot resolve to a beta artifact on its next
update poll. These are pinned by `scripts/tests/release.test.mjs`:

| Vector | Stable | Beta | What keeps stable from resolving to beta |
|---|---|---|---|
| Desktop auto-updater metadata | ARM64 `latest-mac.yml`; Intel `latest-mac-x86.yml`; other `latest*.yml` | ARM64 `beta-mac.yml`; Intel `beta-mac-x86.yml`; other `beta*.yml` | each Mac architecture is snapshotted separately; Intel apps opt into the x86 feed |
| `autoUpdater.allowPrerelease` | `false` | `true` | second line of defense if a beta `latest.yml` leaked onto the feed |
| npm package name | `cairnly-cli` | `cairnly-cli-beta` | beta is a separate package |
| PyPI `cairnly-local-runtime` version | `<stable>` (e.g. `26.515.0`) | `<base>b<N>` (e.g. `26.515.0b1`) | bootstrap pins exact `==<version>`; the PEP 440 prerelease form keeps resolvers from auto-promoting |
| `cairnly-sdk` | vendored into the runtime wheel | vendored into the runtime wheel | PyApp embeds the exact runtime wheel |
| Bundled `runtime-constraints.txt` | pinned stable | pinned beta | `extraResources` per build |
| Runtime variant (inside wheel/PyApp) | `prod` | `beta` | `CAIRNLY_VARIANT_FILE` selects the manifest at wheel-build time; packaged startup ignores ambient variant env |

The load-bearing pieces:

- **The runtime wheel must vendor `cairnly_sdk/`**, and runtime install
  dependencies must not include `cairnly-sdk`.
- **`uv tool install` always passes an exact package pin**
  (`cairnly-local-runtime==<version>`). Neither the Node bootstrap nor the SSH
  installer may add `--prerelease=allow` / `--pre`.
- **The packaged runtime variant is immutable after the wheel build.**
  Packaged launchers strip ambient `CAIRNLY_VARIANT_FILE` and `CAIRNLY_VARIANT`.
- **`ELECTRON_GENERATE_ALL_CHANNELS=0` is forced** in `releaseEnv` so a beta
  build never emits `latest.yml`.
- **`verify()` rejects generated cross-channel metadata** after build.

A beta build is safe to give to existing stable users only if all of these
hold. If any test under "Channel-isolation invariants" or "Reliability tests
for the release process" in `scripts/tests/release.test.mjs` fails, do not
ship the beta.

### Cycle helpers

```sh
make status                          # next-release dry-run
make clean-generated                 # wipe gitignored generated files
make tag TAG_PUSH=1                  # create + push v<VERSION>
make notes SINCE=v<previous>         # markdown changelog
make isolation-check CHANNEL=stable  # local channel-isolation gate
```

`status` warns when the working tree was generated for a different channel
than the one you ask about; pair it with `clean-generated` before switching.

## Compatibility And Data

Every client sends name, version and variant metadata to the runtime. V1
requires an exact version and a matching variant. HTTP and Socket.IO both
return structured incompatibility errors that clients can display.

The runtime data directory stores `minimum_runtime_version`. After startup
migrations succeed, the runtime writes the current version as the minimum.
Older runtimes serve structured unhealthy status and refuse normal API work.

See [docs/installer-architecture.md](docs/installer-architecture.md) for the
architecture and troubleshooting notes.
