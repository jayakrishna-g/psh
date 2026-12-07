# Repository Config

This folder holds the files that define a build rather than its code:

- `VERSION`: the release version, written by `pnpm release:version:*`.
- `variant.{dev,beta,nightly,prod}.json`: identity manifests per channel
  (app name, bundle id, data folder). Dev runs read `variant.dev.json`.
- `infra.env`: localhost placeholders and release defaults, loaded by the
  runtime, Desktop packaging and the dev and release scripts. Put real values
  in the git-ignored `.env.local` at the repo root.
- `infra-urls.cjs`: hosted-service URL defaults baked into release builds.
- `prereqs.lock.json` / `prereqs.schema.json`: managed prereq pins (below).

## Release Tooling Reference

The rest of this page covers the release-side data used by the desktop release
scripts.
Use [docs/releasing.md](../docs/releasing.md) for the build cycle, stable/beta rules
and isolation gates.

It covers implementation details owned by `config/` and nearby scripts.

## Files

```text
config/
  README.md
  prereqs.lock.json
  prereqs.schema.json

scripts/
  prereq-artifacts.mjs
  release-cli.mjs
  release.mjs
  resolve-release-versions.mjs
  tests/release.test.mjs
```

- `prereqs.lock.json` pins managed prereq versions for uv, Node, Git and
  Python.
- `release-cli.mjs` is the command entrypoint.
- `prereq-artifacts.mjs` resolves upstream prereq URLs, archive types and
  artifact paths, and validates `prereqs.lock.json`.
- `release.mjs` owns build, verification, generated release assets and
  packaged placeholder substitution.
- `resolve-release-versions.mjs` owns date-based version resolution.

## Managed Prereqs

Desktop packages the prereq lock file and installs managed binaries at runtime
from `ARTIFACT_BASE_URL`, using this layout:

```text
<ARTIFACT_BASE_URL>/
  manifests/v3/{name}/{version}.json
  binaries/{name}/{version}/{upstream-file-name}
```

The release tooling does not upload prereqs. Whoever hosts
`ARTIFACT_BASE_URL` populates it: for each lock entry, download the upstream
archive that `resolvePrereqUpstreamUrl()` names, store it at the path from
`prereqArtifactRelpaths()`, and write a manifest with its SHA256 and
`archiveType`. End-user machines read these artifacts anonymously.

## Verify Runtime Wheels

Run the runtime wheel gate before claiming a PyApp build works without public
downloads:

```bash
npm run release:verify-runtime-wheels
```

The command is read-only. It builds a temporary requirements file containing
`psh-local-runtime==<VERSION>` plus the generated `runtime-constraints.txt`,
then runs `uv pip compile --only-binary :all:` against `PYPI_INDEX_URL`
(default `https://pypi.org/simple`) with `PSH_PYPI_EXTRA_INDEX_URL` as the
fallback when set, for each runtime executable target. Failures name packages
or platform wheels missing from the configured indexes.

To narrow the check while debugging:

```bash
node scripts/release-cli.mjs verify-runtime-wheels linux-arm64 darwin-arm64
```

## Bump A Prereq

1. Edit `prereqs.lock.json` and update the `version` field.
2. Run the release tests (`node --test scripts/tests/release.test.mjs`), which
   validate the lock file.
3. Publish the new artifacts under `ARTIFACT_BASE_URL`.
4. Build the desktop stack through `docs/releasing.md`.

Managed Python resolves to python-build-standalone's `install_only_stripped`
archive for every target. This keeps the optimized interpreter, pip, headers
and import libraries while leaving native debug symbols out of the shipped
runtime.

Desktop startup compares the packaged lock file with the local inventory. When
versions drift, the prereq installer downloads the pinned artifact on first
launch.

## Add A Prereq

1. Add an entry to `prereqs.lock.json`.
2. Extend `resolvePrereqUpstreamUrl()` in
   [../scripts/prereq-artifacts.mjs](../scripts/prereq-artifacts.mjs).
3. Add a desktop provider under `desktop/src/main/prereqs/`.
4. Wire the provider into the prereq install path.
5. Publish the artifacts, then build.

## SSH Bootstrap

Local release builds stage the packaged Python runtime binary into
`runtime-bindings/runtime-bin`. Desktop, CLI and VS Code resolve runtime
lifecycle through `psh-runtime-bindings/node`.

The PyApp launcher build uses managed Python and uv URLs from
`config/prereqs.lock.json`. Because the managed uv inventory URL is named by
platform key while PyApp expects the upstream archive name, the build uses a
PyApp source checkout so `scripts/build-runtime-pyapp.mjs` can patch that
mapping. The builder pins PyApp to `0.29.0` and uses `PYAPP_SOURCE_DIR` if set,
reuses `.generated/runtime-pyapp/pyapp-source` when present, or prepares it from
`PYAPP_SOURCE_ARCHIVE`, `PYAPP_SOURCE_URL` or crates.io. Linux arm64 builds
from macOS should run inside an arm64 Rust container and stage the resulting
binary with `--input-binary`.

Desktop bootstraps SSH remotes with the same self-contained, versioned PyApp
launcher used locally. When `PSH_RUNTIME_BINARY_BASE_URL` is set at build time,
the runtime manifest records a download URL per platform so the remote can
download and checksum-verify the exact launcher; otherwise, or when the
download fails, Desktop streams its verified copy. The runtime variant is
already inside the launcher's wheel, so Desktop does not transfer a variant
file.

## Baked Desktop URLs

Packaged desktop artifacts replace `__PSH_*__` placeholders during release
builds. The replacement map lives in [../scripts/release.mjs](../scripts/release.mjs).
A placeholder whose source is unset is left in place, and the runtime treats
an unreplaced `__PSH_` value as unset. Runtime-owned routing, mesh auth and
variant selection are generated into the runtime wheel instead.

