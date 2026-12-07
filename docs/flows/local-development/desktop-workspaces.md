# Desktop Workspaces Against Hosted Services

Hosted services are not part of this repository. Point the
runtime at hosted gateway/registry and a Supabase project for sign-in, then run only the runtime and the
client surface you are editing.

For deeper desktop/runtime ownership details, see
[../desktop-runtime.md](../desktop-runtime.md) and
[docs/desktop/stack-readme.md](../../desktop/stack-readme.md).

## Attached Dev Script

```bash
./scripts/dev-desktop.sh start
```

This starts the runtime in attached mode on `http://127.0.0.1:54321` and
launches Electron as `psh Dev`, reading hosted-service URLs from `config/infra.env`
and `.env.local`. It never starts hosted services.

## Managed Dev Mode

Managed mode lets desktop start or discover the runtime.

Terminal 1:

```bash
# from the repo root
ppnpm install

export RUNTIME_API_GATEWAY_URL=https://gateway.example.com
export RUNTIME_REGISTRY_URL=https://registry.example.com
# Sign-in: your Supabase project (or keep these in .env.local).
export RUNTIME_SUPABASE_URL=http://127.0.0.1:55321
export RUNTIME_SUPABASE_ANON_KEY=<anon key>
export PSH_MESH_SECRET=dev-mesh-secret-CHANGE-ME

pnpm dev:runtime
```

Terminal 2:

```bash
# Hosted web-client for desktop "Chat mode" (else it falls back to
# http://127.0.0.1:3000 and shows "Hosted chat unavailable").
export WEB_CLIENT_URL=https://psh.example.com

pnpm dev:desktop
```

### Update UI Simulator

The real Electron updater only runs in packaged builds. To test sidebar update
states without publishing an artifact, start Desktop with the development-only
simulator:

```bash
pnpm dev:desktop:updater
```

Open Electron DevTools and drive the production updater IPC path from the
console:

```js
await window.electronAPI.updaterSimulate({ status: 'checking' })
await window.electronAPI.updaterSimulate({ status: 'available', version: '26.709.1-beta.4' })
await window.electronAPI.updaterSimulate({ status: 'downloading', version: '26.709.1-beta.4', percent: 42 })
await window.electronAPI.updaterSimulate({ status: 'ready', version: '26.709.1-beta.4' })
await window.electronAPI.updaterSimulate({ status: 'not_available' })
await window.electronAPI.updaterSimulate({ status: 'error', error: 'Simulated feed failure' })
await window.electronAPI.updaterSimulate({ status: 'idle' })
```

The simulator handler is unavailable in packaged builds and in development
unless `PSH_DEV_UPDATER_SIMULATOR=1` is set.

## Attached Dev Mode

Attached mode starts the runtime on a stable port so desktop and CLI can use
the same manually managed runtime.

Terminal 1:

```bash
pnpm dev:runtime:attached
```

Terminal 2:

```bash
# Hosted web-client for desktop "Chat mode" (see Managed Dev Mode note).
export WEB_CLIENT_URL=https://psh.example.com

pnpm dev:desktop:attached
```

Terminal 3:

```bash
PSH_RUNTIME_URL=http://127.0.0.1:54321 pnpm --filter ./apps/cli dev -- login
PSH_RUNTIME_URL=http://127.0.0.1:54321 pnpm --filter ./apps/cli dev -- chat
PSH_RUNTIME_URL=http://127.0.0.1:54321 pnpm --filter ./apps/cli dev -- runtime status --json
```

## VS Code Extension

For VS Code extension work, build/watch the extension and webview from
the repo root, then launch an Extension Development Host from VS Code:

```bash
pnpm --filter ./apps/vscode-extension build
pnpm --filter ./apps/vscode-extension watch:extension
pnpm --filter ./apps/vscode-extension watch:webview
```

VS Code uses the same runtime bootstrap path as the other desktop clients. The
runtime is the process that needs hosted gateway/registry and Supabase
settings; the extension talks to the runtime and should not call the gateway
or Supabase directly.

## Tests

Run focused tests from the repo root:

```bash
pnpm --filter psh-runtime-bindings test
pnpm --filter ./apps/cli test
pnpm --filter @psh/desktop test
pnpm --filter ./apps/vscode-extension test

cd runtime
uv run pytest
```

For runtime protocol/API changes, prioritize `apps/runtime/tests/` and
`packages/runtime-bindings/tests/`. For client behavior changes, add the
package-local Node tests first, then run the runtime tests for the touched API
surface.
