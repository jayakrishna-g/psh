# Reference — desktop dev stack

Detail behind [SKILL.md](SKILL.md). Every entry below was observed and fixed in a real
worktree session; the symptom strings are verbatim from logs so they are greppable.

## Topology: why attached, not managed

The desktop orchestrator has two runtime modes:

| Mode | Trigger | Behaviour |
| --- | --- | --- |
| MANAGED | `CAIRNLY_RUNTIME_URL` unset | desktop spawns and owns a runtime (`uv run python -m local_runtime`) against the variant data dir |
| ATTACHED | `CAIRNLY_RUNTIME_URL=http://127.0.0.1:<port>` | desktop connects to an existing runtime; managed prereqs and storage-ownership acquisition are disabled |

`runtime-bindings/src/node-runtime/ensure-runtime.ts` switches prereqs to `disabled`
when `CAIRNLY_RUNTIME_URL` is set, and `runtime-cli.ts` rejects CLI invokes in attached mode.
Attached is the right choice for UI iteration: the runtime keeps its own `--reload`
watcher, survives desktop restarts, and its logs stay separable.

Managed mode is fine when nothing else holds the data dir, but it is fragile in a
worktree: any already-running runtime for the same variant makes startup fail.

## Failure modes

### 1. `runtime_storage_owned`

```
[runtime-setup] {"phase":"failed","message":"This data directory belongs to another
Runtime client. Stop that client before starting this one.",
"detail":{"error":{"code":"runtime_storage_owned"}}}
```

**Cause** — MANAGED desktop tried to acquire a data dir another runtime already owns.
Either a runtime is genuinely running, or two checkouts share one identity because both
use the tracked `variant.dev.json` (`dataDir: cairnly-dev` → `~/.cairnly-dev`).

**Fix** — use ATTACHED mode (this skill does), and give each worktree its own variant so
the homes differ. Confirm with `status`: the `isolation:` line must show a `db=` path
inside the in-repo home, `.generated/dev-home/<suffix>`.

### 2. Electron crashes during load: `Could not resolve "bufferutil"`

```
App threw an error during load
Error: Could not resolve "bufferutil" imported by "ws". Is it installed?
```

**Cause** — `ws` pulls in `bufferutil` and `utf-8-validate` as *optional* peers, guarded
by try/catch with pure-JS fallbacks:

```js
if (!process.env.WS_NO_BUFFER_UTIL) {
  try {
    const bufferUtil = require('bufferutil');
    module.exports.mask = /* native fast path */;
  } catch (e) { /* Continue regardless of the error. */ }
}
```

Both are `peerDependenciesMeta.optional` and absent from `package-lock.json`, so
`ppnpm install --frozen-lockfile` never installs them. When Vite bundles `ws` into the Electron **main** process
it cannot resolve them and emits a stub module whose first statement is
`throw new Error('Could not resolve "bufferutil" imported by "ws"')`. Rollup
concatenates that stub at chunk top level, so the throw runs during module evaluation —
outside the try/catch that was supposed to contain it.

`WS_NO_BUFFER_UTIL` does **not** help: the guard is a runtime check, so the require stays
in the module graph and the stub is still emitted.

**Fix** — provide resolvable pure-JS modules with the native API shape
(`bufferutil` → `{mask, unmask}`, `utf-8-validate` → a bare `isValidUTF8(buf)` function).
The script writes them into `node_modules/`, which is git-ignored, so the
branch diff stays clean. Semantics match `ws`'s own `_mask`/`_unmask` XOR loops and
`buffer.isUtf8`; `verify_ws_shims` round-trips a masked payload and checks truncated,
overlong and surrogate sequences.

Do **not** `pnpm add bufferutil`: the real package loads a prebuilt `.node` via
`node-gyp-build` against the *system* Node ABI, which does not match Electron's — the
require would throw at the same top-level position and crash identically.

`pnpm install` deletes the shims, so re-run `up` (or `doctor`, which reports them) after
any dependency sync. `SYNC_DEPS=1` re-applies them automatically.

**Permanent repo fix** (not applied here) — the shims are a local workaround. Upstream
options: add `ws` to the desktop package's direct dependencies so
`externalizeDepsPlugin()` externalizes it, or add `bufferutil`/`utf-8-validate` to
`devDependencies` with an Electron-targeted rebuild.

### 3. `--reload` fails / dev mode not active

`infra.env` (repo root, tracked) sets `DEV_MODE=false`. The dev variant manifest does not
override it, and `serve --reload` requires dev mode. The script exports `DEV_MODE=true`
explicitly. Note `infra.env` also documents that `ENVIRONMENT` must stay `development`
for local dev.

### 4. Data dir hijacked by the live install

A shell spawned from a running Cairnly desktop app exports its own instance configuration.
Observed leaking into worktree commands:

