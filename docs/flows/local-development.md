# Local development

psh runs entirely on your machine. The runtime and the desktop app need no
account and no server. psh Cloud (sign-in, hosted models, shared chats) is an
optional add-on, configured with a few URLs. See
`local-development/hosted-dependencies.md`.

## Setup

```bash
corepack enable
pnpm install
pnpm build:ripgrep-wheels
(cd apps/runtime && uv sync)
```

`apps/runtime` resolves `psh-ripgrep` from `dist/psh-ripgrep` and `psh-sdk`
from `packages/sdk` (editable).

## Configuration

`config/infra.env` (tracked) holds localhost defaults and development
placeholders only. Put your own values in `.env.local` (git-ignored).

`scripts/dev-desktop.sh` sources `config/infra.env`, then `.env.local`. Values
already set in your environment take precedence over both.

Model providers are not configured here. Add them in the app's Settings; the
runtime stores them in its data folder.

## Running

- `./scripts/dev-desktop.sh start` starts the runtime, attached on port 54321,
  and the desktop app. Logs go to `logs/dev-desktop/`. The script also takes
  `stop`, `status`, `logs` and `supervise`.
- `pnpm dev` runs the runtime and the desktop app through Turborepo.
- `pnpm dev:runtime`, `pnpm dev:desktop` and `pnpm dev:cli` run one piece each.

More:

- `local-development/desktop-workspaces.md`: dev modes for each client.
- `local-development/hosted-dependencies.md`: connecting to psh Cloud.
