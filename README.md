# Cairnly desktop

The desktop half of Cairnly: an Electron app, the Python local runtime it drives,
a terminal CLI and a VS Code extension, plus the TypeScript bindings they
share. Hosted services (API gateway, registry, marketplace, LLM proxy, web
client, Supabase) live in a separate repository; this one only calls them.

## Layout

| Path | What it is |
| --- | --- |
| `apps/desktop` | Electron app (electron-vite, React) |
| `apps/runtime` | Python local runtime (uv project) |
| `apps/cli` | Terminal client (Ink) |
| `apps/vscode-extension` | VS Code extension |
| `packages/runtime-bindings` | Shared runtime contracts, hooks and Node lifecycle helpers |
| `packages/localization` | Renderer strings (en, zh-CN) |
| `packages/cairnly-sdk` | Desktop copy of the Python `cairnly_sdk`, pruned to what the runtime uses |
| `data/` | Runtime bundle: bundled skills and the General workspace template |
| `scripts/` | Dev, CI, release and diagnostics scripts |
| `tests/` | Cross-package integration tests |
| `docs/` | Flow docs, architecture notes and design records |

## Requirements

- Node 22 and pnpm 10 (`corepack enable` picks up the pinned version)
- Python 3.12+ and [uv](https://docs.astral.sh/uv/)

## Getting started

```bash
pnpm install
python3 -I scripts/build-ripgrep-wheels.py --out dist/cairnly-ripgrep
(cd apps/runtime && uv sync)
pnpm build
```

Copy your Supabase project URL and anon key, and any hosted-service URLs, into
a git-ignored `.env.local`; `infra.env` holds only localhost placeholders.
See `docs/flows/local-development.md`.

```bash
pnpm dev               # runtime + desktop
pnpm dev:desktop       # desktop only, against a runtime you started
pnpm dev:runtime       # runtime only
./scripts/dev-desktop.sh start   # attached runtime on :54321 + desktop, with logs
```

## Checks

```bash
pnpm turbo run build typecheck lint test
(cd apps/runtime && uv run pytest -q)
(cd packages/cairnly-sdk && uv sync --extra dev && uv run pytest -q)
```

Releases: see `RELEASING.md`.
