# Reference — package dev (build + install)

Detail behind [SKILL.md](SKILL.md). Verified against the repo's actual code
(2026-09-14).

## Why the variant must be branch-specific

| Template | appId | appName | dataDir |
| --- | --- | --- | --- |
| `variant.dev.json` | `com.cairnly.dev` | `Cairnly Dev` | `cairnly-dev` |
| `variant.beta.json` | `com.cairnly.beta` | `CairnlyBeta` | `cairnly-beta` |
| `variant.prod.json` | `com.cairnly` | `Cairnly` | `cairnly` |

All three are **shared identities**. Installing a package built from one
without a suffix collides with whatever else uses that identity — for the dev
template, every other worktree's dev build; for beta, the developer's real Cairnly
Beta install (same data dir, updater identity, and app name).

The script suffixes appId, appName, dataDir, runtimeCommand, and cliCommand
with the branch slug, giving e.g. `com.cairnly.dev.<slug>` / `Cairnly Dev <slug>` /
`cairnly-dev-<slug>`. Suffix resolution: `--slug`, else the sanitized branch name
(`A-Z/.` flattened, non-alphanumerics dropped, 24 chars), else `local`.

## No `dev` channel in the release CLI

`normalizeReleaseChannel` (`scripts/resolve-release-versions.mjs`) maps only
`stable|latest → stable` and `beta → beta`, and throws otherwise:

```
throw new Error(`Unsupported release channel: ${value}. Expected stable or beta.`);
```

So `release-cli generate --channel=dev` is impossible, and its normal job —
writing the five `variant.json` siblings from
`variant.{prod,beta}.json` (`copyVariantTargets` in `scripts/release.mjs`) —
cannot produce a dev manifest. The script writes them itself.

## How a packaged app resolves its identity

`runtime-bindings/src/node-runtime/variant.ts`, in order:

1. `CAIRNLY_VARIANT_FILE` (explicit override; used during builds).
2. **Bundled `variant.json`** next to the module — `dist/../variant.json` and
   `dist/../../variant.json`. *This is checked before the env-name fallback
   specifically so an ambient `CAIRNLY_VARIANT` on the end user's machine cannot
   override the channel baked into a build.*
3. `CAIRNLY_VARIANT` env name.
4. Prod defaults.

Because step 2 wins over step 3, env vars alone are **not** enough for an
installed app: without the bundled file it would resolve the prod fallback
(`Cairnly` / `com.cairnly` / `cairnly`). Verified empirically — with a sibling present,
both an empty environment and `CAIRNLY_VARIANT=prod` resolve to the sibling:

```
A no env            -> Cairnly Dev siblingwins|cairnly-dev-siblingwins
B CAIRNLY_VARIANT=prod  -> Cairnly Dev siblingwins|cairnly-dev-siblingwins
```

The siblings are gitignored. The script deletes the ones it created on exit —
a stale sibling would shadow a later run for a different variant.

## Where an installed build keeps its data

| Data | Resolution | Consequence |
| --- | --- | --- |
| Runtime home | `cairnlyHomeRoot()` = `CAIRNLY_HOME` ?? `homedir()/.${dataDir}` | `~/.cairnly-dev-<slug>/` |
| Electron `userData` | `join(app.getPath('appData'), appName)`, then `app.setPath('userData', …)` | OS appData dir |

Neither is reachable from the skill:

- The runtime home moves only via `CAIRNLY_HOME` / `CAIRNLY_DATA_DIR` /
  `CAIRNLY_RUNTIME_HOME` / `CAIRNLY_LOG_DIR`. `desktop-dev-stack` pins `CAIRNLY_HOME` into
  the repo for the **dev stack** because it launches both processes from a
  shell; an installed app has no such launch, and a Finder/Dock launch inherits
  no environment at all.
- Electron's path is hardcoded in `desktop/src/main/app/identity.ts` and
  `app.setPath('userData', …)` overrides Electron's `--user-data-dir` switch.
  The variant manifest schema (`variantManifestPatchSchema`) has no field for
  it — it is `.passthrough()`, so adding one is additive, but honoring it needs
  a product change in `identity.ts` (and `cairnlyHomeRoot` for parity).