```
CAIRNLY_HOME  CAIRNLY_DATA_DIR  CAIRNLY_RUNTIME_HOME  CAIRNLY_LOG_DIR
CAIRNLY_RUNTIME_INSTANCE_DIR  CAIRNLY_RUNTIME_LOG_DIR  CAIRNLY_RUNTIME_LOG_ID
CAIRNLY_RUNTIME_REGISTRY_RECORD  PYAPP  UV_CACHE_DIR
PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME
```

These outrank `CAIRNLY_VARIANT_FILE`, so a dev runtime started from such a shell attaches to
the **live** install's lock and data dir — contending with the app the developer is
actually using. `CAIRNLY_RUNTIME_INSTANCE_DIR` is the one that moves the lock path.

`iso_env()` unsets the whole family and pins `CAIRNLY_HOME` for both processes the skill
launches, so neither the dev runtime nor the dev desktop inherits the live install's
identity or storage paths. Verify afterwards: the runtime log line
`Runtime daemon starting db=...` must point inside
`.generated/dev-home/<suffix>/`. `status` prints this as the
`isolation:` check; if the ambient environment contains this family, `status` also
lists it under `ambient:`.

### 5. Electron is not unpacked

Since Electron 42 the `electron` package has no install script: `pnpm install` never
downloads the binary, and `require('electron')` fetches it on first use instead.
electron-vite's dev launcher only reads `electron/path.txt`, so `electron-vite dev` fails
with "Electron uninstall" until the binary is there. `up` runs
`pnpm exec install-electron` in `apps/desktop` when it is missing (it honours
`electron_mirror` from `.npmrc`), and stops with this heading only if that
download fails. The exact pin in `desktop/package.json` hoists the package to
`node_modules/electron`; the binary unpacks under its `dist/`.

### 6. Login screen and 401s on first run

```
GET /api/auth/whoami            401
GET /api/store/agents           401
GET /llm/v1/models              401
[warn] 3 metadata call(s) failed during init (gateway may be unavailable)
[orchestrator:info] [navigate] /login (auth_cleared)
```

Expected for a fresh variant: `<dataDir>/auth-store/auth/` is empty, so there is no token.
The warning text blames the gateway, but gateway connectivity separately reports
`reachable` — it is an auth state, not a network fault. Sign in and these clear. A new
suffix means a new data dir means a new login.

### 7. Renderer dev-server port drifts

Vite takes 5173 and falls back to the next free port when something else holds it
(`Port 5173 is in use, trying another one...`). Read the actual port from `status` or the
desktop log rather than assuming.

### 8. Stale runtime lock

`<dataDir>/runtime/instances/<id>/runtime.lock` records `pid`, `port`, and
`process_started_at`. After a hard kill the file remains, but the runtime detects the dead
pid and reclaims the lock on next start — no manual cleanup needed. `doctor` reports
whether the recorded pid is alive.

### 9. Auth store: `resolves outside the allowed directory`

```
key_value.aio.errors.store.PathSecurityError: Path
'/Users/j/.cairnly-dev-ux495e/auth-store/auth/<key>.json' resolves outside the
allowed directory '/Users/j/.../.generated/dev-home/ux495e/auth-store'
```

The desktop then spins in `[orchestrator:warn] Login poll attempt N failed:
An internal error occurred.` — every `GET /api/auth/whoami` returns 500.

**Cause** — the auth store is a `py-key-value-aio` `FileTreeStore`. Its
collection metadata file `<dataDir>/auth-store/auth-info.json` embeds the
**absolute** collection directory. The one-time `~/.cairnly-dev-<suffix>` → in-repo
migration copies that file verbatim, so after relocation it still points at the
legacy home. `FileTreeStore` builds key paths from the metadata's `directory`
and containment-validates them against the current data root — every lookup
fails the check.

**Fix** — point `auth-info.json`'s `directory` field at
`<in-repo-home>/auth-store/auth`, then restart the runtime: the store caches
collection infos in memory, so a `--reload` code-change does not rebuild it.
`dev-stack.sh` migration now rewrites the field after copying, so fresh
worktrees are fixed at migrate time.

### 10. Port collisions between checkouts

54321 is the repo convention (`scripts/dev-desktop.sh` default), so parallel worktrees
collide. `pick_port` scans upward from `DESKTOP_RUNTIME_PORT` for a free port and records
the choice in `<state>/port`, which `status`/`stop`/`logs` all read back.

## Why not `scripts/dev-desktop.sh`

It is a good launcher and already implements attached mode, pidfiles, health waits, and
start/stop/status/logs. Four things make it unable to express this configuration:

