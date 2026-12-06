---
name: package-dev
description: Build and install a dev-channel package of the current branch on the developer's own machine — branch-specific identity so it coexists with real Cairnly installs, unsigned, with the updater feed disabled and install + cleanup handled automatically. Use when asked to build the dev build locally, package and install this branch, produce an installable build for testing, try the packaged app, or relieve CI pressure from ad-hoc package requests.
---

# Package dev locally (branch-specific, build + install)

Builds the desktop app from the **current branch** as a **dev-channel** package
on this machine and **installs it**, in one command. Three guarantees:

1. **Branch-specific variant, always.** The stock dev identity
   (`com.cairnly.dev` / `Cairnly Dev` / `cairnly-dev`) is shared by every worktree, and the
   beta one by the developer's real Cairnly Beta install — installing either
   unsuffixed collides. The script generates
   `.generated/variant.dev-<slug>.json` (slug from the branch).
2. **Dev channel, not beta.** A `variant: dev` build. Note the packaged app
   **requires** the bundled branch runtime binary — there is no "download a
   runtime at first launch" path for a packaged build — so the script builds it
   (the slow step) unless it is already present.
3. **Unsigned local build.** `RELEASE_SIGNING_REQUIRED=0`,
   `CSC_IDENTITY_AUTO_DISCOVERY=false`, plus
   `-c.mac.notarize=false -c.mac.identity=null` on the CLI — no cert needed;
   Gatekeeper requires right-click → Open on first launch. `SKIP_NOTARIZE=1` is
   exported too, but the builder config never consults it (see *Known
   behaviors*): notarization is switched off by the CLI overrides.

## Quick start

```bash
./.cairnly/skills/package-dev/scripts/build-install-dev.sh            # build + install
./.cairnly/skills/package-dev/scripts/build-install-dev.sh --no-install    # build only
./.cairnly/skills/package-dev/scripts/build-install-dev.sh --no-runtime-build  # reused runtime-bin/
```

Run it in the background from an agent session — the runtime binary build plus
packaging exceeds foreground shell limits (~minutes on this machine). Install
target defaults: `/Applications` (macOS), silent NSIS install (Windows),
`~/Applications` (Linux AppImage). Override with `--install-dir DIR`.

## Why the runtime binary is not optional

`workspace-manager.ts` passes `packagedRuntimeRequired: app.isPackaged`, so a
packaged app resolves its runtime from the bundled
`runtime-bin/<platform>-<arch>/<runtimeCommand>` and fails at startup with
*"Packaged runtime binary is missing … Reinstall Cairnly Desktop to restore the
packaged runtime."* Build-time, `copyHostRuntimeBinary()` only enforces this
when `CAIRNLY_DESKTOP_REQUIRE_RUNTIME_BIN=1` (CI sets it) — locally it silently
skips bundling, producing an app that cannot start. The script therefore checks
`runtime-bin/manifest.json` itself and builds it when absent, in the same two
steps as CI: `build:runtime` (uv wheel) then `build:runtime-binary` (pyapp).
Running only the latter fails with *"A cairnly-local-runtime project wheel is
required. Run build:runtime first."*

## Prerequisites

- `ppnpm install` done (packaging downloads its own
  Electron, so the dev binary is not needed here).
  **Re-run after every rebase onto master** (a stale `node_modules` becomes
  `Unresolved renderer import: "<pkg>" ... Build failed`). `pnpm install` also
  deletes the `ws` shims — restore via `desktop-dev-stack` (`up`/`doctor`).
- Disk: build plus artifacts are gigabytes-scale.
- `/Applications` installs need no sudo; a Linux `.deb` needs root.
- The bundled runtime binary is built by the script when absent (see above) —
  that is the long pole, so budget minutes.

## What the script does

Derives `<slug>` from the branch → generates the branch dev variant from
`variant.dev.json` (identity fields suffixed) → writes the packaged-app variant
siblings itself (see *No dev channel*) → blocks every publish path → builds the
branch runtime binary when `runtime-bin/` is absent → `pnpm run package:{platform}`
with the unsigned env → installs the result and prints data locations and
cleanup commands.

## No dev channel in the release CLI

`release-cli generate` accepts only `stable|beta`, so it cannot emit a dev
manifest. A packaged app resolves its identity from a **bundled**
`variant.json`, checked *before* any env var — so env alone would leave the app
on the **prod** fallback (`Cairnly` / `com.cairnly` / `cairnly`) and collide with the real
install. The script writes the five gitignored siblings from the branch
variant and deletes the ones it created on exit (a stale sibling would shadow a
later run). Details in [REFERENCE.md](REFERENCE.md).

## Where the installed app keeps its data

Slug-scoped, so builds coexist; **both live outside the repo**:

| Data | Location |
| --- | --- |
| Runtime (DB, auth store, logs) | `~/.cairnly-dev-<slug>/` |
| Electron `userData` | OS appData dir, e.g. `~/Library/Application Support/<appName>` |

Neither can be pointed at `.generated/` from the skill alone, and
a Finder/Dock launch inherits no environment — so an installed app always falls
back to `$HOME`. Why, and what a product change would need: [REFERENCE.md](REFERENCE.md).

## Known behaviors

- **Stop the dev stack before packaging** (`desktop-dev-stack` → `stop`):
  `electron-vite dev` and the production build both write `desktop/out/`.
- **Notarization must be disabled explicitly.** `electron-builder.config.cjs`
  fills missing env from `infra.env`, supplying `APPLE_API_*`, and
  electron-builder auto-notarizes whenever those are present — failing on
  unsigned binaries. The config never consults `SKIP_NOTARIZE`.
- **Publish is blocked; the updater feed is NOT.** Blanking the publish vars
  stops any upload, but `afterPack()` writes `Contents/Resources/app-update.yml`
  unconditionally, pointing at the **stable** track. A branch build is versioned
  below published stable, so the app **will** offer to replace itself with the
  released **stable** Cairnly. `autoDownload` is off — **dismiss the prompt**, never
  accept. Removing the feed needs a product change.
- **Coexistence**: installs as `Cairnly Dev <slug>` with its own Dock entry and
  data dir. Confirm after first launch that `~/.cairnly-dev-<slug>/` exists and
  `~/.cairnly-dev/` was NOT modified.
- **Cross-platform**: host platform is detected, or force with
  `--mac` / `--win` / `--linux`. The package is built for a **single**
  architecture — electron-builder's multi-arch default needs a runtime binary
  per arch, and a local build only stages the host one
  (*"runtime-bin manifest has no entry for darwin-x64"*). Set
  `CAIRNLY_MAC_ARCH`/`CAIRNLY_WIN_ARCH`/`CAIRNLY_LINUX_ARCH` explicitly to widen it.
- **Build-order traps** (all handled by the script; see
  [REFERENCE.md](REFERENCE.md)): the runtime wheel must be built before the
  pyapp launcher, and a spaced worktree path used to make the launcher build
  exit 0 doing nothing.

## Relationship to CI

The local escape hatch for "I just want to run the packaged app" — it does not
replace CI release builds (signing, notarization, publishing, channel
manifests). Never run `release:publish` from this workflow.
