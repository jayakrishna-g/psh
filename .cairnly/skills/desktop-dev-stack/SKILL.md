---
name: desktop-dev-stack
description: Start, inspect, and stop the Cairnly desktop dev stack (Electron client + local Python runtime) in this repo against the hosted backend services, using a per-worktree unique variant so parallel checkouts do not collide. Use when asked to start/run/stop/restart desktop dev, run the local runtime against hosted services, attach Electron to a runtime, or when hitting runtime_storage_owned, DEV_MODE/--reload failures, data-dir collisions between worktrees, or the Electron "Could not resolve bufferutil imported by ws" load crash.
---

# Desktop dev stack (hosted services + local runtime)

Runs the Electron desktop client against a **locally-started runtime** that talks to the
**hosted** gateway/registry/auth services, in an identity isolated per worktree.

## Quick start

```bash
./.cairnly/skills/desktop-dev-stack/scripts/dev-stack.sh up      # start runtime + desktop
./.cairnly/skills/desktop-dev-stack/scripts/dev-stack.sh debug   # ...and expose the renderer over CDP
./.cairnly/skills/desktop-dev-stack/scripts/dev-stack.sh status  # health, ports, isolation
./.cairnly/skills/desktop-dev-stack/scripts/dev-stack.sh logs    # tail both
./.cairnly/skills/desktop-dev-stack/scripts/dev-stack.sh stop    # stop only what it started
./.cairnly/skills/desktop-dev-stack/scripts/dev-stack.sh doctor  # diagnose a failing start
./.cairnly/skills/desktop-dev-stack/scripts/dev-stack.sh clean   # delete this variant's state
```

`debug [port]` (default 9222) is `up` plus `--remoteDebuggingPort`, so the renderer
can be inspected with a real browser. It forwards the flag through the desktop dev
script, records the port, waits for CDP, and prints the attach command; `status`
then shows a `cdp:` line. Inspecting the UI that way — screenshots, console,
network, DOM — is the `electron-ui-debug` skill's job; this skill only exposes the
port. Never launch `electron-vite dev` by hand for this: it skips the isolation in
§4 below and boots with the live install's identity.

`up` is idempotent: it stops a previous stack from this skill, reclaims a runtime or
Electron window started by hand, migrates state from an older `$HOME` location, then
starts fresh. First start takes ~60s (dependency builds); later starts ~15s.

## All state lives inside the repo

Everything the stack owns — SQLite databases, auth store, logs, runtime locks — lives at
`.generated/dev-home/<suffix>/`, which `.gitignore` already excludes.
Deleting the worktree therefore cleans up completely, and no per-checkout state
accumulates in `$HOME`. Footprint is ~300KB.

`up` refuses to start if that path is not git-ignored, so a database or auth token can
never become committable. `clean` prints its targets and needs `--yes` to act; it will
only delete inside the generated tree unless `--all` widens it. See
[REFERENCE.md](REFERENCE.md) for how the relocation works and what still lives outside
the repo.

## Topology

Two processes, deliberately **attached** rather than managed:

```mermaid
graph LR
  E[Electron desktop<br/>unique variant identity] -->|CAIRNLY_RUNTIME_URL| R[local runtime<br/>uv, --reload]
  R -->|hosted| G[gateway / registry / Supabase<br/>hosted]
  R --> D[(.generated/<br/>dev-home/SUFFIX<br/>in-repo, git-ignored)]
```

Attached mode is required. Without `CAIRNLY_RUNTIME_URL` the desktop enters MANAGED mode,
spawns its own runtime, and fails with `runtime_storage_owned` if one already holds the
data dir. See [REFERENCE.md](REFERENCE.md).

## What the script handles

1. **Unique variant** — derives a stable suffix from the worktree path and generates
   `.generated/variant.dev-<suffix>.json`, so parallel checkouts get
   separate app IDs, data dirs, and window titles instead of colliding on `~/.cairnly-dev`.
   An existing generated variant is reused, preserving login state across restarts.
2. **Hosted services** — reads `RUNTIME_API_GATEWAY_URL`, `RUNTIME_REGISTRY_URL`,
   `RUNTIME_SUPABASE_URL`, `RUNTIME_SUPABASE_ANON_KEY`, `WEB_CLIENT_URL` from
   the tracked `infra.env`, and skips the local docker core stack entirely.
3. **`DEV_MODE=true`** — `infra.env` sets `DEV_MODE=false`, which breaks `serve --reload`.
4. **Environment isolation** — unsets the `CAIRNLY_*` / `PYAPP` family and pins `CAIRNLY_HOME`
   to the in-repo home, so the processes this skill launches never inherit a live
   install's identity or data-dir paths. `status` proves isolation by printing the
   runtime's resolved `db=` path.
5. **`ws` optional-peer shims** — reinstalls the pure-JS `bufferutil` /
   `utf-8-validate` shims that Electron's main bundle needs. Any `pnpm install` deletes
   them; `up` and `doctor` restore them.
6. **Scoped teardown** — `stop` kills only PIDs it recorded, and refuses to kill a
   foreign process holding the port. It never touches your live Cairnly install or other
   worktrees' runtimes.

## Relationship to `scripts/dev-desktop.sh`

The repo's `dev-desktop.sh` already does attached-mode start/stop/status/logs, but it
cannot express this configuration: it overrides `infra.env`'s hosted URLs with
`127.0.0.1` defaults, starts the docker core stack, hardcodes
`CAIRNLY_VARIANT_FILE=../variant.dev.json` inside the npm scripts it calls, and kills by port
on stop. Use it for the all-local docker stack; use this skill for hosted services in an
isolated worktree identity. Full comparison in [REFERENCE.md](REFERENCE.md).

## Overrides

| Variable | Default | Purpose |
| --- | --- | --- |
| `CAIRNLY_DEV_SUFFIX` | hash of worktree path | variant identity / home dir suffix |
| `CAIRNLY_DEV_HOME` | `.generated/dev-home/<suffix>` | where all stack state lives; must be git-ignored |
| `DESKTOP_RUNTIME_PORT` | 54321, else next free | attached runtime port |
| `SYNC_DEPS` | 0 | set to 1 to run `pnpm install` (then re-apply shims) |

## Expected on first run

The app opens on `/login` and the runtime logs 401s for `/v1/store/*` and
`/llm/v1/models`. A fresh variant has no stored credentials; this clears after sign-in
and is not a misconfiguration. The renderer dev server takes port 5173, or the next free
port if something else holds it — read it from `status`, do not assume.

## Never

- Do not kill processes by port alone; other worktrees and the live install run runtimes.
- Do not edit the tracked `variant.dev.json` to get a unique identity.
- Do not install the real native `bufferutil` package; it builds against system Node ABI
  and fails to load inside Electron.
- Do not copy values out of `infra.env` into new files — it is tracked and contains live
  credentials. Read keys from it at runtime instead.
- Do not point `CAIRNLY_DEV_HOME` at a path git does not ignore: `up` refuses to start, and
  `clean` refuses to delete anything outside the generated tree.
- Do not run the desktop without `CAIRNLY_RUNTIME_URL` (MANAGED mode) against an in-repo home
  — it would download a ~440MB prereq toolchain into the worktree.
