# Release And Packaging

Use this flow for desktop/runtime releases, package publishing, release
variants, and generated runtime assets.

## Components

- `docs/releasing.md` is the release runbook.
- `config/` holds `VERSION`, the variant manifests, `infra.env`, `infra-urls.cjs`
  and the release prereq pins.
- `scripts/` contains release, version resolution, and packaging
  scripts.
- `packages/runtime-bindings/`, `apps/cli/`, and
  `apps/runtime/` publish shared runtime packages.
- Variant files under `apps/*/variant.json` are generated/release
  artifacts, not hand-authored docs.

## Flow

1. Choose the release channel and variant from the release runbook.
2. Build or package through the release scripts rather than ad hoc commands.
3. Verify generated package metadata, runtime bootstrap assets, and channel
   isolation before publishing.
4. Keep stable and beta package names/binaries isolated.
   Stable and beta share production gateway, registry, auth, and web-client
   endpoints; only the source `dev` variant defaults to development services.
   This does not change beta updater metadata, app identity, package names, or
   runtime data-directory isolation.
   Their per-user login-item identifiers and tray identity must also remain
   variant-scoped so one channel cannot start, stop, or repair the other.
5. Do not edit generated lockfiles, package manifests, or variant files unless
   the release flow explicitly requires it.
6. The local-runtime Hatch hook validates `packages/runtime-bundle/runtime-bundle.json`, hashes
   explicitly selected root payloads, and includes them in runtime wheels for
   offline use. The current manifest selects the General workspace template
   and our own `find-skills`, which points the agent at the Marketplace search
   and install tools.

## Command Surface

Run these from the repo root:

- `npm run release:stable`, `npm run release:beta`, and
  `npm run release:hotfix` run the full release pipeline.
- `npm run release:build`, `npm run release:verify`, and
  `npm run release:publish` split build, verify, and publish for inspection.
- `node scripts/release-cli.mjs isolation-check --channel=<stable|beta>` is
  the local pre-publish channel isolation gate.
- `node scripts/release-cli.mjs audit-channels --channel=<stable|beta|all>`
  checks remote channel pointers after publish.
- `pnpm release:status`, `pnpm release:clean-generated`, `pnpm release:tag`, and `pnpm release:notes` are thin
  wrappers around release-cli helper commands.

Registry and artifact-store destinations come from configuration; see the
release runbook.

## Nightly Channel

**psh Nightly** is a distinct desktop identity with its own update feed, so it
runs side by side with stable psh and pshBeta without either install seeing
the other's updates.

- **Identity**: `nightly` is a full variant. The `psh Nightly` build carries
  its own app id (`com.psh.nightly`), app name, data directory
  (`~/.psh-nightly`), runtime command (`psh-local-runtime-nightly`), CLI
  package/binary names (`psh-cli-nightly` / `psh-nightly`), and VS Code extension id,
  defined in `config/variant.nightly.json` and mirrored in the builtin
  variant maps.
- **Feed**: psh Nightly uses the electron-updater channel `nightly`
  (`nightly.yml`, `nightly-mac.yml`, `nightly-linux.yml`, ...) served by the
  Marketplace `nightly` track at `/v1/store/desktop-updates/nightly`. Each
  identity only ever reads its own metadata: a pshBeta install offered a
  psh Nightly bundle would fail the macOS update signature check (different
  bundle id) and, on Windows, install a second app instead of updating.
- **Versions**: nightly keeps the beta version line (`YY.MDD.0-beta.N`) and
  draws `N` from the same DB counter as beta CI builds, so every version is
  unique across both.
- **Scope**: nightly publishes Desktop and its bundled Runtime. It does not
  publish standalone npm/PyPI/VS Code companion packages. Nightly Settings
  therefore omits those installers and rejects direct install requests.
- **Activation**: nightly is the only channel that activates itself after
  `ci-finalize-runtime-manifest` marks the build complete. Stable and beta are
  activated by hand in Admin.
