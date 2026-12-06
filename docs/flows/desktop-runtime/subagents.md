# Runtime subagents

The parent agent delegates focused work using `subagent` and a `subagent_type`.
`general-purpose` is always available when a subagent model is configured.
Children inherit the workspace backend, selected subagent model, Scratchpad
projection, personalization, tracing, and context compaction. Nesting remains
bounded to two levels.

Children use the parent's long-running request policy, so useful work does not
stop at the SDK default of 50 model requests. Ordinary tool exceptions become
tool error results that the child can act on; validation retries remain bounded.
Cancellation still stops the run. Context is compacted at the configured
threshold. A provider context-overflow error also triggers local compaction and
one retry of that request, without replaying completed tools or rotating the
parent's chat history. The original delegated task survives compaction. A failed
summary, a summary that does not shrink context, or a repeated overflow returns
an error to the parent. If a compacted step is interrupted and retried, the
child reapplies the summary it already made instead of requesting another.

Transient model connection errors, timeouts, and retryable provider errors retry
the interrupted model step. Each child run has its own recovery state; transport
and model retries share a limit of five sends per step. Child retry exhaustion
does not exhaust the parent's recovery budget. Completed commands and
other tool results remain in context and are not re-executed. An asynchronous
task stays running while recovering. Permanent errors and exhausted retries
return a failure to the parent. Recovery keeps the selected subagent model.

Parent and child model requests share `ModelConnectionWait`: after a transport
failure, the same credential-free endpoint probe distinguishes an outage from
a reachable but failing provider. Children wait while offline without spending
their five-send budget, and resume when the endpoint responds. A child waits at
most 10 minutes, then fails and returns the error to the parent. Stop cancels
the wait and the child a `subagent` call is still waiting for; a handed-off child
keeps running. A Runtime restart does not resume a child, and a child has no
automatic model fallback.

## Waiting and handoff

Like `execute`, a `subagent` call waits for its child for a bounded time, 60
seconds. A child that finishes sooner returns its result as the call's result.
Otherwise the child is handed off: it keeps running in the chat's task
registry, the call returns at once saying it continues in the background, and
the parent is subscribed to it, so the child's exit wakes the parent with a
task notification. **Send to background** on the subagent card hands it off
sooner; like a command's, it appears after three seconds and counts down
during the last 30 seconds. The card then reads **In background**. Without
task notifications (no chat, as for CLI callers) the call waits for the result
instead.

Every child starts through the task registry, so each has a Tasks row and a
Stop control. Stopping a child the call is waiting for returns that the user
stopped it. A parent run that pauses for tool approval shows the approval at
once; a handed-off child keeps running, and `check_subagent` and `answer_subagent`
still reach it after a workspace refresh rebuilt the agent. An approval
requested for the `subagent` call itself is not a failed delegation; the task
starts once approved.

The model sees `subagent` with three arguments: a short `description` (3–5
words) that the card and the Tasks row show, the `prompt` the subagent works
on, and `subagent_type`. It keeps `check_subagent`, `answer_subagent` and
`stop_subagent`. These rename upstream's `task`, `check_task` and
`hard_cancel_task`, whose `task` takes the whole assignment as its
`description`: in a chat, a Task is any background work, and `task_listen` and
`list_tasks` cover commands and subagents alike. opencode and DeepSeek Harness
name their delegation tool `subagent` and split the label from the prompt the
same way. Desktop still renders `task` calls in older chats. The Runtime
chooses the upstream async mode; `wait_tasks`, `list_active_tasks` and
`soft_cancel_task` are hidden.

A child's `ask_parent` question ends its parent's wait: the call returns the
question, and the parent replies with `answer_subagent`. A handed-off child's
question wakes the parent once per question; it answers the same way. When a
parent cannot reply, because it waits without a handoff path or has finished,
the question is answered at once with a notice saying so, instead of waiting
for the five-minute timeout.

A Runtime restart ends handed-off children. The card and the Tasks row then
read **Interrupted by restart**, and a parent that was watching the child is
told once; see the restart paragraph under background tasks in
[desktop-runtime.md](../desktop-runtime.md).

Lifecycle events use the async task handle's ID and reflect the child run,
including failure and cancellation. A delegation rejected before any child
runs, such as an unknown `subagent_type`, appears as a failed task. Runtime
stream snapshots carry delegated text, reasoning, tool results, and
waiting/compaction states, so a reconnect or renderer reload restores the panel
without dropping earlier turns' tasks. A task still active from a stream the
client stopped hearing from is shown as stopped. These snapshots are kept in memory and
are not written to the stream snapshot database. Failed partial model text is
rolled back;
completed commands remain visible and are not repeated. The panel exposes full
tool arguments and results in expandable rows. Child summaries use a separate
request budget and do not publish internal summary text into the panel.

