# psh desktop

The desktop half of psh: an Electron app, the Python local runtime it drives,
a terminal CLI and a VS Code extension, plus the TypeScript bindings they
share. Hosted services (API gateway, registry, marketplace, LLM proxy, web
client, Supabase) live in a separate repository; this one only calls them.

## Layout

A pnpm workspace driven by [Turborepo](https://turborepo.com). Internal
packages use the `@psh/` scope; the CLI, the VS Code extension and
`psh-runtime-bindings` keep the names they are published under.

| Path | Package | What it is |
| --- | --- | --- |
| `apps/desktop` | `@psh/desktop` | Electron app (electron-vite, React) |
| `apps/runtime` | `@psh/runtime` | Python local runtime (uv project) |
| `apps/cli` | `psh-cli` | Terminal client (Ink) |
| `apps/vscode-extension` | `psh-vscode-extension` | VS Code extension |
| `packages/runtime-bindings` | `psh-runtime-bindings` | Shared runtime contracts, hooks and Node lifecycle helpers |
| `packages/sdk` | `@psh/sdk` | Desktop copy of the Python `psh_sdk`, pruned to what the runtime uses |
| `packages/runtime-bundle` | `@psh/runtime-bundle` | Skills and the workspace template bundled into the runtime |
| `packages/localization` | | Renderer strings (en, zh-CN) |
| `scripts` | `@psh/scripts` | Dev, CI, release and diagnostics tooling |
| `tests` | `@psh/e2e` | Cross-app integration and end-to-end tests |
| `config` | | Version, variant manifests, `infra.env` and release prereq pins |
| `docs` | | Flow docs, architecture notes and design records |

## Requirements

- Node 22 and pnpm 10 (`corepack enable` picks up the pinned version)
- Python 3.12+ and [uv](https://docs.astral.sh/uv/)

## Getting started

```bash
pnpm install
pnpm build:ripgrep-wheels
(cd apps/runtime && uv sync)
pnpm build
```

Copy your Supabase project URL and anon key, and any hosted-service URLs, into
a git-ignored `.env.local`; `config/infra.env` holds only localhost placeholders.
See `docs/flows/local-development.md`.

```bash
pnpm dev               # runtime + desktop
pnpm dev:desktop       # desktop only, against a runtime you started
pnpm dev:runtime       # runtime only
./scripts/dev-desktop.sh start   # attached runtime on :54321 + desktop, with logs
```

## Checks

```bash
pnpm build                 # turbo run build
pnpm typecheck             # turbo run typecheck
pnpm lint                  # eslint over the whole repo
pnpm test                  # turbo run test (JS workspaces)
pnpm test:ci               # the full CI suite, Python included
pnpm test:ci --only=<suite>   # one CI subset, e.g. runtime-auth
pnpm --filter @psh/desktop test
```

Releases: see `docs/releasing.md`.