1. **It clobbers the hosted URLs.** `load_env()` captures caller values, sources
   `infra.env` (which sets the hosted `RUNTIME_*` URLs), then re-exports
   `"${caller_...:-http://127.0.0.1:$PORT}"`. With no caller override the local defaults
   win, so the hosted values from `infra.env` are discarded. Hosted mode therefore
   requires pre-exporting all five URLs.
2. **It never starts hosted services.** They are not part of this repository;
   `START_SERVICES=1` is refused.
3. **The variant is hardcoded.** Both `start_runtime` branches pin
   the repo-root `variant.dev.json`, and on the default port it shells out to
   `pnpm run dev:runtime:attached`, whose script text sets `CAIRNLY_VARIANT_FILE` inline — an
   inline assignment beats any inherited environment. A unique variant cannot be injected
   from outside; every worktree lands on `~/.cairnly-dev`.
4. **`sync_deps` runs `pnpm install`**, which deletes the `ws` shims from §2.

Use `dev-desktop.sh` for a quick shared-identity stack. Use this skill for hosted services
in an isolated per-worktree identity. `stop` here is deliberately narrower than
`dev-desktop.sh`'s `free_runtime_port`, which kills whatever holds the port regardless of
owner — unsafe when several worktrees and a live install share the machine.

## Variant manifest anatomy

Generated at `.generated/variant.dev-<suffix>.json` (git-ignored) from the
tracked `variant.dev.json`:

```json
{
  "variant": "dev",
  "appName": "Cairnly Dev <suffix>",
  "appId": "com.cairnly.dev.<suffix>",
  "dataDir": "cairnly-dev-<suffix>",
  "runtimeCommand": "cairnly-local-runtime-dev-<suffix>",
  "cliCommand": "cairnly-dev-<suffix>",
  "cliPackageName": "cairnly-cli-dev",
  "electronUpdateChannel": "latest"
}
```