## Commands

Subagents can run only bounded foreground commands with `execute`, in every
mode. They use the same workspace backend and bounded output as the parent,
with a 240-second hard timeout because children cannot hand commands to the
background. The main agent hands eligible commands off after 60 seconds.
`run_in_background`, `read_output`, `list_shells`, and `kill_shell`
are not exposed to children. Work requiring background execution must be
returned to the main agent. The main agent retains its mode's background tools.

A handed-off child is already subscribed; `task_listen(task_ids=[...])` can
also watch it alongside background shell IDs. The listener stays armed across
parent turns. A child completing, failing or being cancelled wakes the parent
with a synthetic message carrying a bounded result/error payload. A question
wakes it once and keeps the subscription armed. `task_listeners()` lists
subscriptions. Handed-off children retain the parent's policy and
foreground-only command tools, while their results travel through the task
registry instead of the original parent turn's closed stream. Model, mode, MCP and skill changes
retain running children and their registry; new delegations use the rebuilt
configuration. A failed configuration rebuild also preserves running children.
Chat close cancels and joins outstanding children.

- **Plan:** only validated read-only commands; no background processes.
- **Edit:** workspace/global permission rules apply. Allowed commands run;
  denied commands return an error. Other commands ask for explicit approval
  through the existing in-tool elicitation form. Declining, cancelling, or
  having no interactive client prevents execution. Approval covers that call
  only; use `.cairnly/permissions.json` for persistent rules.
- **Full Access (`dangerous-edit`):** commands run without approval, matching
  the parent mode.

When **Auto** is enabled, subagents share the parent's LLM reviewer, narrowed
permission rules, denial budget, audit log, and payload tracking. Commands that
need approval go through the same safety checks and model review as parent
commands. Explicit permission denials and Plan's read-only restriction still
win. Model denials return a blocked result; an exhausted budget or an unexpected
review failure uses the child's approval prompt. Human consent resumes that
call without another review. Missing or cancelled approval never runs the command.
Custom Markdown profiles use this same policy and remain foreground-only.

Dedicated file mutation tools remain unavailable to subagents. Commands can
modify files in Edit (with permission) and Full Access.

## Add a workspace subagent

Create `.cairnly/agents/agent-name.agent.md`:

```markdown
---
name: Test Runner
description: Runs focused tests and reports reproducible failures.
enabled: true
---
Inspect the project's test instructions. Run the tests relevant to the
assigned changes. Report the command, exit status, and failures. Do not
change application code unless the delegated task explicitly requests it.
```

The filename without `.agent.md` is the delegation ID (`agent-name` above).
An optional `id: test-runner` field overrides it. IDs must contain 1–64 ASCII
letters, digits, underscores, or hyphens, starting with a letter or digit.
`name` is an optional display label; `description` and a nonempty Markdown body
are required. `enabled: false` disables the profile. The built-in
`general-purpose` ID is reserved, and IDs are unique ignoring case.

Profiles are direct `.agent.md` children of `.cairnly/agents/`. They are loaded
when the runtime builds the chat agent; adding, editing, or deleting one
invalidates the cached agent so the next turn sees the new catalog. An active
child continues with the profile it started with. No restart is required.
Malformed, oversized (over 128 KiB), duplicate, or external symlink profiles
are skipped with a runtime log warning; valid siblings remain available.

This follows the [dotagents protocol](https://dotagentsprotocol.com/)'s
frontmatter-plus-Markdown profile idea using Cairnly's `.cairnly/agents/` layout.
Only `id`, `name`, `description`, and `enabled` are supported. It is not a full
protocol importer: profiles cannot select arbitrary models, tools, connection
commands, or permission overrides. Unknown fields are rejected to prevent
silently ignoring a requested restriction.

## Owning code

- `local_runtime/harness/capabilities/subagent/profiles.py`: profile discovery.
- `local_runtime/harness/capabilities/subagent/provider.py`: child capabilities.
- `local_runtime/harness/capabilities/subagent/foreground.py`: bounded wait and handoff.
- `local_runtime/harness/capabilities/subagent/tool_surface.py`: the tools the model sees.
- `local_runtime/harness/capabilities/subagent/ownership.py`: child lifetime and questions.
- `local_runtime/chat/task_records.py`: restart records of handed-off children.
- `local_runtime/harness/capabilities/subagent/runner.py`: child request recovery.
- `local_runtime/harness/capabilities/subagent/approval.py`: nested approvals.
- `local_runtime/harness/capabilities/builder.py`: registration and parent mode.
- `local_runtime/workspace/watch.py`: profile change discovery.
- `local_runtime/workspace/workspace.py`: cached-agent invalidation.

Paths above are relative to `apps/runtime/`.
