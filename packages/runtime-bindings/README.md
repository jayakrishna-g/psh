# cairnly-runtime-bindings

Shared JavaScript and TypeScript bindings for clients that talk to the Cairnly local runtime.

## Public entrypoints

- `cairnly-runtime-bindings` exposes runtime HTTP contracts, transcript helpers, composer helpers, stream utilities, and shared types.
- `cairnly-runtime-bindings/react` exposes the React client API: TanStack Query provider/hooks, runtime client scope context, and React state helpers.
- `cairnly-runtime-bindings/node` exposes `ensureRuntime()` as the primary Node.js local runtime lifecycle API, plus focused runtime manager, supervision, and binary-resolution helpers.
- `cairnly-runtime-bindings/toolchain` exposes the optional managed prereq/toolchain installer for clients that want runtime-bindings to install `uv`, Python, Node, and git.
- `cairnly-runtime-bindings/streaming` exposes chat streaming primitives while keeping the Socket.IO client dependency owned by this package.
- `cairnly-runtime-bindings/scratchpad` exposes browser-safe camelCase reference/provider contracts and the authenticated staging controller. Runtime wire JSON is normalized internally.
- `cairnly-runtime-bindings/client-identity` and `cairnly-runtime-bindings/runtime-auth` expose the canonical process-wide Runtime request identity and credential state. Deprecated client packages must re-export these modules rather than duplicate their state.

Lower-level subpaths such as `./api`, `./runtime-queries`, `./runtime-cli`, and `./runtime-bootstrap` remain available for focused imports, but new client code that needs a local daemon should start with `ensureRuntime()` from the curated `./node` entrypoint.

## Package layout

The source tree is folder-only: public subpaths are mapped in `package.json` exports, while implementation code lives in domain folders:

- `src/entrypoints/` for curated package entrypoints.
- `src/core/` for shared types, contracts, identity, and auth header helpers.
- `src/runtime-api/` for HTTP transport, runtime metadata, lifecycle, queries, and mutations.
- `src/chat/` and `src/streaming-core/` for transcript helpers and live stream state.
- `src/composer/` for mode/model/tool selection, slash suggestions, and utility commands.
- `src/scratchpad/` for typed Scratchpad references, provider contracts, validation, and browser-safe staging.
- `src/react-bindings/` for TanStack Query and React state helpers.
- `src/workspace/` and `src/state/` for workspace/session identity and client view state.
- `src/node-runtime/` for Node-only bootstrap, runtime binary, runtime CLI, variant, and version helpers.
- `src/node-runtime/toolchain/` for the optional managed prereq installer and runtime toolchain layout.
- `src/controllers/`, `src/facades/`, `src/runtime-supervision/`, and `src/wire/` for existing higher-level package boundaries.

See `docs/source-layout.md` for ownership rules when adding new modules.

Tests mirror those boundaries under `tests/`; see `tests/README.md` for the domain map.

## Runtime lifecycle ownership

`runtime-bindings/node` owns local runtime lifecycle for Node clients. Desktop,
CLI, and future clients provide a client signature; runtime-bindings turns that
signature into paths, registry records, process env, packaged runtime staging,
PyApp warm-up, lock discovery, and readiness polling.

The client signature is:

```ts
{
  clientName: 'desktop' | 'cli' | 'vscode-extension',
  clientUid?: string,
  requiredRuntimeVersion?: string
}
```

`clientUid` may be a stable client-generated id. It is allowed in
`runtime.lock`, but paths use a hash. The runtime instance id is derived from
runtime version, platform key, client id, hashed client uid, and user scope.
The hash retains the historical constant `profile: "default"` segment so this
cleanup does not rotate existing instance directories; profile is no longer a
client input. User scope no longer creates nested runtime instance directories.

## Runtime filesystem layout

All new runtime machinery is rooted under `CAIRNLY_HOME/runtime`; logs live under
`CAIRNLY_HOME/logs`. Durable app data such as `cairnly.db`, `auth-store/`, and
`workspaces/` remains at `CAIRNLY_HOME` for this phase.

