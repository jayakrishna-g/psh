# Developing Cairnly — workspace instructions

Task-agnostic facts for working in this repo with a Cairnly agent session.

Also read the root `AGENTS.md` — it carries the repo's context discipline
(start from `CONTEXT.md` and `docs/README.md`, load only the matching flow
page, never bulk-read `docs/`) and pointers to the domain docs
(`docs/agents/*.md`). Cairnly does not auto-load that file; this pointer is the
reminder to read it once per session.

## This repository

- **Git**: hosted on **GitHub** at `OWNER/cairnly` (a placeholder the project
  owner must set; see `docs/agents/issue-tracker.md`). Use `gh`.
- **Issue tracker**: GitHub Issues (`gh issue …`). `#<number>` references,
  `Closes #<number>` auto-closes on merge.
- **PRs**: squash-merged — the PR title becomes the single commit subject, so
  it must be a complete conventional-commit line. See the `pr-workflow` skill.
- Default branch `main`.

## You are developing Cairnly itself

This is the **Cairnly Harness** repository: the runtime that is running you — the
agent session, its tool set (`harness/`), the skill discovery you just used, the
desktop app you may be attached to — is built from this code. 

Use these guidelines when developing the application:

- **Prefer OSS over hand-rolling from scratch.** Before building a new
  capability, compare against open-source implementations for
  inspiration — agent tooling, integrations, and UI patterns are all
  areas with established OSS precedent. A well-maintained upstream
  component is almost always more robust than a from-scratch equivalent.
- **The desktop UI is heavily inspired by ARC and DIA Browser.** When
  designing or reviewing renderer changes, those two browsers are the
  interaction-model reference points. Design decisions that diverge from
  their patterns need an explicit reason.


## Skill usage comes first

**Before responding to any task — including with a clarifying question, codebase
exploration, or a "quick check" — look for a skill that applies and invoke it.**
If it turns out to be wrong for the situation, you may set it aside, but the
check happens before any action.

Rules that matter here:

- **Process skills before implementation skills.** "Fix this bug" →
  `systematic-debugging` first, then domain skills. "Build/verify a change" →
  `test-driven-development` shapes the loop. Implementation skills
  (`emil-design-eng`, `shadcn`, `playwright-cli`, `pydantic-ai`, …) carry out
  the approach.
- **A skill exists → use it** rather than improvising from memory, even if the
  task feels small. Skills encode failures this repo has already hit (the
  `desktop-dev-stack` REFERENCE is nine failure modes observed here).
- **Do not trust memory of a skill's content** — read the current version.
- **Two sources, by design**: `.cairnly/skills/` is first-party (ours, wins name
  collisions); `.agents/skills/` is third-party, pinned by `apm.lock.yaml`
  (commit + sha256). Never hand-edit `.agents/skills/` — that drifts the
  lockfile; `apm audit --ci` gates it, and the fix is `apm install`.

## Initial setup (fresh clone)

Follow `docs/flows/local-development.md`: `pnpm install`, build the ripgrep
wheels, `uv sync` in `apps/runtime`, then start the stack with the
`desktop-dev-stack` skill. Electron's binary download and the dev-stack start
look like plain commands but have repo-specific traps that skill documents.

## Repo quirks that bite

- `cairnly-sdk` is pinned as an **editable path dependency** on `../../packages/cairnly-sdk`.
  Verify the venv resolves it from the repo
  (`python -c "import cairnly_sdk; print(cairnly_sdk.__file__)"`). The runtime's
  editable build no longer vendors `cairnly_sdk`, but a venv created before that
  can still hold a stale `<venv>/lib/python3.13/site-packages/cairnly_sdk` that
  shadows the editable install (`TypeError ... unexpected keyword argument`
  naming an SDK class). Remove that directory, or run
  `uv sync --reinstall-package cairnly-local-runtime`.
- The harness test suite has a pre-existing failure baseline on master. To
  check whether your change caused failures, diff the **failure set** against
  a stashed baseline, not the counts.
- Repo-root `infra.env` is tracked. Never commit secrets to it; read keys
  from the environment at runtime and never copy values into new files,
  commands, or logs.
- `pnpm install` under the repo root never downloads Electron's binary
  (Electron 42+ has no install script) and deletes the `ws` optional-peer
  shims the dev desktop needs — re-run the dev launcher after any dependency
  install.
