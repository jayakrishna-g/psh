# CLI distribution: npm only

The Cairnly CLI (`cairnly`, `cairnly-beta`) is distributed **only** as an npm package. There is no copy of the CLI inside the desktop installer, and the
desktop app no longer creates a launcher or modifies the user's `PATH`.

## Install

```sh
npm install -g cairnly-cli-beta@<version> --registry <your npm registry>
```

The release tooling builds the package but does not publish it; push the
tarball to whichever registry your deployment uses.

Stable builds as `cairnly-cli` (bin `cairnly`), beta as `cairnly-cli-beta` (bin
`cairnly-beta`); the channel is derived from the version, so a `-beta.N` version
can only produce the beta package.

## What was removed, and why

The installer previously carried a second copy of the CLI: `cli/build.mjs`
emitted a fully-inlined `dist/standalone` bundle, electron-builder copied it to
`<Resources>/cli/` via `extraResources`, the desktop main process wrote a
launcher into `<cairnlyHome>/bin`, and a Settings → Experimental toggle
(`cli_path`) appended that directory to the user's `PATH`.

That duplicated the npm package, drifted from it (the desktop app's bundled
Node could not resolve bare specifiers the npm variant resolves from
`node_modules`), and made the CLI version an implicit function of the desktop
release. Both paths now converge on the npm package:

| Concern | Now |
|---|---|
| CLI bytes | the npm tarball, nothing else |
| Version identity | the npm version itself |
| Where it runs from | the user's own global install prefix |
| PATH | untouched by the app |

Consequently these are gone: `cli/build.mjs --standalone`, the
`../cli/dist/standalone` → `cli` `extraResources` entry, `buildCliStandalone`
and its `--stage=package` guard in `scripts/release-cli.mjs`,
`src/main/services/bundled-cli.ts`, `src/main/services/cli-path.ts`, and the
`cli_path` experimental feature.

## Installer contents

The desktop package ships the app bundle, the runtime bootstrap constraints,
and `prereqs.lock.json`. Nothing CLI-related. The runtime launchers a CLI
uses come from the runtime-binary manifest that `cairnly-runtime-bindings` ships;
that mechanism is independent of this decision.

## Related

- [../../RELEASING.md](../../RELEASING.md): the build cycle that produces the CLI
  package.
