# Skill authoring guide

## Minimal structure

```text
review-api/
  SKILL.md
  references/          # Only when supporting detail is needed
  scripts/             # Only when tested executable helpers are needed
  assets/              # Only when templates or static inputs are needed
```

This small example is valid in a directory named `review-api`. Adapt it to
the observed project before saving; do not invent commands or paths.

```markdown
---
name: review-api
description: Reviews API changes for compatibility, authorization, and validation coverage. Use when reviewing an endpoint change or an API merge request.
---

# Review API changes

1. Read the requested diff and identify the affected routes and consumers.
2. Trace authentication, authorization, input validation, and error handling
   through the owning code. Inspect callers for compatibility assumptions.
3. Check existing tests and run the focused checks defined by the project.
4. Report actionable findings with file locations, evidence, and impact.
   State which checks ran and any behavior that remains unverified.
```

## Frontmatter

Use valid YAML between `---` lines. Required fields are `name` and
`description`, both strings. Quote scalars containing YAML punctuation or use
a folded block scalar. Optional standard fields are `license`, `compatibility`,
and `metadata` (a mapping of string keys to string values). Include them only
when meaningful; do not promise permissions through frontmatter.

The directory name must match `name`. Descriptions should mention recognizable
tasks, file types, or user phrases so the agent knows when to load the skill.
Avoid a description such as “helps with work,” which cannot guide selection.

## Instructions and resources

Explain what information to read, which decisions to make, what to produce,
and how to verify it. Include the failure modes that change the workflow.
Keep specific commands only when backed by the project or documented tool.
Use paths relative to the skill directory for resources and clarify any
workspace-relative paths used by the workflow.

Instructions are loaded on demand. Keep detailed examples or reference data
outside the main file and link to them directly. Do not require the agent to
read every reference for every invocation. Do not copy private transcripts,
tokens, local installation paths, or temporary observations into the skill.

## Review examples

For the API example above:

- Positive: “Review the authorization changes in this endpoint.” The skill
  should trace the actual permission boundary and identify relevant checks.
- Positive: “Check whether this API response change breaks callers.” The skill
  should inspect consumers and compatibility evidence.
- Negative: “Rename this CSS class.” The skill should remain unloaded.

Use cases grounded in the new skill's actual domain. When scripts are added,
test successful inputs and a relevant failure case, including whether an
existing output can be overwritten. State the test results separately from
instruction review.

The format follows the [Agent Skills specification](https://agentskills.io/specification).