```text
CAIRNLY_HOME/
  logs/
    runtime/
      <instanceId>/
        setup.ndjson
        runtime.log
        server.log
        access.log

  runtime/
    registry/
      instances/
        <instanceId>.json
      versions/
        <runtimeVersion>.json

    instances/
      <instanceId>/
        runtime.lock
        runtime.lock.starting.lock

    versions/
      <runtimeVersion>/
        packaged/
          <platformKey>/
            runtime
        pyapp/
          <platformKey>/
            pyapp/

    cache/
      uv/
      downloads/
```

Version-scoped files are shared by all clients on the same runtime version and
platform: staged packaged binary and PyApp install.
Instance-scoped files are per client signature: lock files, runtime process
state, registry record, and logs.

Packaged runtime service routing, the mesh secret, and the complete variant manifest are carried by the runtime artifact.
Runtime-bindings passes the user's IANA timezone as `RUNTIME_USER_TIMEZONE` in
each runtime process environment.

PyApp owns the version-scoped Python installation state. Runtime-bindings does
not maintain a separate "PyApp ready" marker for correctness: the hot path is a
healthy daemon discovered from lock/pid/health, and the cold path invokes the
PyApp launcher so PyApp can either reuse its install directory or bootstrap it.
If PyApp warm-up fails, runtime-bindings asks PyApp to run `self restore` once
before retrying.

Legacy reads remain best effort:

- `CAIRNLY_HOME/runtime/registry/*.json` for old flat registry records.
- `CAIRNLY_HOME/runtime/instances/<version>/<client>/...` for old nested instances.
- `~/.cairnly-runtime[-variant]/runtime-instances/...` for the old runtime root.

New writes only use the unified layout above.

## Optional managed toolchain

`cairnly-runtime-bindings/toolchain` owns the reusable prereq installer, but it is
opt-in. Importing `cairnly-runtime-bindings/node` does not install or check managed
tools.

Clients that want the full local first-run flow should call
`ensureRuntime` from `cairnly-runtime-bindings/node`. That API owns stale
cleanup, managed prereqs, packaged runtime bootstrapping, and readiness events.
It uses the `prereqs.lock.json` bundled with this package by default, so clients
do not need to resolve or pass a prereq lock-file path. The explicit `lock` and
`lockPath` options remain advanced overrides for tests and custom
distributions.

The lower-level `cairnly-runtime-bindings/toolchain` subpath remains available for
clients that only want the installer primitive. Those callers provide pinned
lock data or a lock-file path directly.

The toolchain module installs only the managed tools used by skills and local
workspace processes: `uv`, Python, Node, and git. It does not install or repair
`cairnly-local-runtime`; packaged runtime lifecycle stays in the runtime bootstrap
path.

```ts
import { installManagedToolchain } from 'cairnly-runtime-bindings/toolchain';

await installManagedToolchain({
  baseUrl: 'https://vault.example/artifacts',
  lock: {
    uv: { version: '0.11.11' },
    python: { version: '3.13.0' },
    node: { version: '24.15.0' },
    git: { version: '2.51.0' },
  },
  maxConcurrentDownloads: 2,
  onProgress(progress) {
    console.log(progress.overall.fraction);
  },
});
```

New writes use the shared runtime root:

```text
CAIRNLY_HOME/runtime/
  toolchain/
    inventory.json
    versions/
      uv/<version>/
      python/<version>/
      node/<version>/
      git/<version>/
    lib/
  cache/
    downloads/
```

Desktop first-run onboarding uses the higher-level `ensureRuntime` flow.

## Lazy runtime dependencies

`ensureRuntime()` accepts `lazyDependencies?: boolean`.

- `false` or omitted: install the full runtime dependency set before reporting
  ready. This preserves the old blocking behavior for clients that need every
  feature available immediately.
- `true`: start the minimal PyApp/runtime first, report ready, then install the
  lazy groups in background maintenance. Desktop uses this mode so onboarding
  is not blocked by document tools or shell-validation packages.

The packaged runtime uses these constraints:

```text
runtime-constraints-minimal.txt
runtime-constraints-lazy-document-tools.txt
runtime-constraints.txt
```