Doing so would need a desktop rebuild plus a test; it is deliberately out of
scope for this skill.

## Update feed

`resolvePublishConfig(channel)` returns the first configured release
publisher. `electron-builder.config.cjs` fills missing env from `infra.env` —
so the script **blanks** the publisher variables to force `null`, and passes
`--publish=never`. That stops any upload.

**It does not remove the update feed.** `afterPack()` calls
`writeMarketplaceUpdateConfig(context)` unconditionally, which writes
`Contents/Resources/app-update.yml` built from `marketplaceUpdateConfig(channel)`
→ `marketplaceFeedUrl(channel)`, where `track = channel === 'beta' ? 'beta' : 'stable'`.
A dev build's channel is `latest`, so it gets the **stable** track:

```
provider: generic
url: "<gateway-url>/v1/store/desktop-updates/stable"
channel: "latest"
```

Verified on a real build of this repo: that file is present and points at
`/stable`. At runtime `configuredElectronUpdateChannel()` reads the packaged
`app-update.yml` channel first, so the app follows it. Because a branch build is
versioned well below published stable (built `26.703.0-beta.…` vs published
stable `26.911.6`), the update check legitimately reports an update and offers
the released **stable** Cairnly. `autoUpdater.autoDownload = false` and
`autoInstallOnAppQuit = false`, so nothing installs unless the user accepts —
the prompt must be dismissed. Contrast a beta build, whose variant channel is
`beta`, giving the `/beta` feed.

## Artifact layout

`directories.output: 'release'`, so artifacts land in
`apps/desktop/release/` (**not** `dist/`), with unpacked app dirs the
installer step copies from:

```
release/
├── mac-arm64/<appName>.app      # macOS unpacked (preferred when host is arm64)
├── mac/<appName>.app            # macOS unpacked (x64)
├── <appName>-<version>-arm64.dmg / -mac.zip
├── win-unpacked/ + *Setup*.exe  # Windows NSIS
├── linux-unpacked/ + *.AppImage + *.deb
└── builder-debug.yml
```

Install targets: `.app` → `--install-dir` or `/Applications`; NSIS → `/S`
(silent, `/D=` last and unquoted); Linux → AppImage copied to
`--install-dir` or `~/Applications` (a `.deb` needs root, so it is reported
rather than installed).

The script prints the installed bundle's `CFBundleName`/`CFBundleIdentifier`
and the expected appId — the check that catches a prod-fallback collision. A
prior build of this repo, for example, produced
`com.cairnly.beta.chore-dev-stack-skill.desktop`, i.e. `appId` + `.desktop`.

## Build prerequisites that fail confusingly

Three failures cost real time when producing a dev build; all three are handled
by the script, and are worth knowing if you build by hand.

1. **`build-runtime-pyapp.mjs` never ran.** Its entrypoint guard compared
   `import.meta.url === \`file://${process.argv[1]}\``, but `import.meta.url`
   percent-encodes spaces, so the comparison failed and `main()` was skipped —
   `ppnpm run build:runtime-binary` exited **0 with no output and no manifest**.
   This bites any worktree whose path contains a space (e.g.
   `.../cairnly · Create a branch ...`). Fixed by comparing against
   `pathToFileURL(process.argv[1]).href`.
2. **Runtime wheel missing.** `build-runtime-binary` alone errors with *"A
   cairnly-local-runtime project wheel is required. Run build:runtime first"* —
   `pnpm run build:runtime` (`uv build --wheel --out-dir ../../artifacts`) must run
   first. The skill chains both; CI does the same in
   `scripts/ci-desktop-artifacts.mjs`.
3. **Multi-arch packaging needs one runtime binary per arch.** electron-builder
   defaults to `CAIRNLY_MAC_ARCH=arm64,x64` (and linux `x64,arm64`), and
   `afterPack()` requires a binary for every arch it packs:
   *"runtime-bin manifest has no entry for darwin-x64; cannot bundle runtime
   binary"*. A local build stages only the host arch (the other cross-compiles
   through zig), so the script pins `CAIRNLY_{MAC,WIN,LINUX}_ARCH` to a single arch —
   Windows to `x64`, since ARM64 is intentionally not built. Widen it manually
   after staging the other binary if you need a universal build.