| Placeholder | Source | Used by |
| --- | --- | --- |
| `__PSH_WEB_CLIENT_URL__` | `WEB_CLIENT_URL`, `PSH_WEB_CLIENT_URL`, else `http://localhost:3000` (`PSH_DEV_WEB_CLIENT_URL` for the dev variant) | Chat-mode embedded webview |
| `__PSH_RUNTIME_PYPI_INDEX_URL__` | `PSH_RUNTIME_PYPI_INDEX_URL` | Runtime package install |
| `__PSH_PYPI_EXTRA_INDEX_URL__` | `PSH_PYPI_EXTRA_INDEX_URL` or `PYPI_EXTRA_INDEX_URL` | uv fallback index |
| `__PSH_ARTIFACT_BASE_URL__` | `ARTIFACT_BASE_URL` | Desktop prereq install |

The runtime wheel build generates `local_runtime/_embedded_release.py` from the
effective routing values, the sign-in project (`RUNTIME_SUPABASE_URL` and
`RUNTIME_SUPABASE_ANON_KEY`, which have no default and must be set),
`PSH_MESH_SECRET` and the variant manifest selected by `PSH_VARIANT_FILE`.
Source trees and sdists do not contain the release secret. The value in a
shipped wheel or PyApp is extractable and is a shared bootstrap credential, not
a confidentiality boundary.

## Desktop Update Feed And Secrets

Packaged desktop apps poll the gateway updater feed:

- stable: `${API_GATEWAY_URL}/v1/store/desktop-updates/stable/latest-mac.yml`
- beta: `${API_GATEWAY_URL}/v1/store/desktop-updates/beta/beta-mac.yml`

The gateway URL comes from `DESKTOP_UPDATE_GATEWAY_URL`, then
`API_GATEWAY_URL`, then `RUNTIME_API_GATEWAY_URL`, then the `infra-urls.cjs`
default (`http://localhost:8000`, overridable with `PSH_API_GATEWAY_URL`).

Desktop also packages an encrypted public secret-bundle pointer:

- `PSH_DESKTOP_SECRETS_KEY`: base64/base64url 32-byte AES-256-GCM key packaged
  with the Electron app in `app-secrets.json`.
- `PSH_DESKTOP_SECRETS_URL`: optional public URL for the encrypted secrets JSON.
  Defaults to `${API_GATEWAY_URL}/v1/store/secrets`.
- `SECRETS_KEY`: server-side symmetric key Admin uses to encrypt public secret
  payloads.

Runtime bootstrap does not receive that pointer or key, and packaged desktop
does not bridge it into the runtime process environment.

## Not Baked In

Desktop does not embed internal service URLs for marketplace, scheduler,
agent-service, evals, rich-text-doc, Grafana, Loki, Tempo, Mimir, Mongo,
Postgres, Redis or Langfuse. Those are resolved through registry/gateway flows
or configured on hosted services.

## Alternate Deployment Build

Use explicit env vars when building against a deployment:

```bash
RUNTIME_API_GATEWAY_URL=https://gw.psh.example \
RUNTIME_REGISTRY_URL=https://registry.psh.example \
RUNTIME_SUPABASE_URL=https://<project-ref>.supabase.co \
RUNTIME_SUPABASE_ANON_KEY=<that project's anon key> \
WEB_CLIENT_URL=https://app.psh.example \
ARTIFACT_BASE_URL=https://artifacts.psh.example/psh \
PSH_MESH_SECRET=<mesh secret> \
npm run release:build
```

## Verify A Packaged Binary

After packaging, inspect the bundled app for leaked dev URLs or upstream prereq
URLs:

```bash
strings apps/desktop/release/mac-arm64/psh.app/Contents/Resources/app.asar \
  | grep -E '127\.0\.0\.1|astral\.sh|nodejs\.org' | head
```

The result should be empty except for intentional comments. Release tests in
`scripts/tests/release.test.mjs` also pin the replacement map.

## Platform Support

Managed prereqs use Node/Electron-style target strings:

```text
darwin-arm64
darwin-x64
linux-x64
linux-arm64
win32-x64
win32-arm64
```

`prereqs.lock.json` must list target strings from that matrix for each managed
prereq. Each manifest entry carries the archive type so Desktop can extract
`.tar.gz`, `.tar.xz` and `.zip` artifacts without guessing. Manifests without
`archiveType` still work; Desktop infers the type from the artifact URL.

For PyApp runtime launchers, `uv` lives at the prereq inventory path, for
example `binaries/uv/<version>/<platform>.tar.gz`. The PyApp source build is
patched to download that inventory URL while using the upstream uv archive
filename during extraction.

To add another platform:

1. Extend `SUPPORTED_PREREQ_TARGETS` in `scripts/prereq-artifacts.mjs` and in
   `desktop/src/main/prereqs/targets.ts`.
2. Extend each prereq `platforms` array in `prereqs.lock.json`.
3. Add URL templates in `resolvePrereqUpstreamUrl()`.
4. Update runtime-home resolver candidates when the extracted layout differs.
5. Run the release tests plus the desktop prereq tests.

## Troubleshooting

- Upstream `404`: the version in `prereqs.lock.json` does not exist upstream.
- Artifact host unreachable on a user machine: check network access to
  `ARTIFACT_BASE_URL`, then retry Desktop startup.
- Inventory drift: Desktop startup reinstalls a missing or hash-mismatched
  prereq. Use the bootstrap `--force` path only when you want a full
  redownload.
- Stuck desktop app: Settings -> Diagnostics -> Reset & restart wipes the
  runtime home and electron-store, restarts the app, and reruns onboarding.