The lazy group `document-tools` installs
`markdownify` and `markitdown[pdf]`. The shell-command parser (`safecmd` and
`shfmt-py`) is not a lazy group: it is a core dependency in
`runtime-constraints-minimal.txt`, so shell checks work on every host,
including SSH remotes that never run this installer.
Each group records retry/install state under
`CAIRNLY_HOME/logs/runtime/<instanceId>/lazy-<group>.json`, writes the shared
install timeline to `lazy-install.ndjson`, uses PyApp
`self pip install -r <constraints>`, and keeps retrying in the background
without changing runtime readiness. Runtime Manager reads those files for
support visibility. The Python runtime treats document conversion as
unavailable until document tools import successfully. Shell validation still
fails closed if `safecmd` is ever missing, but the baseline image ships it.

## Runtime hot path

The fast path must avoid PyApp warm-up and packaged binary work when a healthy
daemon already exists:

```text
client signature
  -> compute instanceId
  -> read registry/lock
  -> process.kill(pid, 0)
  -> GET /health
  -> GET /ready
  -> return runtime URL
```

The start path performs heavier work only when discovery does not find a healthy
daemon:

```text
stage packaged runtime for <runtimeVersion>/<platformKey>
  -> write version config
  -> warm/repair version-scoped PyApp
  -> spawn daemon
  -> wait for lock
  -> poll /health
  -> poll /ready
```

`runtime.lock` is written by the Python runtime and includes process metadata
plus client metadata supplied by runtime-bindings:

```json
{
  "pid": 1234,
  "port": 6123,
  "version": "26.703.0",
  "client_id": "desktop",
  "client_uid": "desktop-generated-id",
  "client_uid_hash": "ab12cd34ef56...",
  "runtime_instance_id": "instance-hash",
  "platform_key": "darwin-arm64",
  "pyapp_launcher": "/path/to/staged/runtime"
}
```

Path overrides are still honored for tests and compatibility:

- `CAIRNLY_HOME` overrides the per-channel base.
- `CAIRNLY_DATA_DIR` overrides durable data only.
- `CAIRNLY_RUNTIME_HOME` overrides runtime machinery only.
- `CAIRNLY_LOG_DIR` overrides global logs.
- `CAIRNLY_RUNTIME_LOG_DIR` overrides one runtime instance log directory.

## OSS Dependencies

Runtime-bindings owns the common OSS used to interact with the runtime:

- `ky` for HTTP transport.
- `socket.io-client` for runtime chat streaming.
- `@tanstack/react-query` for React runtime data fetching.
- `execa` for Node process execution.
- `semver` for runtime/client version ordering.
- `cairnly` for package-local manifest and variant validation.

## Runtime binary layout

The package carries runtime binaries without coupling client releases to source-tree layout. During release, run:

```sh
npm run build:runtime-binary
```

The script builds a PyApp launcher for `apps/runtime`, or copies a
prebuilt launcher when `--input-binary` / `CAIRNLY_RUNTIME_BINARY_INPUT` is
supplied. Release builds resolve the managed, target-specific Python
distribution from `release/prereqs.lock.json` and embed that distribution into
the launcher by default, while PyApp still owns first-run project/dependency
installation and repair.

By convention a bundled runtime lives under:

```text
runtime-bin/<platform>-<arch>/<runtime-command>
```

For more control, publish `runtime-bin/manifest.json`:

```json
{
  "schemaVersion": 1,
  "channel": "latest",
  "runtimeVersion": "26.522.0",
  "packageVersion": "26.522.0",
  "artifactManifest": "https://artifacts.example/cairnly/26.522.0/runtime-bin/manifest.json",
  "platforms": {
    "darwin-arm64": {
      "path": "darwin-arm64/cairnly-local-runtime",
      "url": "https://artifacts.example/cairnly/26.522.0/runtime-bin/darwin-arm64/cairnly-local-runtime",
      "size": 123456,
      "sha256": "..."
    }
  }
}
```

Packaged desktop manifests may contain only their host entry. Node clients use
`artifactManifest` to load the canonical full-platform manifest when another
target is needed, validate its release identity and artifact metadata, and
cache the selected launcher with that canonical manifest. They can also resolve
a package-local or explicitly supplied dependency package `runtime-bin`.
Electron resource lookup is supported, and `CAIRNLY_RUNTIME_BINARY` or an explicit
`runtimeBinary` option still overrides resolution.

See `runtime-bin/README.md` for the expected packaged binary slot layout.