`dataDir` is the fallback identity when `CAIRNLY_HOME` is unset: it resolves to
`$HOME/.<dataDir>`, giving each variant a separate database, auth store, logs, MCP config,
and runtime instance locks. This skill pins `CAIRNLY_HOME` into the repo instead, so the
suffix still separates worktrees while the location stays inside the checkout — see
[Data dir relocation into the repo](#data-dir-relocation-into-the-repo). `appId` and
`appName` give each worktree its own window title, Dock entry, and
`~/Library/Application Support/<appName>` directory, so two checkouts can run side by
side.

Suffix resolution order: `CAIRNLY_DEV_SUFFIX` → newest existing
`.generated/variant.dev-*.json` (keeps login state across restarts) → 6-char SHA-256 of
the worktree path (stable per checkout, distinct across checkouts).

## Data dir relocation into the repo

All stack state lives at `.generated/dev-home/<suffix>/` instead of
`~/.cairnly-dev-<suffix>/`, so deleting a worktree cleans up completely and no per-checkout
state accumulates in `$HOME`.

### Mechanism: `CAIRNLY_HOME`, not `CAIRNLY_DATA_DIR`

Both stacks resolve the same way, and `CAIRNLY_HOME` is the single knob that moves
everything:

| | Python (`runtime/local_runtime/settings.py`) | TS (`runtime-bindings/src/node-runtime/runtime-bootstrap.ts`) |
| --- | --- | --- |
| home | `_cairnly_home()` → `CAIRNLY_HOME` else `Path.home()/f".{dataDir}"` | `cairnlyHomeRoot()` → `CAIRNLY_HOME` else `join(homedir(), '.<dataDir>')` |
| data | `_base_data_dir()` → `CAIRNLY_DATA_DIR` else `_cairnly_home()` | `runtimeDataRoot()` → `CAIRNLY_DATA_DIR ?? cairnlyHomeRoot()` |
| runtime | `_runtime_install_root()` → `CAIRNLY_RUNTIME_HOME` else home/`runtime` | `runtimeInstallRoot()` → `CAIRNLY_RUNTIME_HOME` else home/`runtime` |
| logs | home/`logs` | `runtimeLogRoot()` → `CAIRNLY_LOG_DIR` else home/`logs` |

Setting only `CAIRNLY_DATA_DIR` would move the databases but leave logs and the runtime
install root behind in `$HOME`. Setting `CAIRNLY_HOME` moves all of it, and leaving
`CAIRNLY_DATA_DIR` / `CAIRNLY_RUNTIME_HOME` / `CAIRNLY_LOG_DIR` **unset** is what keeps the Python and
Electron views in agreement — they both derive from the same root.

`exportEnvForChildren()` in `desktop/src/main/runtime/runtime-paths.ts` assigns
`process.env.CAIRNLY_DATA_DIR = dataDir`, which looks like it would clobber an override, but
`dataDir` comes from `runtimeDataRoot()` — the same env value it read — so an inherited
`CAIRNLY_HOME` is preserved and re-exported unchanged. Note `runtimeHomePaths()` memoises
into `_resolved`, so the environment must be correct before the main process starts; it
cannot be changed afterwards.

Also confirmed: BSD `env` applies `NAME=VALUE` assignments *after* `-u` unsets, so
`env -u CAIRNLY_HOME CAIRNLY_HOME=<repo path>` pins the value deterministically even when the
parent shell exported one.

### Why `.generated/`

- Already git-ignored (`.gitignore:134`), so relocating needs **no tracked-file change**.
  `up` verifies this with `git check-ignore` and refuses to start otherwise — a SQLite DB
  or auth token must never become committable.
- Release tooling only removes specific subdirectories (`.generated/runtime-bootstrap`,
  `.generated/runtime-binary` in `scripts/release.mjs`), never `.generated` wholesale;
  workspace `clean` scripts only remove `dist`.
- It is a **sibling** of the uvicorn `--reload` watch root (`apps/runtime`), so
  database writes do not trigger reload storms.

### Cost

Attached mode: **~300KB** — `cairnly.db` (94KB), `stream-sessions.db` (20KB),
`llm-providers.json` (LLM providers and API keys), `auth-store/`, `logs/`, `memory/`, ownership locks.

MANAGED mode would add **~440MB**: a prereq toolchain (`toolchain/versions` 304MB of
python/uv/node) plus `cache/downloads` (139MB). Attached mode disables prereqs entirely
(`ensure-runtime.ts` returns `{mode:'disabled'}` when `CAIRNLY_RUNTIME_URL` is set), which is
a second reason this skill always attaches. If you ever run managed mode against an
in-repo home, expect that download to land in the worktree.

### What still lives outside the repo

Electron's own `userData` cannot be relocated: `desktop/src/main/app/identity.ts` computes
`join(app.getPath('appData'), appName)` and calls `app.setPath('userData', ...)`, with no
env override — and `setPath` wins over Electron's `--user-data-dir` switch. On macOS that
is `~/Library/Application Support/<appName>` and holds window state, `electron-store`
data, and `mr-checkouts/`. `clean --all` removes it, deriving the path from the variant
manifest's `appName`.

### Migration

`up` copies an older `~/.cairnly-dev-<suffix>/` into the in-repo home once, skipping
`runtime/` (the regenerable 440MB), and **never deletes the source**. It runs after
`do_stop` so no database is mid-write — important because SQLite `-wal`/`-shm` files must
be copied together with the `.db`. `clean --all --yes` removes the leftover afterwards.

### Deletion guards

`clean` prints its targets and exits without deleting unless `--yes` is given, and refuses
outright to `rm -rf` a `CAIRNLY_DEV_HOME` outside `.generated/` — verified
against `CAIRNLY_DEV_HOME=$HOME`, which is rejected even with `--yes`.

## Gotcha: structlog quotes values containing spaces

Log parsing must survive repo paths with spaces. Once the home moved inside this worktree
(`.../cairnly · Create a branch off origin-master, .../dev-home/ux495e/cairnly.db`), the daemon
start line changed shape:

```
db=/Users/j/.cairnly-dev-ux495e/cairnly.db detached=False            # unquoted, no spaces
db='/Users/j/... cairnly · Create .../cairnly.db' detached=False     # quoted, has spaces
```

structlog quotes values that contain spaces. A `grep -oE "db=[^ ]+cairnly\.db"` pattern
silently returns nothing on the second form, which quietly disabled the isolation check;
naively capturing to the next ` key=` boundary instead yields a value wrapped in quotes,
which then fails a prefix comparison and reports a false `LEAK`. The fix parses up to the
next ` key=` token and strips matching surrounding quotes. When a safety check cannot
produce an answer, report `UNKNOWN` — never skip silently.

## Layout

```
.generated/                       # git-ignored
├── variant.dev-<suffix>.json                   # identity manifest
├── dev-stack/<suffix>/                         # launcher state
│   ├── port                                    # chosen runtime port
│   ├── runtime.pid  desktop.pid                # for scoped stop
│   └── runtime.log  desktop.log                # for logs / status parsing
└── dev-home/<suffix>/                          # CAIRNLY_HOME — all stack state (~300KB)
    ├── cairnly.db  stream-sessions.db (+ -wal/-shm)  llm-providers.json
    ├── auth-store/                             # survives restarts, keeps login
    ├── logs/  memory/  workspaces/  mcp.json
    ├── data-meta.json
    ├── .runtime-owner.lock  .cairnly.db.runtime-owner.lock
    └── runtime/instances/<id>/runtime.lock     # pid + port + db_path

~/Library/Application Support/<appName>/        # Electron userData (not relocatable)
~/.cairnly-dev-<suffix>/                            # pre-relocation home; migration source
```
