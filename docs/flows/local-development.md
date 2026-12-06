# Local development

This repository holds only the desktop half of Cairnly. The runtime and Desktop
call hosted services (API gateway, registry, marketplace, LLM proxy, web
client) and Supabase for sign-in; run those from the services repository or
point at hosted ones.

## Setup

```bash
corepack enable
pnpm install
python3 -I scripts/build-ripgrep-wheels.py --out dist/cairnly-ripgrep
(cd apps/runtime && uv sync)
```

`apps/runtime` resolves `cairnly-ripgrep` from `dist/cairnly-ripgrep` and `cairnly-sdk`
from `packages/cairnly-sdk` (editable).

## Configuration

`infra.env` (tracked) holds localhost URLs and development placeholders only.
Put your own values in `.env.local` (git-ignored), for example:

```bash
RUNTIME_SUPABASE_URL=https://<project>.supabase.co
RUNTIME_SUPABASE_ANON_KEY=<anon key>
RUNTIME_API_GATEWAY_URL=https://<gateway>
RUNTIME_REGISTRY_URL=https://<registry>
```

`scripts/dev-desktop.sh` sources `infra.env`, then `.env.local`; values already
in your environment win over both.

## Running

- `./scripts/dev-desktop.sh start` - runtime attached on port 54321 plus
  Desktop, logs under `logs/dev-desktop/`. `stop`, `status`, `logs` and
  `supervise` work as before. It never starts hosted services
  (`START_SERVICES=1` is refused).
- `pnpm dev` - runtime and Desktop through Turborepo.
- `pnpm dev:runtime`, `pnpm dev:desktop`, `pnpm dev:cli`.

More: `local-development/desktop-workspaces.md` (workspace-level detail) and
`local-development/hosted-dependencies.md` (which hosted URLs the runtime
reads).
