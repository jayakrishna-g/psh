## Agent skills

### Context discipline

Start with `CONTEXT.md` and `docs/README.md`, then open only the flow document
or focused flow page that matches the task. Do not bulk-read every file under
`docs/`; several package READMEs are reference material and should be loaded
only when needed.

Always verify docs against the owning code path before treating them as
authoritative.

### Repository layout

pnpm workspaces driven by Turborepo:

- `apps/desktop` (Electron), `apps/cli`, `apps/vscode-extension`
- `apps/runtime`: the Python local runtime, a uv project with its own
  `pyproject.toml` and `uv.lock`
- `packages/runtime-bindings`, `packages/localization`
- `packages/cairnly-sdk`: the desktop copy of the Python `cairnly_sdk`, pruned to what
  `apps/runtime` imports; an editable uv path dependency of the runtime
- `data/` (the runtime bundle only), `scripts/`, `tests/`, `docs/`

Hosted services (api-gateway, registry, marketplace, llm-proxy, web-client,
Supabase) are not in this repository. Do not add code that imports them.

### Commands

- `pnpm install` from the root.
- `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test` run through
  `turbo run`.
- Python: `cd apps/runtime && uv sync && uv run pytest tests/<area> -q`;
  `cd packages/cairnly-sdk && uv sync --extra dev && uv run pytest -q`.
- `apps/runtime` needs the ripgrep wheels first:
  `python3 -I scripts/build-ripgrep-wheels.py --out dist/cairnly-ripgrep`.

### Issue tracker

Issues live in GitHub Issues (`OWNER/cairnly`, a placeholder the owner must set),
worked with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the default five-label triage vocabulary. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context repo: read root `CONTEXT.md`, relevant `docs/flows/` index or
focused flow page, and `docs/adr/` when present. See
`docs/agents/domain.md`.

### Tests

Test what code does, not how its source reads. Do not add tests that read a
`.tsx`, `.ts` or `.css` file as text and match class names, markup or the order
of calls; render the component, call the function or drive the IPC handler.
`apps/desktop/tests/source-text-ratchet.test.mts` fails when a desktop
test file gains such assertions, and asks for its baseline to be lowered when
it loses them.
