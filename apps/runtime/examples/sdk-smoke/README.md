# SDK smoke app

The smallest complete Cairnly agent SDK app: one prompt, one custom tool, one
answer. It doubles as the **CI check** — `CI VERIFY AGENT SDK` builds a
throwaway `cairnly-local-runtime` wheel and runs this app against it, so an SDK
change that does not build or does not run is caught during review.

Two ways to run it.

**Offline (no key, no account)** — this is what CI runs:

```bash
cd apps/runtime/examples/sdk-smoke
python run_smoke.py --scripted
```

**Against the real gateway and a real model:**

```bash
set -a; . <repo>/infra.env; set +a
CAIRNLY_LLM_ID=<model-id> python run_smoke.py
```

Exit status is 0 only if the tool actually ran and an answer came back. The
`[smoke]` lines say what happened either way.

| File | Role |
|---|---|
| `run_smoke.py` | The app: builds the agent, streams one turn, checks the result |
| `smoke_tools.py` | The custom tool (`word_count`), a plain top-level function |
| `scripted_gateway.py` | A scripted stand-in for the gateway, used by `--scripted` |

## What one turn proves

The app is small on purpose, but a passing run exercises the whole stack:

* `import cairnly_runtime` and `import local_runtime` resolve from the **installed
  wheel** (CI also asserts they come from `site-packages`, not a source
  checkout that happens to be on `PYTHONPATH`),
* the SDK starts its worker subprocess and a stdio **MCP child process** for the
  custom tool,
* the model asks for `word_count`, the tool runs, and its result travels back
  through the SDK into the next model request,
* the turn's text streams out as `AssistantMessage`s and closes with a
  `ResultMessage` carrying the chat id and usage.

## Why `--scripted`

A release gate must not depend on a model key, an account, or another service's
uptime: a flaky gate gets disabled, and then it protects nothing. So
`scripted_gateway.py` speaks the two gateway endpoints the runtime needs
(`GET /llm/v1/models`, `POST /llm/v1/chat/completions`) and scripts the turn.

The script is the assertion. It asks for `word_count` first, and then **only
answers if the request carries a tool result containing the count only the real
tool can produce** (`"words": 3` for `"hello cairnly sdk"`). A run that skipped the
tool, or lost its result, gets a 400 naming what was missing instead of a
passing grade — so the gate cannot pass on a stub.

Verified against real breakage, not just green runs: with
`pydantic-ai-skills==2.1.0` installed (which removed `SkillsDirectory`, a defect
this repo actually shipped once) the app fails with
`ImportError: cannot import name 'SkillsDirectory'`, which fails the verify job.

## How CI invokes it

`scripts/ci-agent-sdk-release.mjs` → `runSampleAppSmoke()`, on the
**verify path only** (`--skip-publish`, i.e. `make ci-verify-agent-sdk`). After
the throwaway wheels are built and their embedded config checked:

1. `uv venv` in a throwaway directory,
2. `uv pip install <the wheel just built>` from the managed index — the same
   resolution a user gets, so a dependency bound that is wrong at build time
   fails here,
3. an import check that both packages come from `site-packages`,
4. `python run_smoke.py --scripted`.

The two CI jobs split cleanly:

| Task | Pipeline | Runs |
|---|---|---|
| `CI VERIFY AGENT SDK` | feat (fallible) | build a throwaway version, then this app |
| `CI BUILD AGENT SDK` | beta (required) | build and publish only |

`--skip-smoke` (or `CAIRNLY_AGENT_SDK_RELEASE_SKIP_SMOKE=1`) skips the app on the
verify path and logs a warning that the wheel was not run. Local experiments
only — the verify job is where this check exists, so it must leave it on.

## Notes

- `smoke_tools.py` sits next to the app because the tool's MCP child process
  gets `PYTHONPATH` = the agent's cwd + workspace. Tool functions must be
  top-level and importable — no lambdas, closures or bound methods.
- Installing the standalone `cairnly-sdk` wheel into the same environment as
  `cairnly-local-runtime` breaks both: they ship the same `cairnly_sdk/` files. Use one
  wheel per environment.
