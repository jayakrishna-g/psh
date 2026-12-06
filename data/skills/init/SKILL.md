---
name: init
description: Initializes or refreshes Cairnly workspace guidance by inspecting the project's files and writing .cairnly/Agents.md. Use when the user asks to initialize a workspace, run /init, set up Cairnly for a repository or folder, or update its agent instructions.
compatibility: Cairnly with workspace filesystem and command tools.
---

# Initialize a workspace

Inspect the workspace and leave concise, evidence-backed instructions that help
future Cairnly chats work there. This works for repositories, monorepos, empty
folders, and workspaces containing documents or datasets.

## Choose the target

- Use **Workspace root** from the Environment context. A Git root or the
  directory containing this bundled skill is not a substitute for that path.
- Write `<workspace>/.cairnly/Agents.md`, preserving that exact capitalization.
  Create `.cairnly/` when absent. Cairnly loads root `AGENTS.md`, `.cairnly/Agents.md`, and
  root `CLAUDE.md` together; avoid duplicating or contradicting them.
- Use the current permission mode and normal filesystem/command tools. In a
  read-only or Plan session, inspect and present the proposed content without
  claiming to have written it. Do not change permission settings to initialize.
- Initialization is an explicit task, not something to run whenever a workspace
  opens. A request to initialize authorizes creating the guidance file.

## Inspect before writing

1. Read existing `.cairnly/Agents.md`, root `AGENTS.md`, `CLAUDE.md`, and README or
   context indexes. Inspect relevant Copilot instructions and Cursor rules if
   present. Preserve maintained guidance and user customizations; verify facts
   in the owning files before incorporating guidance from another harness.
2. List files with the session's available filesystem tools, including relevant
   hidden project configuration. Keep the inventory bounded and exclude
   dependency, Git, cache, and build directories. Do not install extra utilities
   just to scan the workspace. Do not recursively read everything, generated
   artifacts, binaries, private keys, or secret-bearing files such as `.env`.
3. Read high-signal manifests, script definitions, CI configuration, and a few
   representative entry points. Identify what the project does, component
   ownership, important directories, and established conventions. For a large
   workspace, follow its indexes and summarize components before diving deeper.
4. Derive setup, development, build, test, lint, and format commands from actual
   definitions. Include the working directory and a focused test example when
   available. Distinguish commands found in files from commands actually run.
   Run cheap, relevant checks when practical; initialization alone does not
   require installing dependencies, starting services, or changing application
   code to make a command succeed.
5. For an empty or non-code workspace, describe the observed purpose and useful
   file organization. Omit invented stack details, commands, and conventions.
   Ask a focused question only if missing intent prevents useful guidance.

## Write useful instructions

Use [the workspace guide](references/workspace-guide.md) for the structure.
Adapt it to the workspace rather than leaving a generic scaffold.

- Cover purpose, navigation, verified commands, conventions, and practical
  change boundaries. Prefer specific paths and commands over general advice.
- Keep the file short, aiming for at most 120 lines. Link to existing focused
  documentation rather than copying it. State that command paths are relative
  to the workspace root and include any required `cd` steps.
- Preserve useful existing sections and edit only incorrect or missing parts.
  Repeating `/init` should converge on the same guidance, not append duplicate
  sections. If it is already accurate, leave it unchanged and say so.
- Create only the instruction file and its parent directory by default. Add
  skills, prompts, MCP configuration, or other files only when requested.
- Check the target for symlinks before writing; do not follow a link outside
  the intended workspace without the user's authorization.

## Verify and report

Read the final file, check that referenced paths and command definitions exist,
remove unfilled placeholders, and review the diff when Git is available.
Preserve unrelated edits. Report the file path, the facts it captures, and
which checks ran or could not run. Cairnly watches `.cairnly/Agents.md` and refreshes
workspace instructions for subsequent agent builds; this skill does not need
to rewrite root `AGENTS.md` or restart the application.

Examples: `/init` in an existing repository writes its observed architecture
and commands; “refresh the workspace instructions after the test migration”
updates the relevant command section while retaining project-specific rules.
