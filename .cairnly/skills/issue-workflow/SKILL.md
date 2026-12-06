---
name: issue-workflow
description: Work a GitHub issue in this repo end-to-end — triage with the triage labels, run the systematic-debugging phases to find the root cause, fix test-first under the TDD loop, verify against the failure baseline, and ship a PR that closes the issue. Use when asked to fix an issue or bug, work on issue #N, triage the backlog, or reproduce a reported problem.
---

# Issue-fix workflow (triage → root-cause → TDD → verify → PR)

Issues live in GitHub Issues (see `docs/agents/issue-tracker.md`).
**Methodology comes from the pinned process skills** — `systematic-debugging`
for finding the root cause, `test-driven-development` for the fix. Invoke them
at the steps below; this file carries only the repo specifics.

## 1. Understand

```bash
gh issue view <number> --comments   # reporter context lives in comments
```

Normalize the symptom into one sentence, then **dedupe before anything
else**:

```bash
gh issue list --search "<key symptom words>"
```

Duplicate → comment linking the canonical issue and close, or add the missing
detail there instead.

## 2. Triage (labels)

```bash
gh issue edit <number> --add-label "bug,ready-for-agent" --remove-label "needs-triage"
```

- Type: `bug` / `feature` / `chore` (plain labels).
- Triage state (see `docs/agents/triage-labels.md`):
  - `needs-info` → comment asking for the *specific* missing detail (in the
    reporter's language), then **stop**.
  - `ready-for-agent` → fully specified; proceed.
  - `ready-for-human` → comment why (judgment/credentials/design), **stop**.
  - `wontfix` → comment the reason, close.

## 3. Root cause (systematic-debugging)

Invoke the `systematic-debugging` skill and run its phases against this repo.
Do not propose or write a fix until its Phase 1 (root-cause investigation) is
complete — the reported symptom is a user's words, not a failing test you have
witnessed.

Repo-specific tools for its phases:

- **Reproduce** (Phase 1): for a UI issue, the `electron-ui-debug` skill
  attaches Playwright to the running renderer (screenshots, console, network);
  for runtime issues, read the runtime log under
  `.generated/dev-stack/*/runtime.log` or via `desktop-dev-stack
  logs`. A symptom you cannot reproduce makes the issue `needs-info` — comment
  exactly what was tried, **stop**.
- **Compare** (Phase 2): sibling code paths, similar features that work, prior
  fixes in `git log` for the area.
- **Hypothesis + instrument** (Phase 3): one falsifiable hypothesis at a time;
  instrument (a scoped test, a log line, a debug flag) rather than guessing.

**RED — write the reproducing test now**, in the suite owning the code, from
the confirmed root cause. It must fail **for the reported reason**:

| Code area | Tests live in |
| --- | --- |
| Runtime harness / agent backend | `apps/runtime/tests/harness/` |
| Runtime services (brief, mcp, llm, workspaces) | `apps/runtime/tests/<area>/` |
| Desktop main process | `apps/desktop/tests/*.test.mts` (+ `tests/e2e/`) |
| Runtime bindings | `packages/runtime-bindings/tests/` |

Run it scoped via `test-workflow`:

```bash
python3 .cairnly/skills/test-workflow/scripts/check_tests.py runtime -- tests/harness/test_<new>.py
```

Verify the failure is the **right** failure (TDD's red-check): the issue's
symptom, not an import error or an unrelated assertion. A passing "repro"
proves nothing — rewrite it until it fails correctly.

## 4. Fix (test-driven-development)

Invoke the `test-driven-development` skill; its red-green-refactor loop
governs this step. Write the **minimal** change at the root cause until the
reproducing test passes, then refactor with the suite green. If the "fix"
suppresses the symptom without the test flipping green, that is symptom
suppression — back to the debugging skill.

## 5. Verify no collateral

```bash
python3 .cairnly/skills/test-workflow/scripts/check_tests.py <affected targets>
```

Exit 0 required (`NEW 0`). Long suites (runtime) → run in background. Quote the
delta line in the PR's Testing section.

## 6. Ship (via `pr-workflow`)

- Branch `fix/<number>-<slug>` off `origin/master`; commit `fix(scope): … (#<number>)`.
- PR description: `Closes #<number>` in **Why** (auto-closes on merge); Testing
  section names the reproducing test and the root cause.
- After creating: `gh issue comment <number> --body "Fix up for review: <pr-url>"` —
  the issue stays open until merge; `Closes` handles the rest.

## Found a bug while working?

File it instead of silently fixing unrelated things:

```bash
gh issue create --title "<symptom>" --body-file d.md --label "bug,needs-triage"
```

Known live example: duplicate test-module basenames
(`tests/filesystem/test_http_router.py` vs `tests/workspace_templates/`) break
full-suite pytest collection — reported by `check_tests.py` as collection
errors on every run until fixed.
