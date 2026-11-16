# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`AGENTS.md`** at the repo root for agent-specific navigation rules.
- **`CONTEXT.md`** at the repo root.
- **`docs/flows/README.md`** to choose the one flow document or focused flow
  page relevant to the task.
- **`docs/adr/`** for ADRs that touch the area you're about to work in.

If any of these files do not exist, proceed silently. Do not flag their absence or suggest creating them upfront. Create or update them only when the user explicitly asks, or when a documentation-producing workflow resolves domain terms or architectural decisions.

## File structure

This repo is configured as single-context for now:

```text
/ 
|-- AGENTS.md
|-- CONTEXT.md
|-- docs/flows/
|-- docs/adr/
|   |-- 0001-example-decision.md
|   `-- 0002-example-decision.md
`-- src/
```

If the repo later needs multiple domain contexts, add a root `CONTEXT-MAP.md` that points to each context-specific `CONTEXT.md`, and update this file.

## Use the glossary's vocabulary

When output names a domain concept in an issue title, refactor proposal, hypothesis, or test name, use the term as defined in `CONTEXT.md`. Avoid drifting to synonyms that the glossary explicitly avoids.

If the concept is not in the glossary yet, either reconsider whether the term belongs in this project language or note the gap for a future domain-doc update.

## Flag ADR conflicts

If output contradicts an existing ADR, surface it explicitly rather than silently overriding it.
