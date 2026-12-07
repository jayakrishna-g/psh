# Bundled and authored skills

Use this page for default skill payloads, workspace initialization, or reusable
skill authoring. A skill is agent guidance loaded on demand; it is not a new
built-in CLI command or an automatic startup task.

## Default skills

`packages/runtime-bundle/runtime-bundle.json` selects canonical payloads under `packages/runtime-bundle/skills/`:

- `find-skills` discovers skills in the open ecosystem. Its pinned upstream
  source and license remain in the payload.
- `init` inspects the opened workspace and creates or refreshes
  `.psh/Agents.md`, preserving existing instructions and unrelated changes.
- `author-skill` turns a repeated workflow into a valid, discoverable skill
  in the workspace or, when requested, the runtime's global skills directory.
- `skill-submit` checks a skill folder against the Marketplace's rules, packs
  it into a zip and, once the user agrees, submits it for review as the
  signed-in user. Its standard-library Python helper is included.

They are available offline without a Marketplace install and are listed by
`GET /api/skills` with `scope: default`. Desktop's existing skill picker uses
that list. Select `/init`, `/author-skill` or `/skill-submit` there, or ask
the agent to use the skill by name. Loading the skill provides its instructions
and supporting resources; writes use the agent's normal tools and current
permission mode.

The build hook stages each selected payload into the runtime wheel's
`local_runtime/_bundled_data/` and includes canonical sources in the sdist.
The manifest records hashes for packaged payload files. There is no second
tracked payload tree under the runtime.

## Workspace initialization

`init` reads existing guidance, focused documentation, manifests, command
definitions, and representative source files. It writes only `.psh/Agents.md`
and its parent directory by default. The output covers the observed purpose,
navigation, architecture, commands, and conventions; it distinguishes commands
found in files from checks actually run. Empty and non-code folders get only
guidance justified by their contents. Repeated initialization updates missing
or stale guidance instead of appending another copy.

Runtime loads root `AGENTS.md`, `.psh/Agents.md`, and root `CLAUDE.md` together
and watches them for changes. The skill preserves complementary existing
guidance. It does not create MCP, permissions, prompts, or subagent defaults.

This follows the repository-analysis approach documented for
[Copilot initialization](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference#project-initialization-for-copilot)
and [Claude initialization](https://code.claude.com/docs/en/memory#project-instructions),
using psh's existing instruction path and refresh mechanism.

## Skill authoring destinations

Project skills default to `.psh/skills/<name>/SKILL.md`. Personal skills use
`<runtime data directory>/skills/<name>/SKILL.md`, with any user-scoped data
directory supplied to the workspace taking precedence. Workspace authoring uses
the existing Workspace root context. For global authoring, establish the active
runtime's configured destination rather than assuming `~/.psh`, especially for
beta/dev variants, custom data roots, and SSH runtimes. Cross-agent
`.agents/skills` destinations require that intent from the user.

The skill follows the [Agent Skills format](https://agentskills.io/specification):
matching directory/frontmatter names, descriptive triggers, a concise workflow,
and relative references to optional supporting files. Runtime watches and
rescans skill directories on changes. Installed duplicates of bundled names
lose to the bundle, so custom skills need distinct names. Bundled files remain
read-only defaults.

## Skills that build on another

A skill may name the skills it builds on in its frontmatter:

```yaml
metadata:
  requires:
    skills: ["artifact-base"]
```

For a bundled skill, `load_skill` delivers them ahead of it, once per
conversation: the four artifact skills (`artifact-reports`, `-slides`,
`-posters`, `-dashboards`) arrive with `artifact-base`, their shared rules and
references (Chinese text, charts, images). A base already loaded earlier in the
conversation, or hidden on this run, is not delivered again
(`CompactSkillsToolset._with_required_skills`). For any other skill, such as an
installed third-party one, `requires` stays advice in its text.

## Submitting skills

`skill-submit` first tells the user what it will do and what a skill needs to
be accepted (a root `SKILL.md` with a valid name and a description, scripts in
`scripts/`, no banned file types, the size limits, not already in the catalog
and not an AIF skill). Its helper, `scripts/prepare_submission.py`, then:

- **checks and packs** (no `submit`): the same rules the Marketplace enforces,
  with each problem stated; the zip goes to the user's Downloads. Nothing
  leaves the computer, so this step runs without approval.
- **submits** (`submit` with the user's `note`): reads the signed-in psh
  session from the runtime (`GET /api/auth/session-token`, never printed) and
  posts the zip, or the public GitHub / company GitLab link, to the web
  client's `/api/marketplace/submissions` as that user. It returns the
  submission's page. The skill confirms with the user before this step. Its
  script timeout is find-skills' 600 s.

When it can't submit (not signed in, or the web client unreachable) it opens
the web client's Submit page with `browser_open_tab` for the user to finish.
Every submission is still security-scanned and reviewed in Admin.

## Owning code and checks

- Selection and payloads: `packages/runtime-bundle/runtime-bundle.json`, `packages/runtime-bundle/skills/`.
- Build: `apps/runtime/runtime_bundle_build.py`, `hatch_build.py`.
- Reading and discovery: `local_runtime/runtime_bundle.py`,
  `local_runtime/skills/bundled.py`, `skills/toolset.py`, `skills/http_router.py`,
  and `workspace/capabilities.py` under `apps/runtime/`.
- Context and refresh: `local_runtime/workspace/workspace.py`, `workspace/watch.py`.
- Agent consumption: `local_runtime/chat/runtime_builder.py` attaches the skills
  toolset, including `load_skill` and `read_skill_resource`.

From `apps/runtime`, run the focused bundle, skill, and workspace checks:

```bash
uv run pytest tests/runtime/test_runtime_bundle.py \
  tests/workspace_templates/test_runtime_bundle.py tests/skills/ \
  tests/workspace/test_workspace.py tests/integration/test_file_watcher.py
```

These verify packaging selection, default discovery, and refresh
plumbing. They do not establish that a live model follows every instruction.
