# Issue tracker: GitHub Issues

Issues and PRDs for this repo live in **GitHub Issues** on the project's
GitHub repository, written here as `OWNER/cairnly`. `OWNER/cairnly` is a placeholder:
the project owner must replace it with the real `<owner>/<repo>` slug in this
file, `AGENTS.md` and the `.cairnly/skills/` that reference it.

## Access

Use the `gh` CLI (authenticate once with `gh auth login`; the token lives in
the OS keyring — never write tokens into files or logs):

```bash
gh issue list                          # open issues
gh issue view <number>
gh issue create --title "..." --body-file desc.md --label "bug,needs-triage"
gh issue edit <number> --add-label "ready-for-agent" --remove-label "needs-triage"
gh issue comment <number> --body "..."
gh issue close <number>
```

Inside a clone `gh` resolves the repository from the git remote; elsewhere,
pass `--repo OWNER/cairnly`.

## Conventions

- Create new issues in this repository; write titles in imperative mood and
  keep them searchable.
- Use the triage labels in `docs/agents/triage-labels.md` for triage state.
- When a skill says "publish to the issue tracker", create or draft a GitHub
  issue in this repository.
- When a skill says "fetch the relevant ticket", read the matching issue by
  number, such as `#248`.
- Reference issues in commits and PR descriptions as `#<number>`; put
  `Closes #<number>` in the PR description to auto-close on merge to the
  default branch.

## Required fields

Use the repository's defaults unless the user provides a more specific
workflow in the current task. If a decision (labels, milestone, assignee)
cannot be inferred from local repo context, ask the user rather than guessing.
