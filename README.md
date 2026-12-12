# psh

psh is an open-source AI assistant for coding and everyday work that runs on
your desktop. Its agents work in your own folders and on your own machines,
with whichever models you choose.

- **Bring your own model.** Supported providers include OpenAI, Anthropic,
  Google Gemini, Groq, OpenRouter, DeepSeek, Moonshot, Alibaba Model Studio,
  Zhipu and SiliconFlow. You can also run local models through Ollama or
  LiteLLM, or use any OpenAI-compatible endpoint.
- **No account needed.** Chats, workspaces and settings stay on your machine.
  Signing in to psh Cloud is optional.
- **Work where the code lives.** Open folders on your computer, or connect
  another machine over SSH. psh starts a runtime on that machine, and the
  agent works there.
- **Extensible.** Add MCP servers, skills, custom agents and prompts to a
  workspace's `.psh/` folder. Runtime plugins are pip packages built on
  [pydantic-ai](https://ai.pydantic.dev) capabilities.
- **Background work.** Background tasks, subagents and scheduled tasks keep
  running while you do something else.
- **One runtime, several clients.** The desktop app, a terminal CLI and a VS
  Code extension all talk to the same local runtime.

psh runs on macOS, Windows and Linux.

## How it fits together

```text
 Desktop app (Electron)    CLI (Ink)    VS Code extension
            \                  |                /
             \_________ HTTP / WebSocket ______/
                               |
                  Local runtime (Python daemon)
       chats · workspaces · tools · MCP · skills · plugins
                               |
                  Model providers you configure
```

The runtime holds all the state and makes every model call. The clients only
display it, so a chat started in one client is there in all the others.

## Build from source

Requirements:

- Node 22 or newer, and pnpm 10. Running `corepack enable` installs the pinned
  pnpm version.
- Python 3.12 and [uv](https://docs.astral.sh/uv/).

```bash
git clone https://github.com/jayakrishna-g/psh.git
cd psh
corepack enable
pnpm install
pnpm build:ripgrep-wheels
(cd apps/runtime && uv sync)
```

To start the runtime and the desktop app together:

```bash
./scripts/dev-desktop.sh start
```

The script:

- serves the runtime at `http://127.0.0.1:54321`;
- opens the desktop app under the name `psh Dev`;
- writes logs to `logs/dev-desktop/`.

The same script also takes `status`, `logs` and `stop`. Once the app is open,
add a model provider in Settings.

Other ways to run it:

```bash
pnpm dev               # runtime and desktop app through Turborepo
pnpm dev:runtime       # runtime only
pnpm dev:desktop       # desktop app only, against a runtime already running
pnpm dev:cli           # terminal client
```

### Configuration

`config/infra.env` holds the development defaults. To override them, create
`.env.local` at the repository root. It is git-ignored and loaded after
`config/infra.env`. You only need it for optional psh Cloud features such as
sign-in. See [docs/flows/local-development.md](docs/flows/local-development.md).

## Repository layout

The repository is a pnpm workspace built with
[Turborepo](https://turborepo.com).

| Path | Package | What it is |
| --- | --- | --- |
| `apps/desktop` | `@psh/desktop` | Electron app (electron-vite, React) |
| `apps/runtime` | `@psh/runtime` | Python local runtime (uv project) |
| `apps/cli` | `psh-cli` | Terminal client (Ink) |
| `apps/vscode-extension` | `psh-vscode-extension` | VS Code extension |
| `packages/runtime-bindings` | `psh-runtime-bindings` | Runtime contracts, React hooks and Node helpers shared by the clients |
| `packages/sdk` | `@psh/sdk` | Python SDK used by the runtime |
| `packages/runtime-bundle` | `@psh/runtime-bundle` | Skills and the workspace template bundled with the runtime |
| `packages/localization` | | UI strings (en, zh-CN) |
| `scripts` | `@psh/scripts` | Development, CI, release and diagnostic tooling |
| `tests` | `@psh/e2e` | Integration and end-to-end tests that span several apps |
| `config` | | Version, build variants, `infra.env` and release prerequisites |
| `docs` | | Flow docs, architecture notes and design records |

## Development

```bash
pnpm build                    # build every workspace
pnpm typecheck
pnpm lint
pnpm test                     # JavaScript and TypeScript tests
pnpm test:ci                  # the full CI suite, including Python
pnpm test:ci --only=<suite>   # one CI subset, e.g. runtime-auth
pnpm --filter @psh/desktop test
```

To test only the runtime:

```bash
cd apps/runtime
uv run pytest tests/<area> -q
```

## Documentation

- [CONTEXT.md](CONTEXT.md): the project's vocabulary
- [docs/README.md](docs/README.md): an index of the docs
- [docs/flows/](docs/flows/README.md): how each part works, end to end
- [docs/flows/plugins.md](docs/flows/plugins.md): writing runtime plugins
- [docs/releasing.md](docs/releasing.md): building and publishing releases
