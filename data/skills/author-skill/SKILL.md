---
name: author-skill
description: Authors or updates a reusable agent skill with valid SKILL.md metadata, focused instructions, and supporting resources in the appropriate Cairnly skills directory. Use when the user asks to create a skill, save a repeated workflow as a skill, or improve an existing skill.
compatibility: Cairnly with workspace filesystem and command tools.
---

# Author a reusable skill

Turn a repeatable task into a discoverable skill that another chat can use
without this conversation. Use the user's request and established workflow
as the requirements; ask only for information that materially blocks authoring.

## Choose the destination

- Default to `<workspace>/.cairnly/skills/<name>/SKILL.md`, using **Workspace root**
  from the Environment context plus `.cairnly/skills`.
  Workspace skills belong with the project and can be shared through Git.
- For an explicit personal/global request, establish the runtime's configured
  global skills directory from available context or configuration, then write
  `<name>/SKILL.md` there. This path belongs to the runtime host and may vary by
  application variant, account, or data override. Do not guess `~/.cairnly`, use the
  Desktop client's home for an SSH workspace, or derive it from the bundled
  skill's own location. If the destination cannot be established, ask the user
  for the target directory before writing.
- Use `.agents/skills` or another harness's directory only when the user asks
  for that target. Never write into the application bundle or `data/skills`
  merely because this authoring skill is stored there.
- Keep the current permission mode. In read-only/Plan mode, produce a proposed
  skill with its intended path. Use normal filesystem/command tools for writes;
  global authoring does not change filesystem access permissions.

## Define the skill

1. Identify the repeated task, expected inputs and outputs, triggering requests,
   prerequisites, and failure cases. Use one or two concrete examples from the
   user's workflow. Keep project facts local unless they also apply globally.
2. Check existing skills and the destination before choosing a name. Update an
   existing skill in place only when requested; otherwise choose a distinct
   name. Bundled `find-skills`, `init`, and `author-skill` override installed
   duplicates, so a custom skill must not reuse those names.
3. Choose a descriptive name of 1–64 lowercase ASCII letters, digits, or
   hyphens. No leading/trailing hyphen or consecutive hyphens. The name must
   match its directory and frontmatter. Do not use user input as an unchecked
   path, and check symlinks before writing outside the intended destination.
4. Read [the authoring guide](references/authoring-guide.md) for a minimal
   template and review examples. Write UTF-8 `SKILL.md` with YAML frontmatter
   containing `name` and a non-empty `description` of at most 1024 characters.
   The description explains what the skill does and when to load it.
5. Write a concise workflow: inputs, ordered actions, verification, expected
   output, and handling of common failures. Make it usable without chat
   history. Avoid generic advice, machine-specific paths, credentials, and
   unsupported tool names. State dependencies only when needed.

## Add resources when they help

- Keep the main file focused, preferably under 100 lines. Put substantial or
  rarely needed detail in `references/` and templates in `assets/`; link each
  resource directly from `SKILL.md` with a skill-relative path.
- Add `scripts/` only for operations that need deterministic execution. Document
  arguments, working directory, runtime dependencies, and side effects. Validate
  inputs and run scripts on a small fixture through the normal command tools
  before relying on them. Avoid unnecessary dependencies or installation.
- Do not add empty resource directories, unrelated documentation, or a separate
  runtime registration manifest. Cairnly discovers skill folders from `SKILL.md`.
- Preserve unrelated files and useful customization when updating a skill.

## Validate and hand off

1. Re-read the saved files. Check YAML types, name/directory agreement, lengths,
   non-empty instructions, and all relative references. Remove placeholders and
   make sure the description distinguishes this task from neighboring skills.
2. If an existing skill validator is available, use it; do not install a new
   tool just to author an instruction-only skill. Otherwise inspect the format
   and use Cairnly's skill discovery after its filesystem refresh. Report validation
   limits rather than claiming an unavailable validator ran.
3. Walk through two representative requests and one request that should not
   trigger the skill. Check that steps use available tools, produce the stated
   outputs, and handle missing prerequisites. Exercise bundled scripts when
   present; a prose review alone does not prove a script works.
4. Report the skill's path, scope, purpose, example invocation, and checks run.
   Cairnly reloads skills on file changes; if the current turn's catalog is stale,
   confirm discovery in the next turn. Do not claim it loaded before checking.

Examples: “make our API review checklist a skill” creates a workspace skill;
“save my document editing workflow for all projects” creates a global skill
at the runtime-provided global destination.
