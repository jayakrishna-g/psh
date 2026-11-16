# Desktop Stack

`desktop` contains the local runtime, Electron desktop app, CLI, VS Code
extension, and the shared runtime-bindings package.

## Hybrid Local Development

Most desktop work does not require local Docker services. Run the local
runtime and point it at the hosted gateway and registry, and at a Supabase
project for sign-in (see [Auth Notes](#auth-notes)).

To run the attached runtime and Desktop against the hosted services named in
`infra.env` / `.env.local`, run this from the repo root:

```bash
./scripts/dev-desktop.sh start
```

The hosted services themselves run outside this repository.

Terminal 1:

```bash
# from the repo root
pnpm install

export RUNTIME_API_GATEWAY_URL=http://localhost:8000
export RUNTIME_REGISTRY_URL=http://localhost:8001
# Sign-in: local Supabase (`supabase start`, below) or your deployment's project.
export RUNTIME_SUPABASE_URL=http://127.0.0.1:55321
export RUNTIME_SUPABASE_ANON_KEY=<anon key from `supabase status`>
export ZOD_MESH_SECRET=dev-mesh-secret-CHANGE-ME

pnpm run dev:runtime
```

Terminal 2:

```bash
pnpm run dev:desktop
```

To exercise sidebar update states without publishing a packaged build, run
`pnpm run dev:desktop:updater` and call
`window.electronAPI.updaterSimulate(...)` from Electron DevTools. The focused
workflow and state examples are documented in
`docs/flows/local-development/desktop.md`.

Or attach desktop and CLI to a runtime you started on a stable port:

Terminal 1:

```bash
pnpm run dev:runtime:attached
```

Terminal 2:

```bash
pnpm run dev:desktop:attached
```

Terminal 3:

```bash
ZOD_RUNTIME_URL=http://127.0.0.1:54321 pnpm --filter zod-cli-beta run dev -- login
ZOD_RUNTIME_URL=http://127.0.0.1:54321 pnpm --filter zod-cli-beta run dev -- chat
```

For VS Code extension work, build or watch the extension from the repo root
and launch an Extension Development Host:

```bash
pnpm --filter zod-vscode-extension-beta run build
pnpm --filter zod-vscode-extension-beta run watch:extension
pnpm --filter zod-vscode-extension-beta run watch:webview
```

The runtime owns auth and gateway calls. The desktop app, CLI, and VS Code
extension should talk to the runtime, not directly to the gateway or Supabase.

## Analytics

The renderer sends product analytics to PostHog Cloud only when built with
`VITE_POSTHOG_PROJECT_TOKEN` set; without it analytics is off and no PostHog
requests are made. `VITE_POSTHOG_HOST` defaults to `https://us.i.posthog.com`
(EU: `https://eu.i.posthog.com`, the only other host the renderer CSP allows).
Autocapture and session recording are off; only allowlisted events leave.

## Auth Notes

Sign-in is Supabase Auth. The runtime runs the PKCE flow itself: its
`/api/auth/login` page sends the browser to Supabase (GitHub, Google or an
emailed link), Supabase returns to the runtime's `/api/auth/callback` on its
loopback port, and the runtime exchanges the code and keeps the session. Only
the local runtime refreshes the session; SSH remote runtimes and the embedded
web-client are handed each new access token.

The runtime reads the project from `RUNTIME_SUPABASE_URL` and
`RUNTIME_SUPABASE_ANON_KEY` (or `SUPABASE_URL` / `SUPABASE_ANON_KEY`). The
anon key is a public client key; never give the runtime the service-role key.
Without both values the runtime starts but refuses sign-in; a non-dev runtime
refuses to start.

For local auth work, run Supabase from the repo root, which uses
`../supabase/config.toml`, its migrations and `seed.sql`:

```bash
cd ..            # repo root
supabase start   # API on http://127.0.0.1:55321
supabase status  # prints the API URL and the anon key
```

`config.toml` already allows `http://127.0.0.1:*/api/auth/callback` as a
redirect, so any runtime port works. GitHub and Google sign-in need
`SUPABASE_AUTH_EXTERNAL_GITHUB_CLIENT_ID`/`_SECRET` and
`SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID`/`_SECRET` in the environment of
`supabase start`; emailed sign-in links land in the local Inbucket at
`http://127.0.0.1:55324`.

The local Supabase stack runs on the 553xx ports, not Supabase's 543xx
defaults, so it does not clash with the attached dev runtime on 54321.

## Tests

Run focused tests from the repo root:

```bash
pnpm run --workspace=runtime-bindings test
pnpm --filter zod-cli-beta run test
pnpm --filter zod-desktop-client run test
pnpm --filter zod-vscode-extension-beta run test

cd runtime
uv run pytest
```

For runtime API/protocol changes, run runtime tests plus runtime-bindings tests.
For desktop/CLI/VS Code UI changes, run the package-local Node tests and add
runtime tests only when the runtime contract changes.
