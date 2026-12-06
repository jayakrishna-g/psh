# Writing .cairnly/Agents.md

Use only sections that help with the actual workspace. This is an outline to
adapt, not content to copy verbatim. All command and source paths in the
instructions refer to the workspace root unless a different directory is
stated. Markdown links from `.cairnly/Agents.md` to root files need a `../` prefix.

## Purpose

One or two sentences explaining what the workspace contains, its intended
users or outputs, and the languages or tools established by its files.

## Start here

Point to the README, glossary, or domain index that should be read first.
Route deeper reading by task so an agent does not load every document.
For example, an API change might start at the API flow and then the owning
router; a document task might start at the style guide and source material.

## Workspace map

Identify the few directories and entry points that matter. Describe ownership
and relationships, not a complete directory listing. In a monorepo, explain
which package owns a behavior and where its tests live. Check this against
source entry points rather than trusting a stale README.

## Commands

For each useful command, state:

- Its purpose and working directory.
- The exact invocation derived from a manifest, Makefile, or maintained CI job.
- Necessary setup documented by the project, with no copied secret values.
- Whether it was run during initialization and any observed limitation.

Prefer a focused test invocation alongside broad checks when the project
supports it. Do not claim that finding a command proves it passes. Omit this
section if the workspace has no executable workflow.

## Conventions and change boundaries

Record concrete conventions observed in configuration and representative
files: naming, formatting, generated sources, component ownership, and where
new tests or outputs belong. Preserve existing project rules. Keep personal
machine paths and incidental environment failures out of durable guidance.

## Validation

Describe the checks appropriate for common edits and distinguish local checks
from platform, integration, or deployment validation. Link to an existing
runbook for exceptional workflows instead of embedding a large checklist.

## Existing guidance

Root `AGENTS.md` and `CLAUDE.md` are already loaded by Cairnly. Keep new guidance
complementary. Do not copy path-specific rules from another harness into
workspace-wide instructions without keeping their scope explicit. If existing
rules conflict and intent is unclear, identify the conflict rather than
silently discarding either rule.

For an empty folder, a short purpose/navigation note is enough. Do not create
fictional directories or recommend an arbitrary language just to fill sections.
