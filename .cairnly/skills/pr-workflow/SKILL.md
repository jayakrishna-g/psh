---
name: pr-workflow
description: Commit, push, and open GitHub pull requests for this repo using the gh CLI, with the repo's PR template mechanically enforced on every PR. Use when asked to commit changes, push a branch, create/open a PR or pull request, prepare work for review, or fix a PR whose description does not match the template.
---

# PR workflow (gh + enforced template)

Every PR in this repo is created with `gh` and a description that fills
[`resources/pr-template.md`](resources/pr-template.md) completely. Enforcement
is mechanical, not stylistic: a validation script must pass before
`gh pr create` runs.

## Quick start

```bash
# 1. Branch off current master (conventional prefix)
git fetch origin && git checkout -b fix/<topic> origin/master

# 2. Commit — conventional style, matching repo history
git commit -m "fix(runtime): <subject>"

# 3. Rebase + verify before pushing
git fetch origin && git rebase origin/master   # run affected tests first

# 4. Compose the description FROM the template, then validate
cp .cairnly/skills/pr-workflow/resources/pr-template.md /tmp/pr-desc.md   # fill every section
./.cairnly/skills/pr-workflow/scripts/check_pr_description.py /tmp/pr-desc.md \
    --title "fix(runtime): <subject>"

# 5. Push and create (gh resolves the repository from the git remote)
git push -u origin fix/<topic>
gh pr create --title "fix(runtime): <subject>" --body-file /tmp/pr-desc.md

# 6. Verify
gh pr view --web   # or: gh pr list
```

## Prerequisites

- `gh` installed and authenticated — check with `gh auth status`.
  Install: `brew install gh`. Auth: `gh auth login` (token stored in the OS
  keyring — never write tokens into files, commits, or logs).
- The repository resolves from the git remote. For explicit targeting use
  `--repo OWNER/cairnly` (see `docs/agents/issue-tracker.md`).

## Template enforcement (non-negotiable)

The description must pass `scripts/check_pr_description.py` before creating
the PR. The script fails on:

1. Any `## ` section from the template missing, or sections out of order.
2. Leftover `<!--` guidance comments (fill the section, delete the guidance).
3. Any section empty after comments are stripped.
4. `## Testing` with no ticked checkbox — at least one verification method
   must be claimed.
5. `TODO` / `TBD` / `FIXME` placeholders.
6. With `--title`: a title that is not conventional-commit style.

Never delete or rename template headings to make validation pass. Never create
a PR that fails validation — fix the description or fix the work.

## Repo facts that shape the workflow

- **The project squash-merges.** All branch commits collapse into one commit
  whose subject is the **PR title**; commit bodies are dropped from history.
  The title is therefore the permanent record — make it a complete
  conventional-commit subject (`type(scope): what and why`, ≤ ~72 chars).
- **Commit style** (from history): `fix(runtime):`, `feat(desktop):`,
  `chore(skills):` — scope is the area, subject is imperative.
- **Issue links**: GitHub Issues (see `docs/agents/issue-tracker.md`);
  reference as `#<number>` in the `## Why` section, and `Closes #<number>` to
  auto-close the issue when the PR merges.
- **When the changes touch the UI.** If any diff touches renderer code
  (`apps/desktop/src/renderer/`, `*.tsx`, `*.css`), the PR's
  Testing section must include **before/after screenshots** of the affected
  screen captured from the running app. Use the `electron-ui-debug` skill
  (`dev-stack.sh debug`, attach over CDP, `screenshot`) — do not mock,
  screenshot-source, or capture from a standalone browser. Name the exact
  view(s) and state the change visible in each. If the change is
  behind a feature flag, show both states (flag on / flag off).
- **Tests with a failure baseline**: some suites have pre-existing failures on
  master. "No new failures" means the failure SET matches a stashed baseline,
  not that the count is zero.
- **Windows-sensitive changes**: follow the native Windows section of
  [test-workflow](../test-workflow/SKILL.md) and run root `make ci-test-win`
  against the committed revision being reviewed. In `## Testing`, record the
  SHA, native OS/architecture, selected groups and result, plus any skips or
  unavailable coverage. A local baseline or focused Windows run does not prove
  the full Windows selection, packaged installer or auto-update flow. Compare
  inherited failures on the same platform and scope.

## After creating

- Confirm the PR rendered correctly: `gh pr view` (check description
  sections survived markdown).
- Draft work: create with `--draft`; mark ready with `gh pr ready`.
- Updating an open PR: push to the same branch; if the description changed,
  re-run the validator and update with
  `gh pr edit <number> --body-file /tmp/pr-desc.md`.
