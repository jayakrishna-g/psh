# Hooks

Your own commands, run at four points in a turn. Nothing is enabled by
default: with no config file the agent loop is byte-for-byte what it was.

## Where they live

Two files, the same pair skills use. Both are read, global first, so a project
adds to what a machine already does rather than restating it.

```
~/.cairnly/hooks.json             # every workspace
<workspace>/.cairnly/hooks.json   # this project
```

## Shape

Deliberately the same as Claude Code's and Codex's, so a hook can be moved
across unchanged — Codex reads the identical shape from `~/.codex/hooks.json`,
sends the same snake_case payload, and returns the same camelCase
`hookSpecificOutput`.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "execute",
        "hooks": [{"command": "./.cairnly/guard.sh", "timeout": 10}]
      }
    ],
    "UserPromptSubmit": [
      {"hooks": [{"command": "echo \"Ticket: $(git branch --show-current)\""}]}
    ]
  }
}
```

`matcher` is read the way Claude Code reads it, so one can be copied across:

| Matcher | Meaning |
| --- | --- |
| `*`, `""`, or omitted | Everything |
| `Bash`, `Edit\|Write`, `Edit,Write` | Exact name, or a list |
| `^Notebook`, `mcp__memory__.*` | Regular expression, **unanchored** |

Cairnly's own tool names are the ones to match on: `execute` and
`run_in_background` for shell commands, `write`, `edit`, `read`, `ls`, `glob`,
`grep`. A matcher written for the file tools' old names (`write_file`,
`edit_file`, `hashline_edit`, `read_file`) still matches them, but the
`tool_name` a hook is told is the current one. Tools from servers in
`mcp.json` are named `mcp__<server>__<tool>`, as in Claude Code, so
`mcp__memory__.*` matches every tool of the `memory` server. MR Hub's tools are
`mr_hub__<tool>`. When in doubt, match `*` and have the hook log `tool_name`.

The tool events match on the tool name; `SessionEnd` matches on why the chat
ended; `UserPromptSubmit` has nothing to match and always fires.

## The four events

| Event | When | Can it stop anything? |
| --- | --- | --- |
| `UserPromptSubmit` | A prompt arrives, before the agent is built | Yes — the turn never starts |
| `PreToolUse` | A tool is about to run | Yes — the tool does not run |
| `PostToolUse` | A tool has run | It can send the model back to try again |

A call refused by `PreToolUse` never reaches `PostToolUse` — there is no result
to inspect.
| `SessionEnd` | A chat is closing | No — it cannot stop a chat closing |

## What a hook is told

A JSON object on stdin, snake_case. Always `hook_event_name`, `session_id`,
`cwd`, `permission_mode` (Cairnly's harness mode — `edit`, `plan`,
`dangerous-edit`) and `model`, plus
`prompt` for `UserPromptSubmit`; `tool_name`, `tool_input` and `tool_use_id`
for the tool events; `tool_result` as well for `PostToolUse` (also sent as
`tool_response`, for hooks written against the older name); and `reason` for
`SessionEnd`.

```bash
#!/usr/bin/env bash
# Refuse anything that would delete the machine.
command=$(jq -r '.tool_input.command')
if [[ "$command" == *"rm -rf /"* ]]; then
  echo "refusing: that deletes the machine" >&2
  exit 2
fi
```

## What a hook can say back

| Exit code | Meaning |
| --- | --- |
| `0` | Carry on. Anything on stdout becomes context for the turn. |
| `2` | Stop. stderr is the reason, and the model is told it. |
| anything else | A broken hook: reported in the logs, turn continues. |

A hook that prefers to be explicit can print JSON instead. It is read whatever
the exit code was, so a hook may both print a reason and exit 2.

```json
{"decision": "block", "reason": "no network calls in this repo"}
{"continue": false, "stopReason": "build is broken"}   
{"systemMessage": "shown to you, not to the model"}
{"hookSpecificOutput": {"hookEventName": "PreToolUse",
                        "permissionDecision": "allow|deny",
                        "permissionDecisionReason": "why"}}
{"hookSpecificOutput": {"hookEventName": "PreToolUse",
                        "updatedInput": {"command": "npm test -- --ci"}}}
{"hookSpecificOutput": {"hookEventName": "PostToolUse",
                        "updatedToolOutput": "<redacted>",
                        "additionalContext": "note for the model"}}
```

`updatedInput` rewrites the call instead of refusing it; `updatedToolOutput`
replaces what the model is shown, which is how you redact a secret out of a
tool result. `additionalContext` is attached next to the tool's result, from
either a `PreToolUse` or a `PostToolUse` hook.

`continue: false` asks for the whole turn to stop. From inside a tool call the
strongest thing available is to refuse that call and tell the model why, so
that is what it does here — the turn is not killed outright the way it is in
Claude Code.

JSON carrying none of those control keys is treated as ordinary output, so a
hook that pipes through `jq` does not have its result eaten.

## When changes take effect

`UserPromptSubmit` and `SessionEnd` read the config each time they run, so an
edit applies to your next message. `PreToolUse` and `PostToolUse` are read when
the chat's agent is built, the same moment its tools are decided — so adding or
changing a tool hook applies to the next chat, not the one already open.

## The edges worth knowing

- **Hooks run in a scrubbed environment.** `PATH`, `HOME` and your own
  variables are there; Cairnly's `CAIRNLY_*` identity and storage variables are not.
  This is the same environment agent shells get.
- **Hooks for one event run together**, not one after another. A deny beats an
  allow however they finished, every `additionalContext` is kept, and for
  replacements the last one wins — nothing orders them, so do not write two
  hooks that both rewrite the same thing.
- **A hung hook is killed**, not waited on — 600s by default, 30s for
  `UserPromptSubmit`, and `SessionEnd` shares a 1.5s budget across all its
  hooks (raised up to 60s if one asks for longer). A killed hook is reported
  as broken, not as a block: we do not know what it would have decided.
- **A broken hook never wedges the agent.** Only exit code 2 stops anything.
- **A broken config is skipped, not fatal.** An unknown event name, a hook with
  no command, a stray comma — each is logged and ignored, and the rest of the
  file still loads.
- Hooks are commands you wrote, running with your privileges. Cairnly does not
  sandbox them.
