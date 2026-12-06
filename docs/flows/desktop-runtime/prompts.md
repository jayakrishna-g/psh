# Workspace prompt files

Reusable prompts live in `.cairnly/prompts/<name>.prompt.md`. Start a chat message
with `/name` to run one, optionally followed by extra instructions. Desktop
shows workspace prompts in the `/` picker and refreshes discovery whenever it
opens. The runtime reads the current file at submission, so edits and deletions
take effect without restarting. Typed slash invocations also work through other
runtime clients.

For example, `.cairnly/prompts/review.prompt.md`:

```markdown
---
name: review
description: Review the current changes
argument-hint: files or areas to focus on
---
Review the changes for correctness and missing tests. Report actionable issues
with file locations. Follow [project conventions](../../../CONTEXT.md).
```

Invoke it with `/review focus on authentication`. The Markdown body becomes
user-level model input, followed by the supplied arguments. The chat retains
the original slash invocation. Relative file references are interpreted from
the prompt file's directory by the agent; files are not automatically attached.

Frontmatter is optional. Supported fields are `name`, `description`, and
`argument-hint`; name defaults to the filename without `.prompt.md` and must
contain 1–64 lowercase letters, digits, or hyphens, starting with a letter or
digit. The current chat's model, mode, and permission policy remain in force.
Agent/model/tool overrides and a customization editor are not included.

Only direct `.prompt.md` children are discovered. Invalid, empty, oversized
(over 128 KiB), duplicate, reserved-command, and external-symlink files are
skipped independently. Built-in commands cannot be replaced. A prompt takes
precedence over a same-named skill in the slash picker. Unknown slash commands
remain unchanged. Expansion happens once and only for a leading slash command.

Owning code: `local_runtime/prompts/files.py`, `prompts/http_router.py`, and
`chat/turn/seed.py` (prompts) and `chat/turn/steering_delivery.py` (steered
messages) under `apps/runtime`; the Desktop composer owns picker
discovery and insertion.
