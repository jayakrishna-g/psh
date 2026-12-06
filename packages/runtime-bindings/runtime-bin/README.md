# Runtime PyApp Launcher Slot

Generated runtime launchers are staged here before packaging and upload.

Expected layout:

```text
runtime-bin/<platform>-<arch>/<runtime-command>
runtime-bin/manifest.json
```

`manifest.json` is written by `npm run build:runtime-binary`. It marks the
payload as `builder: "pyapp"` and records the embedded runtime-image hash and
dependency-constraint hash for each platform launcher. Release builds install
the target-specific runtime wheel, vendored `cairnly_sdk/`, pinned core
dependencies into managed Python at build time, then embed that completed
baseline image. PyApp runs it in full-isolation/skip-install mode, so cold start
does not download Python, uv, or wheels. The shell-command parser (`safecmd`
+ `shfmt-py`) is part of that baseline; document tools remain an online
lazy group installed after runtime readiness. The package still
supports explicit `CAIRNLY_RUNTIME_BINARY` overrides for development. A damaged
embedded distribution gets one PyApp `self restore` attempt; if that fails,
the packaged runtime fails closed without a uv-installed fallback.

Release packaging treats this directory as a staging area, not as the npm
payload. `cairnly-runtime-bindings` publishes only `runtime-bin/manifest.json`; the
heavy per-platform launchers are uploaded to GitLab Generic Packages under the
`cairnly-local-runtime/<runtimeVersion>/` package version:

```text
<platform>-<arch>-<runtime-command>
manifest.json
```

Desktop installers include only the current target platform launcher through
Electron `extraResources` at `resources/runtime-bin/`. This keeps the app bundle
from carrying the full macOS/Linux/Windows launcher matrix.
