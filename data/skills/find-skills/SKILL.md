---
name: find-skills
description: Find and install Official skills from the Cairnly Marketplace when the user asks "is there a skill for X", "find a skill that can…", or wants to extend what you can do. Only Marketplace skills may be offered or installed.
---

# Find Skills

Skills are packages of instructions, scripts and references that extend what
you can do. Official skills in the Cairnly Marketplace are our own or reviewed
and approved by the Cairnly team.

## When to use this

- The user asks whether a skill exists for a task, or asks you to find one.
- A task would clearly benefit from specialised guidance you don't have
  (a file format, a framework, a company workflow) and the user is open to
  adding a skill.

Don't look for a skill for things you can already do well.

## How to find and install one

This skill has two scripts in `scripts/`. Run them with `run_skill_script`,
`skill_name: "find-skills"`, and the exact `script_name` below. `args` keys use
hyphens, with no leading `--`.

1. **Search**: `script_name: "scripts/search.py"`, `args`:
   - `"query"`: a few keywords for the task, e.g. `"pdf forms"`,
     `"react performance"`, `"code review"`.
   - `"workspace-root"`: the absolute path of the current project (the
     directory your file and shell tools work in), so it can say what's
     already installed here.

   It prints JSON with at most 8 `skills`. When `more_available` is true,
   refine the query. On failure it prints an `error`.
2. Show the user the best one to three matches: name, one-line description,
   author, and whether it is already installed. If nothing fits, say so.
3. **Install**, if the user wants one whose `install` is `"scripts/install.py"`:
   `script_name: "scripts/install.py"`, `args`:
   - `"skill-id"`: its `skill_id` from the search.
   - `"target"`: `"workspace"` for this project (the default) or `"global"`
     for every project.
   - `"workspace-root"`: the current project's absolute path (needed for
     `"workspace"`).

   The user approves the install before it runs. For a skill marked
   "Store only", tell the user to install it from the Marketplace in the Cairnly
   app.
4. Relay the script's one-line result. `Installed …` means it's available from
   the user's next message; `Not installed: …` explains why.

## Rules

- Only offer and install skills returned by `scripts/search.py`.
- Never install skills any other way: no `npx skills`, no skills.sh, and no
  downloading or copying skill folders from GitHub or other sites. Those
  skills haven't been reviewed.
- If the user wants a skill that isn't in the Marketplace, suggest they ask
  the Cairnly admins to review and add it.
- If a search or install fails, pass on the message you get back; don't retry
  in a loop. If `run_skill_script` isn't available, tell the user to find
  skills in the Marketplace in the Cairnly app.