- **Downloads**: the web client's public `/nightly` page links the active
  Nightly installers; the app then checks the nightly feed every 4 hours and
  updates in the background.

## Stable Activation

Activating a desktop build in Admin is where "this is the release" is decided.
`marketplace/desktop_updates/npm_dist_tag.py` moves the npm dist-tag at that
moment so `psh update` cannot drift from the app.
`clients/marketplace/marketplace/desktop_updates/agent_sdk_wheels.py` verifies
that `psh-local-runtime==<version>` and `psh-sdk==<version>` are listed on the
configured Python package index. Like the git tag and the npm dist-tag it is
non-blocking: the release decision is the database write, and registry
availability must not veto it. Beta activations skip the check.

## Desktop CI

Behavioral regressions run in the test stage: root `pnpm test:ci` includes
`pnpm test:ci --setup --only=runtime-auth`. The target prepares locked Node/Python
dependencies, compiles shared client packages, and tests renderer authentication
and the Runtime browser-login/restart flow. Packaging jobs validate artifact
contents, versions and manifests; they do not execute behavioral test suites.
Root `pnpm test:ci` also runs `pnpm test:ci --only=runtime-shell` for agent
foreground/background environment isolation, Windows spawn contracts, and the
shared synchronous execution path. Native launcher behavior can be checked
separately with
`PSH_TEST_RUNTIME_BINARY=/absolute/path/to/launcher node --test scripts/tests/runtime-auth.integration.test.mjs`
from `desktop` on a compatible host.

Desktop CI that publishes uses one DB-allocated version across isolated jobs:

```text
ci-setup-build
  -> ci-build-linux + ci-build-win + ci-build-mac
  -> ci-finalize-runtime-manifest
```

Each platform job builds and publishes its desktop artifacts, runtime launchers,
and a platform runtime-manifest fragment. Immediately after generating the
runtime wheel, CI opens the artifact and verifies that every required embedded
release-config value and the complete variant manifest match the resolved
release environment; launcher builds do not begin if that check fails. The
finalizer downloads and checksum-verifies all five launchers, publishes the
canonical `runtime-bin/manifest.json`, and only then marks the DB build
complete.

Within a platform job the runtime wheel builds first, because the desktop
bundle's stage rewrites the `variant.json` the wheel embeds. The runtime
launchers and the desktop JS bundle (`release-cli build-desktop --stage=js`)
then build side by side, and packaging (`--stage=package`) starts once both are
done. The macOS architectures package concurrently, each with its own output
and staging directory, and are then merged back into `desktop/release/` with
each arch's updater metadata kept separate.

The Mac job publishes architecture-specific updater metadata without changing
the established ARM64 feed: `latest-mac.yml` (or `beta-mac.yml`) remains ARM64,
while Intel artifacts use `latest-mac-x86.yml` (or `beta-mac-x86.yml`).
Marketplace activation discovers both metadata files from the artifact store.

Every packaged desktop contains its own launcher and a pointer to that canonical
manifest:

```text
psh/<version>/runtime-bin/<platform-key>/<launcher>
psh/<version>/runtime-bin/fragments/{linux,win,mac}.json
psh/<version>/runtime-bin/manifest.json
```

## Authoritative Files

- `package.json`
- `docs/releasing.md`
- `config/README.md`
- `scripts/release.mjs`
- `scripts/release-cli.mjs`
- `scripts/ci-desktop-artifacts.mjs`
- `scripts/desktop-ci/`
- `scripts/resolve-release-versions.mjs`
- `scripts/tests/release.test.mjs`
- `apps/runtime/hatch_build.py`
- `apps/runtime/runtime_bundle_build.py`
- `packages/runtime-bundle/runtime-bundle.json`
- `packages/runtime-bundle/runtime-bundle.schema.json`

For release-safety work, use the repo's release-specific skill or runbook
before changing scripts.
