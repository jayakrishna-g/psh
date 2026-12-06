# Desktop Runtime

Use this flow for the Electron desktop app, local runtime daemon, workspace
state, local chats, runtime MCP, skills, permissions, and runtime packaging.

For external ACP chat execution and the composer harness switcher, read
[External ACP chat harnesses](desktop-runtime/acp.md).

For auth response ordering, credential staging, and exclusive storage access,
read [Auth and Runtime daemon ownership](desktop-runtime/auth-and-daemon-ownership.md).

For outbound HTTP ownership and transport exceptions, read
[HTTP egress](desktop-runtime/http-egress.md).

## Components

- `apps/desktop/` is the Electron app.
- `apps/runtime/` is the Python local runtime daemon.
- `packages/runtime-bindings/` contains shared runtime client bindings.
- Shared client behavior belongs in `runtime-bindings`; Desktop chat streaming
  uses its browser-safe `/stream-manager`, `/socket`, and `/structured`
  entrypoints.
- `apps/cli/` and `apps/vscode-extension/` are additional
  local-client surfaces.

## Workspace MCP configuration

Runtime merges workspace MCP sources, with duplicate server names resolved
by this precedence (highest first):

1. An explicit custom `mcp_config_path` supplied when registering the workspace.
   Relative paths resolve from the workspace root. Passing a standard path
   listed below does not change its precedence.
2. `.cairnly/mcp.json`
3. `.mcp.json` at the workspace root
4. `mcp.json` at the workspace root

Distinct server names are combined; a duplicate replaces the entire server
entry. Workspace servers continue to override same-named global servers.
Both `mcpServers` and `servers` dictionaries are accepted; if both occur in
one file, `mcpServers` wins duplicate names. This supports the dictionary
formats, not VS Code's interactive inputs or other editor-specific settings.
`.vscode/mcp.json` is not discovered.

All sources are watched, including missing files and custom paths outside
the workspace. Creating, editing, or deleting a source reloads the combined
configuration; changed servers reconnect and deleted overrides reveal the
next source. Malformed files produce warnings without hiding valid files.
The settings editor continues to read and write `.cairnly/mcp.json`; other files
are authored directly. Arbitrary filenames require `mcp_config_path`; the
runtime does not scan arbitrary JSON files.

The agent sees each server's tools as `mcp__<server>__<tool>`, the names
Claude Code uses, so two servers may offer a tool of the same name. A server
name or tool name with characters model APIs reject (anything but letters,
digits, `_` and `-`), or a name over the 64-character limit, is shortened and
given a short hash so names stay unique. Hooks and permission rules match
these names. The Tools list shows each tool's own name under its server.

HTTP entries accept `url` or `serverUrl`; `url` takes precedence if both are
present. `serverUrl` supports the same environment substitution as `url`.
Invalid server entries are skipped individually with warnings, leaving healthy
neighbors available. Connection and tool-discovery failures also stay scoped
to the failing server. Even `required: true` servers report failures without
aborting the workspace. Startup and refresh connect concurrently with a bounded
timeout per server; healthy tools remain available after these attempts finish.

### Environment variables

MCP values support `${VAR}`, `${env:VAR}`, and `${VAR:-default}` in `command`,
`args`, `cwd`, `env`, `url`, and `headers`. Defaults apply when a variable is
unset or empty. Expansion reads the runtime process environment (the remote
host's environment for SSH workspaces), not a `.env` file or other entries in
the server's `env` map. Substituted values are not expanded recursively.

```json
{
  "mcpServers": {
    "example": {
      "url": "${MCP_URL:-https://example.com/mcp}",
      "headers": { "Authorization": "Bearer ${MCP_TOKEN}" }
    }
  }
}
```

Files retain their placeholders. Missing variables without defaults produce a
configuration warning and skip that server. Validation errors omit expanded
values. Each reload expands again, and changed effective values trigger server
reconnection. Exporting a variable in another terminal does not change an
already-running runtime's environment; restart the runtime to inherit it.

## Flow

Workspace instructions are loaded from root `AGENTS.md`, `.cairnly/Agents.md`,
and root `CLAUDE.md`, in that order, into the system prompt. Each existing,
non-empty file is included under its own filename heading. Changes to these
files refresh the workspace instruction cache; each chat's agent picks the new
text up at its next turn (see agent rebuilds below).

1. Desktop selects or opens a workspace.
2. Runtime-bindings discovers repo-local config such as `.cairnly/mcp.json` and
   `.cairnly/skills/`.
3. Desktop starts or connects to the local runtime daemon through
   `cairnly-runtime-bindings/node`.
4. Runtime registers the workspace and owns chats, message persistence,
   workspace MCP connections, skill catalogs, permissions, and model calls.
   Chats may run turns concurrently without a Runtime-wide or per-workspace
   turn-count limit. Each chat still serializes its own turns to preserve
   conversation ordering and history; idle-agent caching does not set an
   admission limit for active chats.
5. Renderer state is UI state only; authoritative runtime/workspace data stays
   in runtime APIs, IPC, React Query, or Electron main-process stores as
   appropriate.
6. Renderer notification producers publish domain events to the RxJS
   notification bus. Activity and Electron IPC consumers independently process
   completed turns and live approval requests; native notification display and
   taskbar attention remain in Electron main. Only completed turns are persisted
   for unread state. Streaming and approval indicators are derived from live
   runtime state, so resolving an approval removes it immediately. Plan-review
   indicators combine the durable chat-summary `pending_plan_slug` with live
   `plan_saved` state, allowing the sidebar and Home page to remain correct
   across reloads while clearing immediately after acceptance. Plan records
   remain hidden renderer state for the Plan panel and composer review pill; they do
   not create transcript rows or split the assistant turn that produced them.
   Accepting a plan persists the selected implementation mode (`edit` or
   `dangerous-edit`) before starting the implementation turn; dismissing the
   review surface remains renderer-local so the plan stays discoverable. Turn errors
   remain visible in the chat but do not create notification activity. Local
   stream failures also request a main-process forced auth check: only a
   confirmed missing app-runtime session signs the user out, while custom-model
   provider failures and remote-runtime failures remain scoped to their chat.
   Electron main also forces that same authoritative check after system resume,
   after the main window regains focus following at least five minutes idle,
   and one minute before the session deadline reported by runtime `whoami`.
   Transient validation failures keep the current user and retry later; a
   confirmed expiry redirects to `/login` instead of leaving authenticated UI
   backed by empty runtime data.
   Resumed active stream IDs preserve terminal detection across renderer
   reloads, while bounded localized IPC requests, allocation-free unchanged
   stream observation, asynchronous file logging, and retained-notification
   caps protect the renderer and main process.
   The live assistant bubble reads text and tool deltas from a keyed content
   cache. Tool runs own a stable disclosure from their first call; command
   output, subagents, and interactive MCP results retain their own surfaces.
   The renderer retains the row's render key when a pending message receives
   its durable ID, and keeps the observed timeline and opened details through
   completion. Cold history still folds earlier work behind the Worked row.
   Live loading and review labels follow pending tool states, including
   parallel calls that finish out of order. Validate this boundary with
   `npm --prefix apps/desktop run test:streaming`.
   Electron main also owns a lease-based `prevent-app-suspension` power policy.
   A visible Desktop window or runtime-reported active chat/background work
   holds the lease; an idle tray-only host releases it so login startup does not
   keep the machine awake forever. A failed update-install quit recomputes the
   leases before the app resumes normal operation.
7. Prompts submitted while a chat turn is active are explicitly enqueued by
   queue-capable clients. The runtime owns the per-chat FIFO in SQLite, exposes
   its snapshot when a client joins, and claims the next prompt as `starting`
   only after the current turn completes successfully (or is stopped). The
   claim is deleted only after the user turn has been durably appended with its
   queue ID; startup recovery deletes committed claims and returns uncommitted
   claims to the FIFO. Active queue-item identity is included in stream and join
   snapshots so renderer reconnects cannot duplicate or lose its user bubble.
   After durable admission, `prompt_started` and those snapshots also carry
   the saved `user_content_parts`. Attachment chips therefore survive reloads,
   a second client joining, and a start event arriving before its enqueue ACK;
   they do not depend on that client's draft cache.
   A failed turn pauses the remaining queue for an explicit retry; the renderer
   only mirrors the queue for display and removal controls.
8. A text-only message leaves the composer as soon as the runtime accepts it
   and comes back if the runtime then fails to save it; one with Scratchpad
   attachments stays until they are claimed with it. The idempotency lookup of
   a submission ID reads only the history lines that name it, and it and
   history decoding run off the event loop. A workspace watcher's first
   readiness reloads nothing when the tracked config is unchanged since the
   workspace loaded it.
9. Agent rebuilds: a chat keeps its built pydantic-ai agent across turns. At
   the start of every turn (and before an approval resume) it compares what it
   was built from with the live state (`BuildInputs` in
   `chat/runtime_builder.py`). The build records those inputs before it reads
   them and takes its prompt, hooks and model from that one snapshot, so a
   change that races a build causes one extra rebuild, never a stale agent.
   - **Rebuilds on:** the MCP servers it would now get (by identity — a
     reconnect re-enters the same server object, so a dropped-and-revived
     server rebuilds nothing); preferences baked into the agent (mode, model,
     incognito, auto mode, MCP on/off lists); the signed-in user; client
     context; the workspace root; the prompt's plan *text*, AGENTS.md, handoff
     and SDK sections; user hooks (`~/.cairnly/hooks.json`,
     `<workspace>/.cairnly/hooks.json`); the runtime-default MCP transports (a
     GitLab or Harness token connected or rotated, the gateway URL changed);
     and the model registry's view of the chat's model
     (`LlmRegistry.build_fingerprint`: provider key, base URL, model settings,
     context window, input capabilities, and which HTTP client the provider has
     — editing or deleting a provider closes its client, even when the key is
     unchanged, and an agent built earlier would otherwise keep the closed one).
   - **Adopted in place:** the thinking level (applied per run) and fields the
     build never reads.
   - **Unknown is not a change:** if the registry cannot answer (an outage, or
     no answer within two seconds) the agent keeps working; a rebuild would hit
     the same outage. An agent built without a known fingerprint rebuilds once
     the registry can answer, establishing the baseline for later comparisons.
   - **A default MCP server that failed to connect is retried:** its transport
     fingerprint is the same whether or not the connection worked, so the build
     records which enabled servers it could not acquire, and a later turn
     rebuilds to try again — after 60 s, doubling per failed attempt up to ten
     minutes, so a server that stays down costs one rebuild per delay, not one
     per turn. A successful acquisition clears the retry.
   - **Never under a running turn:** input checks and builds run inside the turn
     lock, so a prompt that arrives mid-turn waits for the turn to end and
     rebuilds before it runs; an approval resume checks at the same point.
     A plan-read error fails the build rather than sending a request without the
     accepted plan.
   - **Still invalidated explicitly:** skills, permission-rule and subagent
     edits, plan acceptance, model fallback, editing the chat's model settings,
     and the desktop browser host's first attachment.
   - **Not compared:** the environment block (date, git), which sits right
     before the history; rebuilding on it would discard the prompt cache.
   An agent idle for 30 minutes is suspended to free memory. MR Hub's gateway
   bearer is resolved per request, so a long-lived agent never holds a stale
   token.

The chat admission regression runs through `SessionManager.run_prompt`, the real
agent builder and JSONL persistence with controlled models and tools. Run
`make test-runtime-chat-admission`; root `make test` includes it.

### Space Assistant

Space Assistant is the Runtime's management chat. Its dedicated page uses the
ordinary transcript, reasoning/tool rows, streaming status, composer, approvals,
and Retry/Resume UI. It delegates project work to owned worker chats; it has no
arbitrary project shell/file, browser automation, MCP, or subagent surface and
cannot arm its own goal loop. See the [Manager design](../design/manager-thread.md)
for the complete authority and recovery contract.

New workers default to Auto (Edit plus automatic approval review), inheriting the
Manager's selected model, reasoning level, and incognito preference. Explicit
worker mode changes use normal composer preferences and take effect on the next
turn. Worker controls distinguish request-boundary steering from a separate
queued turn, require the current request ID when answering a question, and use
ordinary worker goal budgets and Stop/pause/resume behavior. Question answering
does not approve permission requests or invent user decisions.

Manager-dispatched submissions are watched durably. Their outcomes or pending
interactions can produce bounded, untrusted worker feedback in a SQLite outbox,
then a normal Manager FIFO turn. Stable submission identity deduplicates delivery;
ownership and canonical outbox-event checks reject fabricated or unrelated
runtime events. Stream callbacks only record feedback; they do not run a Manager
model inline. This is not a model poll of every worker. Opening the page, status
polling, and index refresh do not create turns. Legacy progress checks and their
retries/recovery retain observation-only authority.

Manager retains the legacy reserved registration and conversation IDs, but its
own file root is `<reserved-root>/accounts/<sha256(user_id)[:20]>`. Memory,
permission/reviewer state, and day summaries stay in that account's directory.
The existing memory provider writes only its own memory; global Machine and
personal memory remain read-only, and worker project memory is not exposed.
Observation checks refuse writes.

Runtime context reuses the ordinary host/client/working-directory renderer,
personalization, model capabilities, lifecycle/current-time notices, and steering
providers. Structured additions use the shared versioned XML serializer. Manager
does not initialize a normal project's instructions or MCPs, and context or
worker output never grants additional authority.

Manager's scheduled-task CRUD operates on owned worker workspaces through the
ordinary scheduler. The reserved `manager.daily_rollover` application job is
separate: a minute tick checks the Runtime's local calendar date and catches up
prior active days after downtime, skipping empty days. When Manager is idle,
enabled, connected, and free of queued/pending recovery or interactions, a
tool-free summarizer writes private `day-summaries/YYYY-MM-DD.md` and publishes a
new standard MessageStore segment with a recap. It preserves older history and
current-day context; receipts and atomic publication make retries idempotent.
It runs no Manager management tools, grants no new permissions, and does not
turn Manager into an unattended goal worker.

### Token usage

Runtime emits one `usage` event per model request with `input_tokens`,
`output_tokens`, `total_tokens`, `cache_read_tokens`, and `cache_write_tokens`.
Cache reads and writes are subsets of input tokens; they never increase the
reported input or total. The completed turn and chat's `cumulative_usage` retain
these counts across reloads. Older records and providers without cache accounting
default the cache fields to zero; historical missing counts are not reconstructed.
Desktop shows one **Cached** percentage in the composer's context popover:
cumulative cache-read tokens divided by cumulative input tokens, rounded to a
whole percentage. Cache writes and output tokens do not enter this ratio.

The hosted LLM proxy passes the provider's cache counts through unchanged and
exports nothing for tracing. Local Runtime observability remains disabled. The
proxy/Runtime integration tests check the usage the Runtime receives, and
`desktop/tests/e2e/cache-usage.test.mts`
checks the rendered percentage during streaming and after a reload.
Run the browser regression with `npm --prefix apps/desktop run test:streaming`.

### Foreground command handoff

Every terminal command is one `ManagedShell` (`harness/managed_shell.py`): one
asyncio process, one drain task feeding one capture, and one asynchronous stop
path, owned by the event loop that started it. `execute` and
`run_in_background` start shells the same way; `execute` only bounds how long
the turn waits. When background operations are available it waits up to 60
seconds (or the shorter requested `timeout`), and a command still running at
that limit continues in the background. Desktop's live execute card also offers
**Send to background** for an earlier handoff. A handoff only stops waiting and
switches the capture to its background form; the process is never transferred,
restarted or repeated. Shells started by synchronous callers run on one shared
daemon shell loop, and stops from any thread are routed to the owning loop, so
stopping never blocks the Runtime loop. A spawn failure is a tool error, not a
crashed turn, and leaves no shell or output log behind.

Windows matches POSIX. There a running shell's process group is what a stop
signals; on Windows each shell runs in its own Job Object
(`harness/windows_job.py`), used only to stop that shell. The shell is created
suspended, placed in its job, then resumed, so nothing it starts can run outside
the job. Stopping a running shell terminates the job: it reaches descendants
whose parent (including the `cmd.exe` shell) already exited, it never addresses
a reused PID, and it starts no `taskkill.exe`. The job never ends processes on
its own. When a command finishes, its job is released, and anything it left
running (an editor, a browser, a detached server) keeps running, as on macOS or
Linux. Chat teardown and Scratchpad revocation stop running shells only. A
Runtime shutdown closes every chat, so it stops running shells the same way; a
Runtime crash stops nothing. Children that explicitly request breakaway leave the
job. If a job cannot be created or assigned, stops fall back to `taskkill /T`.
Console programs get no graceful signal from a windowless parent, so a Windows
stop terminates the job directly.

The execute result reports a `shell_id`, also carried as structured tool-result
metadata for live cards and transcript reloads. `read_output` starts after the
output already shown inline; snapshots, notifications and the full log retain
the complete captured output. Short foreground commands create no output log;
large output spills lazily, and handoff transfers that capture to the shell.
Commands can carry an optional short `description`, displayed as their task
label and retained through handoff. The actual command remains available in
terminal details and approval prompts. `run_in_background` accepts the same
optional field. `list_tasks()` lists background commands and handed-off
subagents together with their descriptions, status and monitoring state.
The agent can call `task_listen(shell_id)`
or register several shells and subagent IDs with `task_listen(task_ids=[...])`;
a subagent its `subagent` call handed off is already subscribed
([subagents](desktop-runtime/subagents.md#waiting-and-handoff)).
The tool returns immediately. The agent finishes its turn normally or does other
work; subscriptions survive subsequent turns without re-registration. Each task
independently auto-steers completion, failure or cancellation into the next
model request. Running tools finish first; idle chats start a continuation.
Notifications use a separate durable queue and precede ordinary queued prompts.
Monitoring wakes the parent on exit and, for a subagent, once per question to
its parent; output and elapsed time never wake it. Commands report their actual exit code; subagent completion, failure,
and cancellation use task results 0, 1, and 130 respectively. Use a finite
readiness or condition check that exits 0 when satisfied and non-zero on failure
or a requested deadline. Keep a persistent service separate from that check.
The monitor can also take an optional `description` of what it is watching;
otherwise it inherits the task description or command. Descriptions are display
metadata and do not change command execution or grant permission.
A message sent while a turn runs **steers by default**: Enter (or the send
button, labelled "Steer message") queues it and at once transfers it as Steer
now does (`SendOptions.followUp: "steer"`); Cmd/Ctrl+Enter or Cmd/Ctrl-click
leaves it queued for after the reply. A message that cannot be steered stays
queued. Users can also transfer a queued prompt with **Steer now** through this same
request-boundary delivery path. Steer now first checks what the run would
otherwise reject later: raw image URLs, Scratchpad references missing from or
out of order in the prompt, and attachments whose draft or item is gone,
abandoned or claimed (or reserved) by another chat. The check
(`ScratchpadService.check_claimable`) only reads: it writes no manifest, takes
no lock and never waits for an upload in progress. A refusal returns a reason
code (`images_need_scratchpad`, `scratchpad_reference_not_in_prompt`,
`scratchpad_reference_missing`, `scratchpad_unavailable`, `unavailable`, or
`not_queued`), keeps the prompt queued, and is explained beside that prompt in
the composer until the queue changes. It is not a stream error; an unexpected
failure during the check also refuses with a reason. All messages pending at that boundary are
included in one model request, retaining separate delivery identities. Messages
arriving after the request begins wait for the next request boundary.
An invalid steered input is rejected individually with a readable failure
record; it does not interrupt the running task or poison later turns.
Unfinished attachment claims are rolled back, and failed inputs do not count as
accepted attachments during restart recovery. Workspace `/prompt` expansion
also applies to user steering: the model receives the expanded prompt while
the UI and Auto review retain the user's original text. Saved resumes reuse the
expansion from their checkpoint.
Retry and edit resolve a selected user-steering ID even inside a merged
request. They retain its raw text and surviving attachment tokens, keep earlier
guidance and completed tool returns, and discard the selected input and later
history. System steering cannot be replayed as a user turn.
Retained assistant work gets a partial display snapshot, so reload preserves
earlier text and tool cards without showing the dropped reply. **Split chat
here** also resolves embedded steering IDs and includes guidance through the
selected entry, with a readable partial turn and its reachable attachments.
Queued and user-steered messages wait above the composer as pending copies of
the user's bubbles (dashed, faded), pinned there while the reply streams above
them. They read in delivery order: steered messages ("Sends at next step")
before queued ones ("Sends after this reply", with Steer now and remove). The
working or waiting status follows the pending bubbles, then the project/branch
bar and input. The plan-review pill stays directly above the input.
Their Scratchpad attachments appear as the same chips the sent bubble will carry,
named from the message's draft; the steering snapshot includes a user
message's draft and references for this. System task
updates remain available through Tasks and the wakeup info popup.
Automatic continuations have a **Woke up automatically** divider before the
agent's response. Its readable summary survives transcript reloads while the
internal continuation prompt remains model-only.
Its info icon shows the tasks that triggered the continuation, with their
captured command or subagent name and the reason for each update. Multiple
updates from the same process are grouped. Older markers use recorded task
updates associated with that marker; no process identity is inferred from
user text.
The synthetic message
uses the shared `<runtime_context kind="task_notification" version="1">` XML
envelope with task ID, kind, status, shell exit code, and bounded output or
subagent result/error. Task output is escaped and explicitly marked as untrusted.
Server-owned `runtime_event` metadata marks the prompt as model-only and carries
a separate readable summary. Queue events, resume snapshots, committed messages,
and transcript history project that summary as a status record for wakeup
details. Task notifications do not render as separate transcript rows; the raw
XML never becomes a user bubble. User-authored XML remains visible unchanged.

Desktop's **Background tasks** panel combines background commands and subagents in compact
cards. The task description leads, followed by type, elapsed time, available
usage and tool activity, and a direct **View output** or **View transcript** link.
Terminal cards also show the process PID beside the elapsed time when available.
Work a Runtime restart ended is listed with finished tasks as **Interrupted by
restart**, with "Still running · PID n" when its process outlived the Runtime.
A monitoring icon marks subscriptions, and a running task's **Stop** control is
available without opening its details. Subagent status and cancellation use the
chat-owned registry, including while the parent turn is idle.
Task cards use the same subtle muted surface as other dock content, with normal
text weight and theme-derived foreground, border and interaction colours.
Finished tasks are collapsed by default and ordered by completion time, with
up to 50 recent entries shown.
Opening a task link reveals output and exit-only monitoring details together.
Foreground execute calls and background terminals share separate **Command**
and output sections with one copy control beside the command, which copies the
command followed by the parsed output without control sequences. Output starts
directly below the command with no visible title or separate copy control. It uses
the app's xterm renderer, terminal theme and font family, with the same text size
as the command, including progress-line updates and scrollback. Rendering never
starts or restarts a process.
The inline terminal uses the existing tool-result code surface. Its command
and output layers are transparent, so they inherit that surface in chat and
the task card in the panel, following light/dark mode and live appearance
changes. Their xterm scrollbar shares the app's thin, rounded thumb and hover
colours. Foreground and background output use the app's scroll-edge fade, driven by xterm's
scrollback position so only edges with hidden output fade. **Send to background** sits on
the execute row itself, so it is reachable without opening the terminal. It
appears once a command has run for three seconds, so quick commands never
flash it. Within 30 seconds of the automatic handoff the row counts down
("Moves to background in 12s") without per-second snapshots. The Runtime sends
the time remaining (`background_in`), which Desktop anchors on arrival, so a
clock difference between the two cannot shift the countdown. After a manual or
automatic handoff the control is replaced by the command's own background status
(running with elapsed time, finished, failed with its exit code, or stopped),
including after reload. Shell IDs restart when a chat's backend is rebuilt, so
the card matches its status by shell ID and the execute call's `tool_call_id`.
Selecting that status opens the command in Background tasks in the card's own
pane.
**Stop monitoring** leaves the task running. Previous Background, Subagents and
Task monitor tabs restore as one Background tasks tab, retaining selection. Active tasks
and their monitored count share one composer entry.
After registering, the agent should briefly tell the user in normal chat text
what is still running, what it is watching, and when it will continue automatically
(for example, "The build is running in the background. I'll continue when it
finishes or fails."). On wake-up, it reports the meaningful change or result and
any required user action, without repeating updates about unchanged tasks.

Task state is pushed rather than polled: a background shell reports when it
starts, is handed off and exits, and the poll attaches a completion callback to
each subagent task it sees. Each report refreshes only its own chat at once, so
the Tasks panel and task notifications follow an exit immediately without
re-reading every open chat. Reports that arrive together share one refresh, and
a refresh never overlaps the poll. The periodic poll remains the fallback for
changes nothing reports, such as output growth.

Finished monitor history retains 50 complete records. `task_listeners()` lists
active subscriptions and pending exit events. Repeated registration keeps the
existing subscription and can update its description. Already-finished tasks
return their current result immediately. `cancel=true` unsubscribes without
stopping the task and reports when delivery is already underway.
Immediate results receive the same injection warnings as wakeup payloads.

**Stop** stops the chat, not only the reply. The Runtime holds the chat's queued
prompts, and messages the user steered that no model request has taken yet;
nothing starts them on its own: not the end of the stopped turn, and not a
prompt whose enqueue was still in flight (its sender reports it accepted, so the
draft clears instead of sending it twice). The composer shows them paused until
**Resume**. A new message runs at once, ahead of the held queue, which stays
paused; a turn that starts with nothing queued ends the hold. A connection
delivers in send order, so a queued send that arrives after the Stop is a new
message: when nothing held is waiting, it runs (the client may still have seen
the stopped turn running). The hold lives in
memory, so a restarted Runtime holds every waiting queue. Stop leaves
background commands, subagents and their task notifications alone. Stopping a
task in the Tasks panel cancels its monitor, so the agent does not wake to
report the user's own stop.

Notifications retry while admission is held or an earlier stream error has
paused continuation. A full user prompt queue does not block task notifications.
Once admitted, the update uses the durable steering queue and retains the chat's
current mode/permission rules. Delivery is acknowledged from persisted model
history. On restart or a fresh turn, committed steering is acknowledged before
it can trigger another wakeup. New wakeup turns wait behind pending provider
recovery, pending approvals and nonterminal streams. A stale `model_completed`
checkpoint does not block an explicit retry. Restart approval and question
resumes drain later updates after completing. A reply that arrives while another
turn is running waits for it, then resumes only if its checkpoint is still
pending; a turn that superseded it has already cleared it. Stale approval replies
release their temporary slot without clearing another pending interaction. A
detached subagent's approval request is published as chat task state, never on
a turn's stream, so no later turn adopts it as its own interaction. Reconnecting
clients resync task state for active and idle chats, then reconcile child
approvals independently of parent stream snapshots, in either arrival order.
Parent approvals keep priority; already-answered child requests stay dismissed.
Auto review retains only actual user guidance across merged requests; task output and synthetic wakeup text cannot
authorize actions. Both structured execute output and notification payloads
receive the injection probe's warnings when suspicious content is detected.
If a completed turn loses its delivery identity, Runtime reports an
error and stops automatic continuation, retaining the update for retry rather
than starting repeated wakeups. Replay merges adjacent requests before counting
the persistence boundary; the active prompt is excluded by its durable ID before
merging, so earlier input remains available. Pending subscriptions
keep the chat's backend and subagent registry alive through idle suspension;
chat close, backend replacement, and Runtime shutdown clear them. Settings
rebuilds retain running children and their registry; new delegations use the
new configuration. A failed rebuild preserves existing work until configuration
recovers or the chat closes. Subscriptions are scoped to the running Runtime.
Plan mode and foreground-only subagents do not expose the listener.

Background shells and handed-off subagents live in Runtime memory, so a
Runtime restart ends them. While one runs, the Runtime keeps a durable
`background_task` row with its chat, tool call, process and whether the agent
watches it. A clean shutdown records running work as interrupted. At startup,
rows an earlier process left running were interrupted by a crash. A crashed
Runtime's shell can outlive it: when its recorded PID still names the same
process (the start marker matches), the row says it is still running with that
PID. The Runtime reports it and never stops it. Each chat lists up to 20
interrupted tasks from the last seven days as `interrupted_tasks` in its
record and task state. Desktop shows them as **Interrupted by restart** in
Tasks, on the execute card's status, and on the subagent card, matched by tool
call; a reloaded transcript keeps that card. An agent that was watching an
interrupted task is told once, through the durable steering queue, by a
`task_notification` whose task event is `lost`. The notice's submission ID
names the record, so a repeated startup never queues it twice. Records live in
`chat/task_records.py` and `persistence/sql/background_task_store.py`.

Verification commands from the repo root: `make test-runtime-chat-admission`
covers steering, watcher wakeups, restart and shared client event handling;
`make test-runtime-shell` covers process ownership, output capture and stop
behavior. `make test-runtime-request-recovery` covers approval and provider
recovery. `npm --prefix desktop run test:execute-handoff` runs the real Electron
UI against an isolated Runtime, including the 60-second handoff, exit-only
notifications, unsubscribe, reload, dock restoration and task colours in light
and dark themes. The Electron
fixture uses a controlled model and a POSIX shell; it does not prove native
Windows behavior. For native Windows shell verification, run
`python scripts/test-runtime-shell.py --require-windows --junitxml shell-tests.xml`
on a Windows host with the Runtime dependencies installed.

The agent inspects output with `read_output`, rediscovers tasks with `list_shells`,
and stops them with `kill_shell`. Desktop shows
it in the existing background-task panel, with the same Stop control as a shell
started through `run_in_background`. Bounded output previews and a complete
Scratchpad log include output from both phases.

Commands remain non-interactive, with closed stdin. Cancellation before handoff
stops the foreground process tree; after handoff the background shell has its
own lifecycle and is stopped through its background controls or chat teardown.
Plan mode, foreground-only subagents, and synchronous backend callers retain
the 240-second hard timeout and cannot hand off a command.

All shell tools (`execute`, `run_in_background`, `read_output`, `kill_shell`,
`list_shells`) are the Runtime's own (`harness/capabilities/console/execute.py`
and `background.py`) and use its result types (`harness/shell_results.py`).
The file tools (`ls`, `read`, `write`, `edit`, `glob`, `grep`)
are the Runtime's own too (`harness/capabilities/console/files.py`), on top of
`harness/local_files.py` (the operations) and `harness/file_paths.py` (the one
path policy: workspace root, allowed, read-only and protected roots, Scratchpad
projection, artifact root). No dependency on `pydantic-ai-backend` remains.
Tool descriptions and argument help retain the existing guidance, with
references updated to the renamed tools. `glob` and `grep` describe their rg
implementation and Python fallback. Agent shells receive a separate rg-only
PATH fallback after user tools; the runtime Python directory stays isolated.
Edits take one literal replacement per call; broader prompt redesign and
batched edits are separate work.

Owning code: `harness/managed_shell.py`, `harness/process_lifecycle.py`, `harness/windows_job.py`, `harness/backend.py`, `harness/capabilities/console/`,
`chat/sessions.py`, `RuntimeSocketIOServer`, the mirrored client socket/stream
managers, and Desktop's `execute-live-terminal.tsx`.

`make test-runtime-shell` (also part of root `make test`)
includes real subprocess handoff, cancellation, output retention, capability
policy and authenticated socket regressions. To test the Desktop control through
an isolated real Runtime with scripted model responses, run
`npm --prefix apps/desktop run test:execute-handoff`. This native Electron
test covers manual and timed handoff (including the real 60-second default),
the original PID and output, Stop, monitor cancellation, exit-only wakeups,
user steering, and a renderer reload with persisted history.
It also checks that synthetic XML stays hidden while user-authored XML stays
visible, and checks the task panel in light and dark app themes. The scenarios
use a 240-second test budget. It requires the Runtime test virtualenv
and Electron; its shell fixture runs on macOS/Linux. Windows subprocess contracts
are covered by the shell suite on a native Windows runner.

### Saved-history retrieval and tool-result probing

Ordinary chats recover pre-compaction evidence with `search_transcript` and
`read_transcript`. Retrieval reads registered segment files off the event loop.
It bounds source bytes, individual records, retained text, regex matches and
structured-text nesting. The segment the source budget ends in, such as a large
one before a compaction, is read from its newest end. Regex execution has native timeouts;
matching and SQLite ranking share a cooperative deadline. Before compiling, a
regex is refused if its counted repeats could expand past a fixed size, or if it
uses verbose mode, version-1 mode, recursion or group calls, which that estimate
cannot follow. A record too deeply nested to read, or one a regex cannot finish
matching, is skipped and noted; a search gives up only after several slow
records. When a search omits history or reaches a limit it returns what it
found with its coverage, rather than an error that spends the tool's retries,
and a partial search never returns an unqualified no-match. Result snippets
indent continuation lines so stored text cannot pose as a result header.
Reading a known ref seeks to its line without a byte budget, bounded only by the
deadline, so refs into oversized segments stay readable.
Cancelling a tool signals and joins its worker before returning, including under
repeated cancellation. UI-history reads likewise retain the chat lock until their
worker finishes. See `harness/capabilities/transcript/` and
`persistence/chat/message_store.py`.

Storage callers that require canonical file authority can opt into `ConfinedFile`
and the MessageStore `confined=True` read APIs. POSIX reads pin directory
ancestors and validate the opened descriptor; Windows reads validate the opened
handle's final location. Relative paths are validated both as given and in the
host's path flavor, so a backslash path cannot escape on Windows. Authority
failures abort the read instead of being silently treated as missing history.
Existing ordinary reads keep their default path policy.

The injection probe scans nested text in structured tool results as well as
strings. Web fetches and the local DuckDuckGo web-search fallback use the same
probe. Warnings stay in the tool return value, so they do not introduce a
synthetic user turn. A dict result gains a warning key, a result carrying media
gets the warning as a separate text part after it, and any other result is
wrapped as `{"result": ..., <warning key>: ...}` so the warning never becomes
one of its items. The desktop web-search parser unwraps that envelope.
Native media, tool metadata and the wrapped toolset's id are preserved. The
probe is a bounded text heuristic, and callers can opt into
incomplete-scan notices. Approval policy remains a separate boundary.

Shared retrieval regressions run in the `retrieval` Runtime CI group, probing in
`auto-mode`, and confined reads and reader lifetimes in `storage`.

### Chat transcript search

Runtime maintains a private, rebuildable SQLite FTS5 chat-text index at
`<runtime-data>/manager/context.sqlite3`. One background job runs at startup and
every 60 seconds after each pass, skips unchanged transcripts, resolves the
current user, and stops before storage shutdown. Configure the positive interval
with `CHAT_INDEX_REFRESH_INTERVAL_SECONDS`. A contentless trigram index serves
partial-text terms of three or more characters, and a one-/two-character gram
index serves short CJK words; both share case-folded substring semantics with the
literal fallback used without trigram support. Other short terms only filter
indexed candidates, and alone they match palette titles rather than scanning
transcripts. Indexing does not call a model and runs only while the current user
has the Space Assistant experiment enabled; with it disabled, chat search matches
titles only and reports nothing pending. Disabling it cancels the active pass,
drains any SQLite transaction already started, and stops opening further
transcripts. Enabling it again wakes the background worker.

Workspace `/api/workspaces/{workspace_id}/chats/search` and cross-project
`/api/chats/search` combine current title matches with fresh indexed content;
the cross-project route accepts repeated `workspace_id` filters. With Space Assistant
disabled, these routes run one bounded title query (`LIKE` with the page limit),
as chat search did before the index, rather than reading the whole catalog.
Queries longer than the index's 300-character bound also use that title query
rather than returning an error. With Space Assistant enabled, only the candidates
are re-read to revalidate the catalog after the index query. Results are hydrated in one database read, dropping chats archived,
deleted or transferred after selection. Space Assistant
search shares the same index and reports coverage and source references. Search
never ingests transcripts synchronously, and incomplete coverage requests a
background refresh. `/api/chats/search` reports chats not yet indexed in the
`X-Cairnly-Index-Pending` header (new or changed chats, not ones that cannot be
indexed); the palette refreshes an open query every 3 seconds for up to a minute
while it is nonzero, and without FTS5 it matches titles only. Archived/foreign/internal chats and stale excerpts are
excluded. Desktop's palette merges indexed hits with its immediate fuzzy
title/project results and never connects an offline SSH host to search.

The scheduling/search regression lives in
`runtime/tests/manager/test_chat_context_index.py` and is included in the shared
Runtime CI `manager` group.

### Live filesystem listings

The Explorer and open `@` / Quick Open pickers subscribe through the existing
authenticated, WebSocket-only Socket.IO connection for their Runtime endpoint.
`watch_workspace_files` and `unwatch_workspace_files` carry a registered
`workspace_id`, never an arbitrary filesystem root. The Runtime shares one
`watchfiles` watcher per subscribed workspace and releases it when its last
socket unsubscribes or disconnects. Hidden Explorer views and closed pickers
release their renderer subscriptions without discarding cached UI state.

`workspace_files_changed` carries workspace-relative `paths` and a `resync`
flag, with no file content. Events are batched; more than 256 paths or 32 KiB
of path text requests a full listing refresh instead. Watch startup and
reconnect also request a resync to cover missed events. Disk watcher failures
retry while there is demand; the existing focus and read-error recovery paths
remain available. Runtime versions without these events retain HTTP loading.

Native watcher setup runs in a managed Python helper process, not a runtime
thread: recursive setup on network filesystems can hold the Python GIL and
otherwise stall HTTP and chat streaming. Filesystem and workspace-config
watchers share this process-isolation boundary. Notifications are bounded and
coalesced to a resync for slow consumers; unsubscribe and runtime shutdown stop
the owned helper process tree, including during watcher setup. Single-file
config watches do not recursively scan their parent directory. This isolates
slow scans but does not eliminate filesystem metadata work for recursive watches.
Config watchers reconcile once the helper is ready, covering edits made while
native watches are being installed, and again after helper recovery or overflow.

The renderer clears the Electron index cache, invalidates matching workspace
and endpoint queries, and refreshes active listings from the existing HTTP
filesystem API. Parents refresh before children so deleted subtrees are not
read again. Inactive indexes are only marked stale: mounting a composer or
receiving a file event does not eagerly scan its `@` index. Open editor buffers,
content-search results, saves, and previews keep their existing behavior.

The visible Source Control panel subscribes to this same stream. Batched working
file/index events invalidate Git status and live diffs; HEAD, refs, configuration,
and merge/rebase metadata also refresh branch information and history; history
keeps its newest loaded page visible and reloads older pages on demand.
Lock files, object writes, and reflogs do not trigger Git refreshes. Multiple
panels share the refresh pipeline, and hidden panels release their subscriptions.
The Source Control panel keeps a 10-second status poll as a recovery fallback.
The composer Git bar also shares the watcher and uses a 60-second recovery poll;
its cached counts stay visible during background refreshes.

For a workspace opened inside a linked worktree, the watcher also resolves its
Git administrative and common directories when it starts. External metadata
produces an optional `git: "index" | "all"` hint, never external paths. Explorer
uses that hint to refresh tracked/ignored decorations. Missing Git does not
prevent filesystem watching. Nested ordinary repositories are covered by the
recursive workspace watch; external metadata for a nested linked worktree is
not resolved separately, so that case still needs polling/manual Git refresh.

Owning code: `local_runtime/filesystem/watch.py`, `RuntimeSocketIOServer`,
the mirrored `ChatSocket` / `ChatStreamManager` clients, and Desktop's
`workspace-files-live.ts` and `use-workspace-files-live.ts`.

Desktop Settings → Application → LLM exposes a default model and permission mode for new
chats: Ask Permission, Auto, Plan, or Bypass Permission. This renderer-owned
preference seeds the new chat composer; existing chats retain their own mode.
The LLM page also exposes automatic fallback and both ordered fallback models
for the selected Runtime host, independently of custom provider support.
Below them, LLM providers lists the selected Runtime's providers (your own API
keys, OpenAI-compatible endpoints, local servers) and their models. The Runtime
keeps them in `<data dir>/llm-providers.json`, written owner-only because it
holds API keys; older runtimes' `llm-registry.sqlite3` is imported once and
renamed to `llm-registry.sqlite3.migrated`.
Auto maps to Runtime `mode: edit` with `auto_mode: true`. During an actual
review-model call, Runtime emits `auto_review` started/finished events with a
unique review ID. Stream snapshots retain active reviews for reconnects, and
Desktop shows a live review status below the streaming assistant message.
Completion, cancellation, and terminal stream state clear the indicator. Each
review-model call that times out or fails at the provider is retried once before
the review falls back to asking the user; an unreadable verdict is not retried.
Application → LLM also provides an opt-in timeout for unanswered
`ask_user_question` calls in Auto mode. It defaults off, with a five-minute
initial duration. Preferences are owned by the selected Runtime and stored in
`auto-mode-preferences.json` via `/api/preferences/auto-mode`; changes apply to
new questions. The Runtime timer works without a foreground Desktop window.
Desktop shows the deadline as a countdown on the question card. The card can
collapse to reveal the conversation and keeps draft answers when reopened.
On timeout, the question returns `User is away pick wisely and complete the task`
as a tool denial/result, not a user answer or permission grant. Real answers
received before the deadline win. In mixed batches, expired questions are removed
from the form while command approvals keep waiting for an explicit decision.
Stop cancels the wait. Runtime shutdown retains the existing pending checkpoint;
unexpired timers are not scheduled while the Runtime is stopped.

The reviewer's full decision uses a Pydantic AI output-tool schema requiring
`verdict` (`allow` or `block`) and a non-empty `category`. A non-empty `reason`
is required only for `block`; `allow` omits it.
It has no executable tools or shared history. Output validation permits one
repair attempt within a 20-second full-review deadline. Invalid output requests
human approval, never executes the action, and is neither cached nor counted
against the denial budget. The fast filter still uses plain text; only an exact
`SAFE` response (ignoring case and surrounding whitespace) bypasses full review.

## External Workspace Launch

Chat references inside transcripts use
`cairnly://workspace/<workspace_id>/chat/<chat_id>`. Desktop validates the URI and
resolves the chat's actual owned workspace through the read-only
`GET /api/chats/{chat_id}/reference` API before normal Space/chat navigation.
Only the clicked local project can be remembered when absent from Desktop's
sidebar; its existing Runtime registration key and IDs are retained. The first
activation pins the observed archive revision, so a concurrent archive cannot
be cleared by an old link. Archived/foreign/removed targets fail without creating
or dispatching work. This in-app format is independent of the variant-specific
folder-launch protocol below.

Explicit folder opening in Desktop, the CLI or the VS Code sidebar's New chat
sends `restore_archived` during workspace registration, so a project removed in
Desktop can be reopened from another client. Passive reconnect and recovery,
including VS Code loading its sidebar or switching workspace folders, omit it
and cannot undo a later archive; VS Code then says New chat reopens the folder.
This applies with Space Assistant on or off. A removed managed worktree restores
with its managed identity only from its original checkout. If its path now
holds a different checkout, or no Git checkout, an explicit open restores it as
an ordinary project: the stale worktree provenance is dropped, so Cairnly never
removes a checkout it did not create.

The packaged app registers its variant-specific desktop app ID as a workspace
URL protocol. `cairnly <folder>` (including `cairnly .`) canonicalizes and validates the
directory, then asks the OS to open that protocol URL. Electron main owns the
single-instance handoff, validates the directory again, activates it through
`Orchestrator.initializeForWorkspace`, and navigates to a new chat in the
resulting workspace. A pending external folder is stored until activation
succeeds, so a cold launch or required login cannot silently restore a different
last-active workspace instead. A newer workspace choice only supersedes that
pending request after the chosen workspace activates successfully; an older
external request finishing afterward cannot navigate over the newer choice.
The pure app-ID and URL-building contract lives in `runtime-bindings`; neither
the CLI nor Desktop duplicates it.

Windows installers add a direct **Open in Cairnly** verb for folders and folder
backgrounds. macOS declares `public.folder`, and Linux declares
`inode/directory`, so their file managers expose Cairnly through the native
**Open With** UI. All three routes converge on the same Electron-main activation
flow; they do not create a second workspace-registration implementation.

Permanent Git worktrees are created and registered by Runtime. Its Git service
validates destinations, serializes linked-worktree mutations by canonical Git
common directory, stores creation metadata in SQLite, and rolls back only paths
and branches still owned by that creation attempt. Electron attaches local or
SSH navigation records to the returned workspace; an attachment failure preserves
the Runtime workspace and reports its path for reopening. Worktree creation carries
the initiating account and verified Runtime URL/generation through IPC. Attachment
publishes the new project without activating a Space; only a still-current renderer
action navigates to it. Switching Spaces, replacing the connection or changing
accounts revokes queued UI effects. Ordinary, starter-pack and worktree-backed
New Chat use the captured Runtime without a second workspace activation, stop
superseded setup before sending, and leave already-admitted streams running on
their original machine. Publishing a newly registered first project is not a
new user selection; automatic project selection waits for submission to settle.
New Chat uses that same Space capability for its visible Send state and keyboard
submission. Disconnected/recovering machines keep the draft editable, but cannot
submit; reconnection enables the retained draft without sending it automatically.
The submit handler still rechecks current ownership before allocating a chat.
Starter-pack setup from New Chat and Add Project also carries the
initiating account and verified local endpoint through IPC. It registers without
bootstrapping or taking focus, preserves category metadata and installs template
skills on that same Runtime. Superseded setup retains any written files and
reports their recovery path. Only a still-current originating view may navigate
or populate a draft after completion.
Rejected prompt acknowledgements may restore the initiating Chat's draft after
a Space switch, but not after the account or stream-registry login session changes.
Add Project and New Chat share an account/Space-scoped starter-pack presentation
cache. A replaced Runtime generation revalidates its catalogue before enabling
creation; disconnect or refresh failure retains read-only choices without using
another machine's endpoint. Force-refresh uses that same scoped query, so a late
response cannot replace the current generation's catalogue.
New Chat also checks that its selected starter pack is still present and usable
in the authoritative catalogue when the action is invoked, including before a
refresh has rendered. A removed selection keeps its editable draft and names the
unavailable pack and Space, with a project-picker recovery action; it never
silently creates in a different project. Selection survives reconnects but is
scoped to the account, Space and login session. The New Chat layout reserves
space for recovery copy instead of translating tall content behind it.
Removing a Git worktree
checks ignored files and locks and quiesces Runtime agents. Removing only a Cairnly
workspace registration preserves the Git worktree and files on disk.

Git identity, status, branches, diffs, index operations, commits, push, and GitLab
CLI operations use authenticated Runtime APIs for both local and SSH workspaces.
The renderer caches these results in React Query, scoped to the Runtime endpoint;
Electron does not watch Git metadata or persist repository identities. GitLab
imports use the host-level Runtime clone API, which reserves the destination,
uses command-scoped credentials, and registers the resulting repository. The
GitLab picker retains its account/Space-owned repository list, clone badges,
search and destination across navigation and reconnects. Cached data is
presentation only: imports require verified GitLab status and a live repository
catalogue for the current connection generation. Electron verifies the submitted
account/endpoint owner before sending credentials and never reconnects a retired
import target. Local clone attachment publishes the new project without changing
Space or focus. Only a still-current renderer intent opens it; catalogue refresh
runs in the background. A cloned repository is preserved if attachment is
superseded by sign-out or daemon replacement. Isolated MR
checkouts also use Runtime, with repository-qualified cache paths and verified
worktree identities for discovery and cleanup. Legacy locations remain discoverable;
refresh and removal preserve dirty files, local commits, locks and workspace history.
Runtime's catalog supplies live worktree metadata to local and SSH workspace views.
Desktop imports old descriptors once, clears them only after Runtime acknowledges
validation, and keeps only navigation records thereafter. See
[Runtime Git ownership](../design/runtime-git-ownership.md).

Packaged Desktop onboarding installs only managed workspace-tool prereqs (`uv`,
Python, Node, and git). The local runtime daemon starts from the packaged
runtime launcher, which contains its managed Python image, runtime wheel, and
core dependencies. Its cold start only extracts that image; it does not invoke
`uv`, `pip`, or a package index. Desktop must not install `cairnly-local-runtime`
through `uv tool install`. If the embedded
distribution is damaged, PyApp runs `self restore` once and retries it; a
failed restore is terminal. Before Desktop accepts a healthy packaged daemon,
runtime-bindings performs a metadata preflight without staging or warming the
packaged image and removes obsolete install `config.json` files. The runtime
wheel carries release-embedded service routing,
`CAIRNLY_MESH_SECRET`, and its complete release variant manifest, with production
URL defaults; packaged startup does not depend on a Desktop-generated config or
variant file and strips ambient `CAIRNLY_VARIANT_FILE`/`CAIRNLY_VARIANT`. Of the former
config values, the
user's IANA timezone remains machine-specific and is passed as
`RUNTIME_USER_TIMEZONE` in the environment of each local or SSH runtime
process. This keeps relative-time
interpretation aligned with Desktop even when an SSH host uses another
timezone. Ambient routing variables and previously persisted routing URLs
cannot redirect packaged launches; source development retains explicit
environment overrides. Local and SSH packaged launchers remove ambient routing
variables before invoking Python. Exact runtime version and variant checks make
an older daemon ineligible for reuse. Restart and fresh-install paths refresh
metadata and remove obsolete configs before spawning; they never create
`config.json`. SSH
remotes use the same self-contained PyApp runtime artifact and layout contract
through `cairnly-runtime-bindings/node`;
there is no legacy uv-based SSH installer. A packaged desktop carries its host
launcher plus an
`artifactManifest` pointer. Runtime-bindings follows that pointer to the
canonical full-platform manifest when SSH needs another target, verifies the
manifest identity and artifact metadata, and checks the remote versioned
launcher by SHA-256 before transferring anything. A missing launcher is first
downloaded directly by the remote from the validated manifest URL. Only when
that fails does Desktop materialize the launcher in its local versioned
fallback cache and stream it over SSH. The remotely verified launcher remains
under `runtime/versions/<version>/packaged/<platform>/` and is reused on later
connections without another download or copy.
Electron main begins materializing the local embedded PyApp image as soon as
the app is ready, independently of Desktop MCP and renderer startup. Daemon
startup awaits both the shared image-warmup promise and Desktop MCP readiness,
so the runtime receives the required host environment without putting archive
extraction behind it. Automatic startup, onboarding, and workspace callers
observe the same warmup result; only explicit user repair can retry a failed
warmup.
First-run onboarding maps those implementation events into four user-facing
milestones: preparing Cairnly, setting up included files, starting Cairnly, and final
checks. The long image-extraction period is identified as first-time local
setup that requires no download. Raw command output and implementation terms
stay out of normal progress copy and are available only in failure details.
If local database migration reaches the terminal failure code, Desktop offers a
separate last-resort rebuild only after an explicit destructive-data
confirmation. The runtime first preserves the existing SQLite database, builds
and migrates a fresh candidate database, validates and reconstructs chat rows
from the durable local chat files, and installs the candidate only after those
steps succeed. Before preservation, Desktop waits for its runtime to exit; the
rebuild CLI also discovers older variant-scoped runtime locks, stops every
verified instance targeting the same database, and on Windows proves the
database plus SQLite sidecars permit delete/replace access. A remaining owner
fails closed without modifying the database and asks the user to close the
process or sync tool before retrying. The user must sign in again. SQLite-only
state such as custom provider credentials, queued prompts, and chat pin/archive
markers is not restored, but remains available in the preserved database for
manual salvage. Archived chats keep their conversation files for the recycle
bin, so a rebuild brings them back as ordinary chats.
Packaged runtime process startup keeps its eight-minute setup budget even when
Desktop supplies runtime repair. This intentionally exceeds the bounded
five-minute migration retry window, allowing `/ready` to publish the terminal
migration code and recovery actions instead of Desktop failing first with a
generic process-health timeout.
Runtime version changes do not stop other local-runtime daemons by themselves.
Production database initialization first compares the database's Alembic
revision with the new runtime's head. Only when the database actually needs to
change does the migration boundary stop verified older-version daemons that
target that database; the current instance and peers already running the target
version remain untouched. A no-op migration therefore neither interrupts
another client nor blocks another runtime for the full daemon lifetime.
This path is never automatic and never discards the original database contents.

Packaged Desktop registers a per-user login item and can start with
`--background`. In that mode Electron main starts Desktop MCP, runtime warmup,
the local runtime supervisor, updater, and a system tray without creating a
renderer window. Closing the final window leaves this host running on every
platform. The user-facing tray exposes New Chat, Open Cairnly, titled chat sections
for unread, running, and waiting-for-input activity, login startup, and explicit
full quit. Chat rows navigate directly to their conversation. The renderer
publishes only its unread projection, which Electron main caches so a
renderer-free background launch can display the last known unread chats;
Runtime `/api/runtime/activity` remains authoritative for active turns, background tasks, and
turns parked for user input; all three states keep the Runtime schedulable while
the main window is closed. Visible auxiliary windows such as Ghost Mode also
hold the same power-save lease as the main window. Electron main aggregates unique connected local
and SSH runtime endpoints. Runtime status, PID/port, start/stop/restart, and
diagnostic folders live under the Developer submenu. The tray and Settings
Runtime Manager share the same main-process runtime controls; an explicit stop
suppresses automatic recovery for the current login session, while explicit
full quit stops both the runtime and host. On macOS, the ordinary Quit action
offers to keep the tray host and runtime running in the background; the tray's
explicit full-quit action and OS shutdown still take the complete cleanup path.
macOS and Windows use Electron
login-item APIs; Linux uses the XDG autostart desktop-entry contract. AppImage
startup uses the persistent `APPIMAGE` launcher, not the temporary mounted
executable. Startup repairs enabled entries after updates or launcher moves,
including moves within the same version. OS-level disabled/approval state
remains authoritative.

The offline guarantee ends at baseline readiness. After that point, Desktop
may install the optional document-tools group online in
the background. Its failures are tracked independently and do not make the
already-ready runtime unavailable. The shell-command parser (`safecmd` +
`shfmt-py`) is not one of them: it ships in the baseline image, because shell
validation fails closed without it and SSH remotes never run the lazy installer.
The runtime status payload also carries a bootstrap protocol version. Missing
or older protocol metadata forces launcher replacement even when an older
build reused the same package version and command capability names.

The local runtime owns Desktop connectivity classification. Its cached health
payload preserves `gateway_reachable` for older clients and exposes independent
network-link, Internet, private-route, Supabase Auth, and gateway facts under
both `observed` and debounced `effective` snapshots. Adapter inspection uses
the already-packaged `psutil`. Auth and gateway checks run concurrently under
one three-second deadline. The bodyless public and private probes are diagnostic
and run under a second bounded deadline only after gateway failure; healthy
gateway checks do not contact those endpoints. The probes do not spawn `ping`,
PowerShell, or a Windows terminal. A successful remote probe can correct an
unrecognised adapter, but it does not overwrite the independent public-Internet
or hosted-service facts. Desktop waits for the current runtime's
first structured sample before enabling sign-in, and clears that sample whenever
the runtime is restarted. The supervisor rejects the entire result of any health
request that began against an older runtime process, so it cannot carry stale
health, recovery counters, or connectivity into the replacement process.
`/health/recheck` refreshes all facts for the renderer retry action.
That explicit retry runs all four remote probes concurrently under one
three-second deadline. While it is running, Desktop replaces the static Retry
copy with a visible checking state and reports whether the services remain
unreachable or the check itself failed.

SSH connection lifecycle is owned by an in-memory Electron-main host registry.
Hosts are derived from persisted Space records and keyed by complete SSH
identity plus authenticated-user scope; connection state and local tunnel ports
are never persisted. Startup initializes registry entries only. It does not
spawn SSH, bootstrap a remote runtime, or open a tunnel, and Space or project
list reads likewise perform no network work.

Before the initial Space snapshot arrives, the renderer's temporary local
placeholder stays disconnected even if the local supervisor is ready. It is
layout data, not authority to fetch machine settings or discover integrations.
The shell presents a neutral Loading Spaces state instead of local projects,
machine warnings or an actionable local Space. A failed inventory read offers
Retry against that same shared query; it never restarts the local Runtime.
Machine-owned pages and project activation wait for a real snapshot, while
account and app-only settings remain usable. Once a snapshot exists, a slow or
failed background inventory refresh keeps the retained view mounted. Pushed
Space changes supersede in-flight reads and cannot be undone by their results.
The inventory query is account-scoped. Returning to an account requires a fresh
main-process projection even when an equal cached snapshot exists; cache clearing
rebinds the observer without remounting routes or editors. Until then, neither
the footer nor Runtime actions expose the previous account's authority. Auxiliary
windows, including Pet, receive the same current Space projection after refreshed
transport credentials.
The sidebar footer places the account avatar, centered scrollable Space icons,
and the create button on one row. The create button uses the shared shadcn menu
for New Chat, New Space, New Issue (the existing Feedback & Issues form), and
Settings. The avatar retains account/update actions. Until inventory is ready,
machine actions are disabled while account, feedback, and app settings remain
available. New Space opens its setup dialog only after the menu releases focus.
The sidebar Space switcher calls the explicit `activateSpace` IPC operation.
`This Mac` resolves to the local runtime; an SSH Space requests its shared host
connection, validates the remote runtime, provisions transport auth, and then
publishes its endpoint without registering any folders. An empty Space and a
Space with missing or slow folders use the same machine-only path. Opening a
project registers only that folder on the already connected Runtime; a folder
failure does not fail, disconnect or retry its Space. Project-list refreshes
also run independently of machine readiness.
The renderer restores that Space's retained page or chat
immediately, independently of connection completion; only the current route
chooses project focus after its owning Space is connected. Project focus never
starts SSH, including when a connection fails or disconnects between renderer
dispatch and main handling. A verified replacement endpoint/generation re-applies
focus for the current route; late replies cannot republish an expired session.
Startup restoration uses the same Space activation owner, including saved
machines with no projects, and leaves the restored page visible on failure.
Readiness starts this intent once per account session; later Runtime restarts do
not replay it. External chat links from tray, notifications and Pet select the
known project's owning Space before focusing the chat. Unknown or removed projects
never borrow another machine. Selecting the already-connected active Space is a
no-op, so it cannot revoke an in-flight MR or Harness action.
Memory restores its selected document and index layout;
Marketplace restores each machine's filters and explicit project choice even
after leaving the page. These bounded UI preferences live only for the signed-in
session, separately from the fetched-data cache. Settings, Marketplace, New Chat,
GitLab import, MR Hub, and other runtime-scoped pages read the active Space URL
instead of presenting their own machine selector. Requests for the same host
share one in-flight operation, while different hosts connect independently. A
host remains desired for the app session after first use, unless explicitly
disconnected. Disconnect stops demand/retries and closes this Desktop's SSH
transport while retaining the saved Space and projects. Remove Space additionally
forgets its Desktop project registrations and returns an active removed Space to
This Mac; neither operation deletes remote folders, Runtime databases or chats,
or kills the remote daemon. Confirmations retain account-session and generation
ownership across asynchronous work.
Every pending SSH Space activation shows a non-modal progress dialog, including
automatic and warm connections that require no user input. Warm activation
shows a preparing state without replaying old bootstrap logs; disconnected
machines show the bounded live connection log. Space shortcuts remain available
during progress. No minimum display time delays activation. It closes automatically on
verified machine readiness, stays open with Retry on failure, and dismisses
obsolete results after another Space or account is selected. Closing its view
does not disconnect the machine. If activation requires interactive
authentication, the shared SSH terminal appears inside that same dialog, becomes
modal for authentication, and
retries the saved Space after authentication. Add Space uses the same live log
inside its existing dialog rather than opening a second modal. Logs are read
through the current account-scoped main-process host registry; retired bootstrap
progress cannot enter a replacement account's dialog.
The sidebar loads saved project navigation separately from machine activation.
Its first pending remote inventory shows labeled loading placeholders, not an
empty project/chat view. Background refreshes retain already-known projects;
machine readiness does not wait for folder lists.
Force-stop confirmation remains modal. Normal local shutdown/migration preserves
retryable slow-exit behavior; force-stop requires the confirmed process to be
gone, including when its ownership record vanished, before reporting success.
Shared connection notices scope retry feedback to the signed-in account, machine
and connection generation. A verified recovery through another entry point
supersedes old errors and pending authentication UI; later disconnects never
inherit an earlier attempt's failure or pending state.
Page-level machine status is a dismissible non-modal overlay dialog, not an
inline header that consumes content space. Explicit switch progress or SSH
authentication suppresses that status view so it cannot stack another copy or
reopen the same attempt on dismissal. Repeated status refreshes or a late
authentication lookup do not reopen a dismissed view. Independently owned chat
panes retain their scoped inline recovery controls rather than opening additional
dialogs.

A verified runtime-stop failure offers **Force stop and retry** in the connection
dialog, Add Space and the active machine notice. Confirmation warns that running
chats/tools on this account's shared remote Runtime are interrupted, but saved
data is not deleted. It is bound to the signed-in account, selected Space,
connection generation and failed-stop identity; switching account/Space or a
replacement connection revokes it. Main keeps the PID and process birth time
private and calls scoped `stop --json --force` with that exact expected identity.
Runtime retains ownership/storage checks, refuses a replacement or unverified
process, and never broad-kills by process name or deletes locked storage. Only a
verified successful stop permits normal machine-only bootstrap and auth staging.
Older launchers without verified stop diagnostics do not offer this action;
OS permission denial or an unkillable process can still require administrator
help or a remote-machine restart.

For signed-in users, local supervisor startup/error no longer replaces the
whole shell or unmounts retained pages. The local Space uses the same page-level
dialog, including structured repair actions and confirmed database recovery.
Before sign-in, startup recovery remains global; required app updates and
explicit compatibility blockers remain global in every Space. The local
network toast is mounted only while the local Space's runtime is ready, and a
composer shows local gateway health only for its own connected local project.
Leaving that Space, replacing its endpoint or changing account disposes the
network retry UI, so a late result cannot notify a different Space.

Advanced Settings chat-history recovery also belongs to the selected machine.
It scopes saved local or SSH folder identities to that Space's projects; it
never sends this Mac's folders to a remote Runtime. Checks and explicit recovery
confirmation require a current account/Space/Runtime generation. Switching any
of these discards diagnostic results and confirmation, while late replies cannot
alter the replacement machine's UI. Recovery retains the Runtime's backup and
non-destructive index-repair behavior.

The sidebar footer centers transparent Space icons, with normal foreground for
the active icon, muted foreground for inactive icons, a lightweight outline and
an active-selection dot. Connection status appears only in the hover/focus
tooltip, never as a persistent error badge or a replacement for the Space icon.
Local Spaces use the orchestrator's verified connection generation, including
same-address daemon restarts. Revocation and replacement reach the Space cache
after renderer transport credentials are updated and before the host-state
patch. Retained data remains visible, but a new generation must verify current
data before enabling mutations; host state cannot revive an old Space capability.
Right-click or Shift+F10 on an icon opens its Customize
Space menu without activating that Space. These local visual preferences remain
editable while the machine is inactive or disconnected. The draft belongs to
the account and dialog opening: account changes dismiss it, duplicate submissions
coalesce, and late save results cannot close or add errors to a newer dialog.
Failed saves keep the current draft editable for retry. The right-aligned + opens Add a Space:
connection dropdown, inline SSH host selection, suggested
editable name and an icon popover. SSH authentication details expand only when
needed. There is no separate identity/confirmation step and no folder browser.
`createSshSpace` validates and saves only the connection and visual identity;
the dialog then activates that machine through the normal runtime path, retaining
inline progress, authentication and retry. An empty Space lands on New Chat with
no selected project. Changing provider preserves a custom name and icon. Cancelling
before save ignores late configuration responses and never saves or navigates.
A committing save blocks dismissal and duplicate submission. Activation failure
leaves a clearly identified saved Space; Retry connects it without saving again.
Closing during activation leaves the saved machine available and prevents late
completion navigation. New connections persist the selected identity and a distinct
default color; reusing an existing connection preserves that Space's identity.
Cmd+Option+Left / Right on macOS and Ctrl+Alt+Left / Right on Windows/Linux cycle
to the previous / next Space (editable in Settings Shortcuts). Saved legacy
Ctrl+Tab / Ctrl+Shift+Tab defaults migrate to these bindings; other custom
shortcuts are preserved. Keyboard switching is immediate, restores focus in the
visible destination chat (or the active icon), and does not interrupt an open
authentication/confirmation dialog or menu. The same Space menu appears on New Chat; its project picker
only lists projects inside the selected Space. Marketplace also retains a
project picker scoped to that Space, remembers each Space's selection while
mounted, and derives both project ID and path from its current option set.
Changing its scope dismisses an open install dialog rather than silently
retargeting an installation. Customize Space changes its name, icon and color;
new Spaces receive distinct persisted defaults. Existing installs hand off their
customized Appearance accent to This Mac once; an explicit Space customization
is never overwritten. Startup uses the persisted accent until the saved Space
projection arrives. Settings Appearance edits the
active Space color, with app-wide light/dark intensity and texture. A short,
interruptible sidebar transition signals a Space change (fade-only for reduced
motion). A superseded connection may finish connecting in the background but
must not restore a project or navigate over the user's newer selection.

Footer, keyboard, inline selection and Add Space share `SpaceNavigationProvider`.
Its account/session-scoped in-memory store retains one allowlisted working route
per Space, including a settings section or MR selection. It contains no runtime
responses, endpoints, credentials or arbitrary query strings. Removed projects
fall back to a current project or the empty-Space page. Pending navigation cannot
record an outgoing page under an intermediate Space. Late connection, startup
restore and authentication lookups cannot replace a newer user selection. An
explicit initial route takes precedence over startup defaults.

Custom title bars (Windows/Linux and forced macOS) provide DOM targets only.
Each page renders its title and actions into those targets through React portals,
keeping its Space navigation, chat and pane providers intact. Moving a React node
into root-shell state and rendering it there loses those providers, which can
crash startup when the last project/chat is restored. A newer page owns the
title bar until it leaves, then the previous live page's slot resurfaces.

The authenticated app shell retains a separate live chat dock for each visited
Space, including split panes and their nested tools. Non-chat routes and inactive
Spaces hide these docks without closing terminals or browser tabs. Only the
visible root follows the URL or receives user commands; background tool calls
still resolve by their owning workspace/chat. Account changes and removed Spaces
discard their docks, and project removal closes only the affected panes. Native
browser cleanup considers all retained panes plus New Chat's standalone tools,
while visibility reports and terminal commands exclude hidden surfaces.
Conversation visibility also scopes shared Dialog, DropdownMenu, Select and HoverCard
overlays. Leaving a retained pane dismisses its temporary controls, including
controlled and uncontrolled menus, without unmounting the chat or reopening
the controls on return. The composer's read-only context-details and attachment
comment popovers use the same scope. Attachment previews hide immediately rather
than fading over another Space, while staged references and the editor remain
mounted. Annotation editors keep their draft outside the temporary
portal: leaving hides the editor immediately and returning resumes the draft.
Read-only previews dismiss; leaving during draft preparation invalidates its
late result. Submission errors stay inline with their owning draft, and a
disposed editor cannot close or report errors on a replacement. App-level
controls outside that scope keep the native Radix open-state contract.
Chat bottom sheets retain their unanswered state,
but only the visible pane containing the keyboard target handles Escape; focus
returns to that pane's own composer, not the first mounted composer.
Hidden outer Spaces and chat panes also pause model-catalog and Memory queries/polling and the
Working indicator's timer and animation. Returning to a pane refreshes eligible
Memory data and resumes elapsed time from the original turn start. The shared
chat stream continues while hidden. Transcript virtualization keeps the last
measured window instead of treating display:none as a zero-height transcript
and discarding its editors. Only that window stays mounted, not the whole
history. Hidden streaming bubbles unsubscribe from paint updates while keeping
their last view; revealing them reads the latest shared stream snapshot.
Within a visible chat, Memory also follows the independent navigation and
document-tab visibility, plus the enclosing tools shell. A visible navigator
refreshes only the index; a visible document refreshes its content and the index
used to validate paths. Hidden tabs retain their portal and selected note but
stop new reads, including after a reconnect. Reopening resumes eligible reads
through the owning Space's current endpoint.

Adding a project in an SSH Space locks folder browsing to that connection;
it does not offer another machine chooser. Add Project exposes only project
actions for the active Space; new machines are added from the footer +. The
shared setup components distinguish machine creation from project registration,
and existing standalone setup routes remain supported. Removing the last folder
retains the Space and its runtime. Local starter packs remain local-only.
MR Hub retains discovery and review data in the account/Space cache, but verifies
each new connection generation before allowing actions. Checkout destinations
are action authority, not retained presentation. Viewing an MR only reads its
Runtime workspace/chat catalogue; it never initializes or activates a project.
An explicit launch attaches the checkout's navigation record through an
account/endpoint-owned IPC operation without taking focus or reconnecting,
then creates or reopens the chat on that same Runtime. Cancellation, page exit,
Space selection and account replacement stop later launch steps and navigation.
The old renderer-global chat registry and automatic workspace warm-up are gone;
chat lookup uses the verified Space query cache with the Runtime client's
30-second request budget, and failures offer Retry rather than being treated as
an empty chat list. Same-generation transient MR refetch errors retry twice and
preserve verified controls and unsent comment drafts; authorization errors and
replacement-generation placeholders remain read-only. Connecting/reconnecting
never copies integration tokens between machines. GitLab/Harness credentials
are saved or disconnected only through that machine's Settings.

Chat's Create MR / Go to MR control uses the project's owning Space as well.
Discovery can retain same-account, same-Space MR links while disconnected, but
cached discovery never enables creation. Git identity, commit defaults, status
and push use the captured Runtime Git API rather than independently resolving
an Electron IPC target at each step. Creation rechecks the repository and branch,
coalesces pending submissions across component remounts, and stops subsequent
steps or navigation after dismissal, project removal, account/Space changes,
Runtime replacement or GitLab credential retirement. A request already sent
cannot be undone by closing the dialog. Failed discovery and project reads have
explicit retry controls; asynchronously loaded defaults never overwrite typed
titles or branches. The dialog keeps its actions visible in short windows.

Review reply and inline-comment drafts are retained per account/Space/review source
and thread or file for the current signed-in app session, with a 100-draft bound.
The source includes the canonical GitLab review URL, excluding userinfo, query
and fragment, as well as numeric project/MR IDs. Colliding IDs on another instance
cannot inherit the draft. An unresolved source disables editing/posting with an
inline explanation, without discarding text saved for a previously known source.
They can be edited against retained offline reviews, but Send requires a
verified current Space and the GitLab revision that rendered the action. A
credential/instance change revokes an old button synchronously, before React
redraws, while keeping authored text with its review. Closing the editor keeps text; Discard explicitly
removes it. A changed displayed diff commit requires resetting the old inline
line/anchor before posting. Returning to a pending submission does not permit
a duplicate send; a successful response clears only its submitted snapshot,
not newer writing or another account's draft. Off-page success marks only its
original discussion cache stale for the next visit without fetching a retired
endpoint. If that GitLab revision has been retired, success still clears only
its submitted source-keyed draft but never invalidates the replacement identity's
discussions or publishes completion UI there. Drafts are not posted automatically
or persisted across app restarts.
The selected diff file is also retained across tab changes, reconnects and
temporarily missing change data, for both small and large reviews. An available
file list validates that selection before enabling inline comments; a removed
path cannot silently retarget its draft to a different file. The shared file
tree retains its controller through React development effect replay and releases
it on a real surface unmount, so the initial selection is not lost.

Direct review actions use the same synchronous Space/GitLab ownership boundary:
approve/unapprove, resolve, freeform comments and CI/merge-check triggers cannot
use a control rendered before credential retirement. Merge and auto-merge keep
that owner through confirmation and recheck it before dispatch. They still send
the displayed head SHA. Resolve captures its Runtime URL and read ownership with
the request; an old failure cannot appear on a replacement connection, while a
current failure remains visible and retryable. These guards do not undo an
operation already accepted by the server.

The Pipeline status action opens and focuses the shared Build tab, including in
compact split layouts, instead of fetching a second response into local component
state. Build owns the refresh/retry control and retains its Space's saved pipeline
through disconnects, replacement tunnels and failed refreshes. Failed refreshes
are labelled beside Retry; a healthy view needs no extra status copy. Cached
results cannot enable offline refresh or fix actions. GitLab/Harness credential
retirement removes dependent pipeline presentation without discarding unrelated
review data.
Expanded pipeline jobs are retained separately as bounded session-only UI
choices for that Space, review source and pipeline ID. Refreshes, tab changes and
replacement tunnels do not reset the reading position. Each new pipeline opens
its first failure once; newly reported failures do not close a log already being
read. A different GitLab instance or account cannot borrow the same numeric IDs'
choices. Actual logs and requests remain under the verified query owner.

Pipeline action context is derived from the same query cache as the Build tab,
not a second project/MR-only map. Only the exact account, Space, Runtime URL and
connection generation may supply it. Failed, invalidated, refreshing or older
than 30-second reads are omitted, as are pipelines whose SHA differs from a
known MR head. Green/absent pipelines therefore cannot retain a previous failure
digest. Dispatch reads this cache synchronously after its ownership checks; it
does not make another pipeline request or wait for logs. This governs context
selection at send time rather than freezing logs in a handoff.

The user's explicit MR-to-chat selections and one-shot quick actions live in
the authenticated session's Space navigation owner, keyed by Space, workspace
and chat. This bounded 100-entry handoff is renderer intent, not an MR response
cache or durable association registry. It retains only the selected MR reference;
logs and file rollups are derived from verified query data when sending. A new
account gets a fresh handoff; removed Spaces/projects are pruned. The old global
map, sessionStorage records and context-update events are no longer read.
Pending actions require their original account, connection and Space selection,
expire after 30 seconds, and are atomically consumed only by the visible chat.
Returning to a Space cannot revive an abandoned queued action. Manual follow-ups
capture a fresh visible-chat owner. References and queued actions also carry
their originating GitLab revision. Credential replacement/removal or instance
changes discard that Space's references, including hidden and unmounted chats;
an already-rendered action cannot send before React has redrawn. Late launches
cannot enqueue a retired reference, hydrate it or navigate. A verified new MR
launch establishes a new reference without clearing other Spaces or independent
Harness data. This does not remove existing Runtime chats or undo requests
already dispatched. Summary dispatch no longer starts a detached
file-context fetch that could overwrite a newer handoff. Session-only MR references
survive navigation/reconnection, not an app restart; durable Runtime association
remains a separate contract to implement.

Space selection changes the endpoint for Runtime-scoped pages, not the endpoint
of an existing chat pane. Files and Git continue to use master's authenticated
Runtime APIs and live repository catalog. Electron retains SSH bootstrap/tunnel
ownership, native pickers, OS integration, and navigation records; this change
does not relocate those host responsibilities to the renderer.

Sidebar and New Chat chat-list queries resolve cache ownership from the
project's Space, not the currently selected machine. Account/Space/project
isolation prevents a cold Space from displaying the previously selected
Space's rows. Reconnects may reuse that Space's bounded in-memory last-known
rows while a new endpoint/generation refreshes; the request is enabled only
when the supplied endpoint matches the project's connected Space. Superseded
requests consume cancellation signals and cannot populate replacement queries.
Saved sidebar rows remain openable while disconnected; project expansion is UI
state, not connection state. Pin/rename/archive/fork and pagination are disabled
until the current endpoint's query succeeds. Failed refresh retains eligible
saved rows with Retry rather than showing an empty list. Opening a saved chat
navigates to its owning pane, where the shared Space notice owns reconnection.
Marketplace follows the same presentation boundary: saved items are read-only,
failed refresh is retryable, and community pagination restarts at page zero on
replacement endpoints. Neither UI converts cached data into query success.

New Chat creates a chat titled with its prompt cut short and marks that title a
placeholder (`title_is_placeholder`); a chat created untitled (CLI, VS Code)
counts as one too. Once the first prompt is durable, the runtime asks the
chat's own model, in the chat's own privacy mode, for a short title
(`local_runtime/chat/titles.py`) and swaps it in unless the chat was renamed
meanwhile. `metadata.title_source` records the origin: `placeholder`,
`generated`, or `user` for a rename, which is never replaced. Chats named at
creation (MR Hub, the Pet, forks, SDK sessions) keep their
names. The runtime broadcasts `chat_title_updated`; Desktop patches the loaded
chat and refetches chat lists, leaving an inline rename in progress alone. Any
failure keeps the placeholder; `AUTO_TITLE_CHATS=false` turns naming off.

Once a reply finishes in a chat on screen with no prompt queued, Desktop asks
`POST /chats/{chat_id}/prompt-suggestion` with that reply's `message_id` for
the user's likely next prompt and offers it as the empty composer's
placeholder with a Tab hint; Tab fills an empty composer (not one holding an
upload in progress) to edit or send, and typing or a running turn hides it.
The runtime answers for its newest finished reply only (a failed, stopped or
still-running turn has none, nor does a reply that leaves a plan awaiting
review), with the chat's own model in the chat's own privacy mode
(`local_runtime/chat/suggestions.py`; titles share its side-call helpers in
`chat/side_calls.py`). The model reads the user's earlier prompts (the last
20, each cut to 1,000 characters), the latest prompt, and the reply's whole
final answer: its text after the last tool call or reasoning, not the work
text between tool calls. The answer, a prompt or none, is cached in the chat's
`extra.prompt_suggestion` against that reply's message id, so other windows
and reopening the chat cost no second call and no history read. A failed call
caches nothing and answers 503, which Desktop asks once more and again when
the chat is next shown. Only a reply finished within 15 minutes is worth a
call, and `meta.json`'s turn stamp says so without reading the history, so
opening an old chat costs a couple of lookups. The next committed prompt
cancels a call in progress, including one whose history read was still
running. Settings → Customization → "Suggest a next prompt" turns it off
(`transcript.suggestNextPrompt`, on by default).

Composer models, catalog MCP metadata and resolved composer preferences share
that account/Space/generation cache. Retained chat panes resolve their machine
from the owning project, not the active Space; standard and incognito model
lists remain separate. Saved models remain visible but cannot change model or
effort until the current machine verifies its catalogue. The picker explains
saved/reconnecting/failed-refresh states and offers refresh when connected.
Default-model cleanup and MR launch consume verified models,
not cached presentation. Both automatic empty-list refresh and explicit refresh
check account, machine, endpoint generation and cancellation between requests;
an old refresh cannot resume after a replacement or logout. Composer effects
also wait for verified models before normalizing a saved model or effort.
Prompt submission preserves an explicit saved model and reasoning level while
the catalogue is unverified; it does not wait for a catalogue round trip or
silently choose a model from cached rows. The runtime still validates the saved
choice. Without a saved model, cached data cannot supply a default. The picker
describes that same saved choice even when its display metadata is unavailable.

Installed MCP servers, skills and workspace prompts follow the same owning-Space
contract. Global server summaries can be reused across that machine's projects;
workspace servers additionally key by project and folder, and skills/prompts by
project. MCP config is projected to aliases and display metadata before caching,
so env/header credentials do not enter this presentation cache. The Tools & Skills
dialog retains readable lists, names the disconnected/verifying Space and offers
refresh after connection. Its controls remain read-only until verified, and
handlers recheck the live owner before changing preferences. Slash suggestions
consume only verified inventory. Returning to a
warm project reuses its own data; removed projects never fall back to the active
machine. Projectless New Chat uses the active machine's global Tools/Skills
inventory. A successful Marketplace installation updates its exact account,
Space, generation and project skill cache immediately, before background refresh.
Dialog content scrolls within the available window height.

Settings Personalization and Memory use that same bounded presentation cache.
Saved response preferences remain copyable but read-only offline or after a
failed replacement refresh. Personalization retains user-edited tone and
instructions in the account's bounded Space view store across page changes and
reconnects, independently of the server cache. Reset discards only those edits,
including offline; it never updates the Runtime. Only a verified current query
can enable Save. Pending saves are shared across form remounts and belong to
their exact account/Space/endpoint; an older read cannot overwrite an acknowledged
save, nor can late completion clear a newer draft or announce success elsewhere.
GitLab settings retain only non-secret server details in the same account/Space
cache. Offline or failed-refresh views label status as last checked, preserve a
copyable instance URL and disable credential changes. A failed read offers an
in-place Retry only while the owning machine is connected. Unsaved tokens and
save feedback are discarded on account, Space or connection-generation changes;
tokens never enter query data or mutation variables. A verified current read
admits each save, but a later background refresh does not revoke a save already
owned by that connection. Success cancels older status reads before publishing
the acknowledged configuration; late completion cannot change another form.
Harness settings retain last-checked integration metadata with the same
account/Space/generation boundary.
Cold errors do not claim cached details exist. Shared Harness token drafts and
save feedback belong to one connection lifetime; late saves invalidate only the
owning Space's status. The app-wide tab visibility preference remains editable
offline. A hidden tab makes no automatic status requests; an explicit Manage
Harness connection action loads only Harness metadata without enabling the tab. Settings supports replacing and removing saved
tokens. Removal shares each service's account/Space mutation lock with saving,
requires a verified connected status and reconfirms its captured connection
before dispatch. Switching account, Space or Runtime revokes the confirmation;
late replies retire only the owning integration cache and cannot clear another
editor.
Successful GitLab token/instance changes and Harness token changes retire their
credential-dependent presentation rather than merely marking it stale. Removal
does the same. All owning generations and old in-flight reads are discarded;
other accounts, Spaces and machine-local repository/chat
discovery remain cached. Mounted queries reset in place and verify again. Only a
still-current GitLab write may publish its acknowledged status without another
read. A session-only integration revision also clears MR Hub's selected-summary
and mounted local state when GitLab identity changes; it is not a credential or an
authorization grant. Failed writes preserve the unchanged identity's cache.
MR Hub's compact Integrations menu navigates to these Space settings, even when
the machine is offline. Its first-time GitLab setup card uses the same route;
it no longer has parallel token dialogs, URL-only status queries or permanent
account-status rows in its footer.
Harness Hub also retains deploy/job rows per account, Space and filter while
binding requests to the current Runtime generation. Both HTTP errors and errors
inside successful response envelopes leave prior rows explicitly last-loaded;
cold failures are not empty lists or missing credentials. Mine/Everyone and
Failures/All filters are bounded session-only Space preferences. Disconnects
stop polling and invalidate action admission without discarding those views.
Routine 30-second refetches keep already-verified actions usable; a pending read
alone does not revoke the current account/Space/integration authority. Cold reads,
replacement generations, credential retirement and invalidated data still gate
action admission.
Page-level confirmations, insights and write feedback reset with the connection;
pending job writes remain shared per account/Space so remounting cannot admit a
duplicate.
Harness preparation, analysis results and launch feedback also belong to the
originating Harness credential revision. Replacement/removal retires them even
if the machine stays connected; a late response cannot reopen a dismissed or
superseded analysis. Machine-local project discovery survives Harness
credential changes. Branch-to-MR navigation captures
both its Harness source and the GitLab resolver revision, including its feedback.
Investigations choose an explicit registered project inside the selected Space,
not a second local/remote/notebook destination. The chooser opens immediately;
run context and projects load independently, and starting requires both current
verification and confirmation. Cancel revokes that exact preparation, while retry
preserves its explicit project choice. Transport failures offer retry instead of
being treated as genuinely absent logs. Backend replies that only carry a
`log_unavailable` explanation retain their existing missing-log semantics.
Chat creation, prompt acceptance and navigation belong to the captured account,
Space, project and Runtime generation as well as the prepared prompt's source
integration lifetime. Leaving that owner prevents subsequent steps; there is no
local fallback or credential copying. Pending launches remain
shared across page remounts, and rejected prompt acceptance leaves a retryable
error on the source page. Completed launch mutations detach their observer so
the temporary prompt/log variables are garbage-collected; pending mutations
remain registered until settlement to prevent duplicate creation.
Personal memory follows the active machine; project memory follows its owning
Space, including in background panes. Previously loaded documents and index rows
remain browsable on disconnect, while Refresh and polling require a matching
connected endpoint. A racing session lookup cannot send a request after
cancellation or cache data under another endpoint's key. These are in-memory
views, not new persisted settings, transcripts or credentials.

OpenSSH owns host-key confirmation and writes accepted keys to the user's normal
`known_hosts`; Cairnly never persists password, passphrase, or verification-code
input. Electron retains one native OpenSSH process per connection identity,
using a PTY on POSIX and ConPTY on Windows. The authentication dialog attaches to
that process. Closing a connected dialog only detaches its view; cancelling the
last pending authentication view closes the waiting process.

The retained process supplies loopback SOCKS forwarding and runs a temporary
Python command bridge on the remote host. Bootstrap and pre-workspace folder
discovery use independent framed command channels over that connection; binary file data
never passes through the terminal. Runtime HTTP/WebSocket traffic uses the same
connection through a local TCP forward. No ControlMaster or password replay is
needed. The bridge uses Python 3.6 or newer from the remote PATH, falling back to
the installed runtime launcher's managed interpreter. A host with neither gets
an actionable prerequisite error. The bridge and its subprocess groups are
terminated when the owning SSH command ends.
The tunnel manager periodically probes the forwarded runtime's authenticated
`/health` endpoint, and a renderer socket drop accelerates that check. Two
consecutive failed probes are required before a live SSH process is replaced;
an SSH process exit starts recovery immediately. Each host owns a stable
loopback relay for the app session, and replaceable SSH forwards are swapped
behind it. Recovery first forwards to the known remote daemon with its in-memory
port and transport token. Only a missing, restarted, or incompatible daemon
falls back to full bootstrap and auth staging. Neither transport recovery nor
full bootstrap waits for folder registration.
The retained SSH process enables
OpenSSH server-alive request/response heartbeats after 15 seconds without
incoming traffic. Three unanswered heartbeats terminate the half-open transport
and feed the same host recovery path. This process-level heartbeat continues
independently of Electron renderer activity; the authenticated runtime health
probe remains the application-level liveness signal.
After the operating system resumes, Electron waits two seconds for networking
to settle and immediately probes only desired, currently connected hosts. A
failed wake probe uses the existing tunnel-disconnected recovery path, while
idle hosts remain untouched. Repeated resume events and overlapping health
checks are coalesced.
Each explicitly requested host connection creates a private, timestamped log
under the Desktop log directory. Visible attempts, bootstrap progress, tunnel
drops, and quiet recovery stay in that file until disconnect; a later explicit
reconnect creates a new file. The host registry publishes the current log path
and connected timestamp so the sidebar can show live uptime and open a
non-restorable, read-only log tab in the active task or New Chat draft's Files
dock. The renderer requests the log by host ID rather than receiving arbitrary
local-file access; the main process reads only the registry's current path and
caps the preview at the newest 2 MB.
When `stage-auth` or `remote-up` fails, it adds credential-redacted tails from
its scoped `runtime.log`, `server.log`, and `access.log` to the structured failure payload.
Each tail is capped at 32 KiB before leaving the remote host, validated and
redacted again by Electron main, and appended to the private host connection
log only for the final failed attempt. Successful connections never transfer
runtime logs, and the complete remote files remain on the remote machine.
Workspaces retain their endpoint and cached chat state while recovery is active.
Exhausted immediate attempts produce one deduplicated unreachable notification,
then quiet jittered retries at 30/60/120/240 seconds and a five-minute cap.
Logout, authenticated-user change, an explicit low-level disconnect, or app
shutdown invalidates in-flight work and closes both the tunnel and relay.

Remote bootstrap distinguishes process liveness from application readiness.
The CLI treats `/health` as proof that the daemon owns its port, but both
`stage-auth` and `remote-up` require `/ready` before publishing the endpoint.
Structured readiness failures retain their code, retryability, and request ID
through Electron main. Transient readiness failures use the normal bounded and
quiet retry policy. Terminal migration or data-version failures stop after one
attempt and publish `runtime_failed`; they are never reported as an unreachable
SSH machine and are not retried until the user explicitly retries.

The renderer always receives configured Spaces and their saved project
children from persistence. An SSH Space outlives its projects, so removing the
last project does not remove or disconnect the environment. Unused Spaces are
idle rather than failed and connect through Space selection, startup restoration
or explicit retry, never merely by restoring a project's cached route.
Host state
publishes the session-stable relay URL, relay and remote ports, endpoint
generation, and all workspace IDs on that host. Main maps a validated endpoint
to those workspaces together and retains it during transport recovery. The
mapping is cleared on explicit disconnect or auth-scope change.
Generation checks keep slow or stale activation and connection results
from overwriting newer focus or endpoint state.
The selected remote workspace owns a compact connection notice immediately
above its composer. A newly added project shows setup progress from the idle
state onward, an existing chat keeps the same notice in its loading composer,
and an open chat changes to a reconnect action after the host becomes
unreachable. Ephemeral bootstrap events are keyed by host in the renderer and
mapped to user-facing stages such as checking, copying, preparing,
authenticating, and starting; raw SSH commands and bootstrap errors are not
shown in this surface. The notice disappears after the shared host endpoint is
connected. A failed remote runtime remains visible with failure-specific,
localized copy and Retry and Copy details actions. The copied payload contains
only the host/workspace identifiers and sanitized failure classification; raw
SSH output, database errors, paths, and credentials stay in runtime/main logs.

`ClientViewState.runtimeUrl` always identifies the local app runtime and remains
the bootstrap and authentication authority. It is not the runtime-selection
model. Electron publishes a separate active-Space snapshot whose URL drives
runtime-scoped pages. Project-scoped traffic still uses
`workspaceRuntimeUrls[workspaceId]`; the active chat stream, chat CRUD,
attachments, tools, skills, files, terminal, and memory resolve that binding
explicitly. A disconnected Space or unmapped SSH project never falls back to
the local runtime.

The local app runtime remains the authentication authority for SSH workspaces.
Before `remote-up`, Electron main reads the local runtime's current Supabase
access token (never the refresh token) and streams it over SSH stdin to `cairnly-local-runtime stage-auth --user-id <id>`. The remote CLI
writes the token through the runtime's scoped auth store and asks an already
running daemon to invalidate its auth cache. After each local refresh, main
re-stages the new access token to every connected host
(`restageSessionToken`); the remote runtime never refreshes. The token never appears in SSH
arguments, progress events, logs, or persisted workspace records. Main exposes
the tunneled endpoint only after remote `/api/auth/whoami` resolves to the same
authenticated user.

Every SSH runtime daemon also starts with `serve --require-auth`. `remote-up`
returns that daemon's random transport token over SSH stdout; it is distinct
from the user's access token and is never persisted by Desktop. Main attaches
it to the tunnel health probe and scopes runtime-bindings HTTP calls to the
exact forwarded URL before validating `/whoami`. The renderer receives it only
in ephemeral host-state and workspace-session IPC, then scopes both HTTP and
WebSocket clients to that URL. A transport-only reconnect retains the same relay
URL, token, and endpoint generation. Replacing the remote daemon rotates the
token and endpoint generation. Explicit disconnect, auth change, and shutdown
clear the token before the endpoint
mapping is removed. An older daemon without a
transport token, or without `/api/auth/reload-session`, is stopped and replaced
before publication. After auth staging, `remote-up` calls the same Runtime lifecycle
controller as local `ensure`, under the instance control lock. It retires only a verified older
release in the same channel and scope before starting the installed release.
Startup, reuse, readiness revalidation, and recovery all use that controller;
SSH keeps only its response formatting, installation and transport responsibilities.
Successful auth staging alone does not mean the old daemon was upgraded.
An incompatible or unverified owner is never published as the new endpoint.

Renderer chat transport follows the same boundary. It keeps one
`ChatStreamManager` per normalized runtime URL, so the local runtime and any
connected SSH runtimes can stream concurrently. Every chat operation carries
an explicit `{workspaceId, runtimeUrl, chatId}` target, and hot hydration and
stream state are keyed by `(workspaceId, chatId)`. Publishing a connected SSH
endpoint immediately opens its WebSocket, before the first chat is selected.
Socket.IO reconnects to the stable relay URL and rejoins rooms after a forward
is replaced. A true daemon or credential replacement changes the endpoint
generation, suspends and reuses that host's stream manager, then rejoins desired
rooms and resumes active streams. Remote socket or authentication failures never
log out or disconnect the local runtime. Mounted background panes cannot
activate an unused host, but panes on a host that was already requested may
continue streaming while focus moves elsewhere.

Cold chat hydration overlaps the Socket.IO room join with the durable chat
record request. Panes share the read, but only a still-mounted consumer can apply
its result against the current workspace endpoint and runtime session generation.
Full-pool teardown invalidates earlier reads even when the next login reuses the
same runtime URL. Retry reloads only the failed chat, without reloading Desktop
or activating a machine. Offline cold panes use the shared owning-Space notice;
loaded history stays visible, independently of local supervisor health. Read
failures name their Space and keep technical details collapsed by default.
When a host becomes ready, its endpoint is published independently of saved
folders. Focused-folder registration is separate and duplicate requests for the
same folder, account and connection generation share one in-flight operation;
only Electron-store persistence is serialized. A stale registration cannot
restore a removed project, publish an expired endpoint or override newer focus.
Remote Git status, complete untracked-file expansion, and diff statistics come
from one authenticated Runtime API request through the SSH tunnel. Workspace file-index requests are single-flighted
and receive their full cache lifetime after a slow remote load finishes.
The Add Project remote folder picker retains recently visited directory results
for the picker session and keeps cached rows interactive during background
refreshes instead of replacing them with a loading surface. The workspace file
tree likewise keeps its cached root visible if a background refresh encounters
a transient SSH failure.

Runtime auth and gateway calls are covered in
`docs/flows/auth-and-gateway.md` under "Runtime Client Flow".

## Workspace Template Cache

- The runtime stores complete workspace template snapshots under its scoped
  data directory at `cache/workspace-templates/`, keyed by category and
  Marketplace version.
- The Desktop starter-pack picker renders only templates whose payload snapshot
  is complete. Its React Query result and the runtime catalog both refresh
  after one hour.
- General `1.0.0` is packaged with the runtime and seeds the same disk cache, so
  it remains listed and can construct a workspace before Marketplace is
  reachable. Marketplace metadata can replace it with a newer version.
- Workspace creation copies from the local snapshot. Marketplace metadata and
  the remote payload are fetched only for a missing or stale version, with the
  last complete snapshot retained when refresh fails.

## Automatic Context Compaction

Runtime estimates how large the next request is and compacts the history into a
new durable segment once that reaches the trigger: before a turn starts
(`preflight_compaction`), before each model request within a turn
(`DurableContextManagerCapability`) and after a completed turn
(`post_turn_preflight`). Subagents compact their own runs the same way
(`SubAgentContextManagerCapability`).

**How a request is measured** (`harness/context_tokens.py`,
`harness/context_capability.py`):

- The messages, weighted by what the text is made of: ASCII words at four
  characters a token, digits and punctuation (code, JSON, logs) at 1.7, and
  every other character (CJK included) as a token. Images, audio and documents
  count a fixed amount each.
- Plus what every request carries besides its messages: the instructions and
  the tool definitions (about 35.6K provider tokens on the desktop agent).
- Corrected by the provider: after each request, its reported input tokens
  divided by our estimate of that request scale the next estimates (bounded to
  0.5–4x). The chat keeps these measurements (`ContextTokenLedger`) across
  agent rebuilds; a different model starts over.

After a turn, either measure can call for compaction: the provider's count for
the turn's requests, or the recount of the history the next prompt joins. A
compaction during the turn clears the provider's earlier count, which described
the history it replaced.

**The trigger** is a Runtime preference, so each Space has its own: Settings →
LLM → Context compaction, stored as
`<data dir>/context-compaction-preferences.json` and served by
`GET`/`PUT /api/preferences/context-compaction`.

- `threshold_percent` (50–95, default 85): share of the model's context
  window.
- `threshold_tokens` (32,000–10,000,000, default none): an optional token
  count; compaction starts at whichever of the two comes first.

The pair resolves to one fraction of the chat model's window when the agent is
built (`ContextCompactionPreferences.compact_threshold`). At run time the
trigger is never below what every request carries plus room for a conversation
(16K tokens, or a quarter of a small window), and a request whose conversation
is smaller than that room is not compacted: when the instructions and tools
alone nearly fill the window, a summary cannot help and compacting every
request would only pay for summaries. The preference is a build input, so a
chat adopts a change at its next turn; an unreadable file falls back to the
defaults. `context_usage` events carry the measured size and the effective
`compact_threshold` and `will_compact`; the composer's context indicator shows
them.

**The context panel.** Clicking the composer's context ring opens what fills
the context: messages, system tools, MCP tools (by server), memory, the system
prompt, skills and MCP server instructions, then the autocompact buffer (the
window above the trigger) and free space, the input served from the
provider's prompt cache (for the last request, recorded from its usage, and
for the whole chat), how far automatic compaction is, and a Compact session
button (manual compaction). Every context update the chat
records keeps the ledger's snapshot with the segment (`context_info.breakdown`:
the overhead by source, the calibration and the trigger), and
`GET /api/workspaces/{workspace_id}/chats/{chat_id}/context` serves it
(`chat/context_breakdown.py`); the conversation is the measured size less the
rest. The same snapshot restores a chat's calibration after a Runtime restart.
Sources are told apart by pydantic-ai instruction and tool ids: the memory
capability is `memory`, the skills toolset `skills`, each runtime-owned MCP
server `mcp_<server>`, and `mcp.json` servers' tools are named
`mcp__<server>__<tool>`; every other instruction counts as system prompt.

**The summary** is written from the whole history
(`harness/summarizer.py`): every message, with tool output cut to its first
500 characters. A history larger than 60% of the summary model's window is
summarized in consecutive parts, oldest first, and the parts' summaries merged.
(Upstream kept only the last 16,000 characters.)

## Automatic Context Overflow Recovery

Runtime recognizes `context_length_exceeded` in provider error types or codes.
For generic request errors it also recognizes explicit input/context overflow
messages (for example, “Input exceeds maximum context length” and “Prompt is too
long”). This fallback covers direct providers and gateways that do not normalize
errors. Text matching is limited to missing status or HTTP 400/413/422 and reads
only diagnostic text, not echoed request fields. Specific auth, guardrail, quota,
and other typed failures retain their own handling. Output-token configuration
errors are not treated as input overflow.

A recognized overflow enters the existing reactive compaction flow: publish
inline compaction events, summarize and rotate the active segment, then retry
with compacted history. A repeated overflow does not start a compaction loop;
only one reactive compaction attempt is allowed per turn.

## Manual Conversation Compaction

In an existing Desktop chat, select `/compact` in the command picker or submit
`/compact` on its own. Runtime summarizes the active conversation context into a
new durable segment without adding a user message or generating an assistant
reply. Earlier transcript segments remain available. The command requires an
idle chat; empty history is skipped, and summary generation failures preserve
the active history. Desktop displays progress and reloads the summary and
context estimate when the request finishes.

## Recycle Bin

Archiving a chat hides it from every list but keeps its conversation on disk;
only a turn suspended at an approval, and its recovery checkpoint, are dropped
with the chat's agent. Deleting a project removes it from the sidebar and keeps
its whole desktop record in the store's `removedWorkspaces`; the runtime keeps
its workspace row and chats as before. Settings → Recycle bin lists both.

- `GET /api/chats/archived` lists archived chats across workspaces, the most
  recently archived first, kept to repeated `workspace_id` filters. Desktop
  passes its listed projects and the deleted ones. Chats archived before
  conversations were kept have no segments left and are left out, as are the
  runtime's internal workspaces.
- `POST /api/workspaces/{workspace_id}/chats/{chat_id}/restore` makes a chat
  active again; restoring a chat of a deleted project restores the project
  first. `…/purge` deletes an archived chat, its files and its row; a live chat
  answers 409. `POST /api/chats/archived/purge` empties the bin for the given
  workspaces.
- Restoring a project puts its record back and registers the folder again. The
  runtime's upsert returns the same workspace id for the same folder and key,
  so its chats reattach. A project whose folder is gone cannot be restored.
  Adding the same folder back through the sidebar also takes it out of the bin.
- Deleting a project for good calls `DELETE /api/workspaces/{workspace_id}`,
  which removes its rows and the runtime's data folder for it (chats, memory,
  settings). The project folder itself is never touched.

## Chat Sharing

The chat header's **Share** control publishes a read-only snapshot of the chat
to the web client. Runtime routes `GET`/`POST`/`DELETE
/api/workspaces/{workspace_id}/chats/{chat_id}/share` look up, publish (or
refresh) and delete the share link; the runtime renders the committed transcript and
uploads it to the web-client BFF with the user's session, so the renderer never
holds a hosted credential. A reply still streaming is not included until the
user updates the link after it finishes. Incognito chats cannot be shared. See
[Shared Chats](web-client.md#shared-chats) for the transcript format, storage
and viewing rules.

## Hand-off Between Spaces

**Hand off**, a button in the chat's title bar (also in its title menu) and an
entry in a sidebar chat's menu (right-click or **…**), moves a Chat and its
project folder to another Space (This Mac → SSH, SSH → This Mac, or between
SSH machines) so the task continues there. All of them open the one dialog
that `HandoffProvider` owns in the main window; the sidebar entry is disabled
while the chat is offline or has a live turn. It is an experiment, off by
default: it appears only after **Settings → Experimental → Hand-off** is on
(it also needs SSH workspaces), and Electron main refuses hand-off requests
while it is off. It replaces copying the folder with rsync and copying the
Runtime's per-workspace data by hand. The user only picks a connected target
Space; `HandoffService` in Electron main runs the rest:

1. **Plan.** `POST /api/workspaces/{ws}/handoff/project` on the source returns
   the project's hand-off identity: a stable `hp_…` ID the source Runtime
   records for that folder, its name, and its Git root commits. The target's
   `POST /api/handoff/plan` decides where the project goes. A project it has
   held before is updated in that folder (`update`): its own copy, or the
   project's original folder when it is coming home. Otherwise it gets a fresh
   copy (`create`) at `<data>/handoff-projects/<id>/<name>`, keeping the folder
   name, beside the Runtime's other managed checkouts. Each Runtime keeps these
   records in `<data>/handoff/projects/<id>.json`. The agent's file tools treat
   the rest of the data dir as protected Runtime data, but a Chat whose project
   is a Runtime checkout there (a hand-off copy or an MR checkout) reads and
   writes that project like any other.
2. **Chat first.** `GET /api/workspaces/{ws}/chats/{chat}/handoff` packs the
   Chat folder (segments, `meta.json`, plans, Scratchpad, submission ledger)
   and the workspace memory. A running turn, pending approval or compaction
   answers 409, so a busy Chat stops before any files move.
3. **Project.** `POST /api/workspaces/{ws}/handoff/files` packs the folder: for
   a Git checkout, tracked plus untracked-but-not-ignored files, plus either the
   repository itself (`create`; a linked worktree becomes a standalone
   repository) or a `git bundle` of only the commits the destination lacks
   (`update`); for any other folder, every file. Electron streams the archive
   into `POST /api/handoff/files` on the target with byte progress; the target
   re-plans from the archive's project ID and unpacks beside the destination
   and renames into place (`create`), or updates in place (`update`). A Git
   update moves the checkout to the source branch and commit, mirrors the
   working tree, keeps destination commits that would be lost and its
   uncommitted tracked changes under `refs/cairnly/handoff/<timestamp>/`, and
   copies untracked or ignored files it overwrites with different content to
   `<data>/handoff/backups/<id>/<timestamp>/`. A plain-folder update mirrors
   the files too, using each file's size and nanosecond modification time at
   the last transfer: files changed there since then go to the same backup
   folder before being replaced or removed. Archive member names are checked
   before anything touches the disk; absolute paths, traversal and paths
   through symlinked directories that leave the destination are skipped with
   a warning. Submodules keep working in a fresh copy of an ordinary checkout;
   from a linked worktree they arrive as files, and an update keeps the
   destination's own submodule repository (both with a warning).
4. **Register.** The folder is attached to the target Space through the
   ordinary local or SSH attachment, so it appears as a project.
5. **Publish.** `POST /api/workspaces/{ws}/chats/handoff` re-keys the Chat to
   the target workspace and owner (keeping its ID unless taken), publishes the
   Chat and segment rows in one SQLite transaction and adds memory entries the
   target lacks. `metadata.handoff` records the origin; while it is set, the
   system prompt tells the model the project's old and new locations.
6. **Complete.** `POST /api/workspaces/{ws}/chats/{chat}/handoff/complete`
   records `metadata.handed_off_to` on the source Chat and, by default, moves
   it to the recycle bin. It first checks the Chat against the revision the
   export reported (`X-Cairnly-Handoff-Revision`); a Chat that was used or became
   busy during the transfer is left in place with a warning, because that
   activity is not in the copy. Imports of one source Chat are serialized.
   The renderer then opens the Chat in the target Space.

Archives travel as raw gzip bodies through the existing authenticated Runtime
tunnels, so no second SSH login, rsync or shared ControlMaster is needed. Each
step re-checks that both Spaces keep the generation the user chose; a reconnect
or account switch stops the hand-off. It can be stopped until the target has
the project. Index staging is not preserved on update (changes arrive
unstaged), and Git-ignored files such as dependencies stay behind. Managed
copies are not cleaned up automatically yet.

## Artifacts

Artifacts are shareable outputs the agent makes in a workspace: a `document`
(Markdown), a `plan` (Markdown), `slides` (one JSX/TSX module whose default
export is an array of slide components on a 1920x1080 canvas), a `poster`
(one JSX/TSX module default-exporting a component on a fixed canvas chosen by
`export const size`), an `html` page (one self-contained file that may load
libraries from the allowlisted CDNs) or a `react` component (one JSX/TSX
module whose default export is a component). Everything is web technology;
nothing produces .pptx or .docx unless the user asks for it.

- An artifact is a folder in the runtime data dir's `artifacts/` folder,
  outside every workspace, laid out like a small static site: its file, named
  from its title with an extension per kind (`.md`, `.plan.md`, `.html`,
  `.jsx`, `.slides.jsx`, `.poster.jsx`; 2 MB at most), and an `assets/` folder
  for the images and fonts it references by relative path (`assets/logo.png`;
  10 MB each, 25 MB together). `add_artifact_asset` copies one in from a file
  the agent can read or an `https://` URL (through `safe_download`); auto
  review treats it as an in-project write unless the source looks like a
  credential. It reports the image's size and whether it is transparent
  (`image_info.py`, header bytes only: the runtime has no image library) and
  tells the agent to judge it in place: once placed, it looks at the artifact
  (`view_artifact`'s screenshot) and takes the image out if it does not fit.
  It never returns the image itself, which every later model request of the
  turn would resend (a 1.2 MB photo timed the upload out). The instructions
  allow images only where the subject has to be seen, and real ones, never a
  drawn imitation of a real product, logo or person. To find them,
  `web_fetch` lists an HTML page's images by absolute URL (its share image,
  links to image files, `<img>` sources, then image URLs in its scripts), and
  `safe_download` names the agent in its User-Agent (Wikimedia refuses
  generic clients). Desktop refreshes an artifact's assets after an
  `add_artifact_asset` call, as after a file edit. Artifacts belong to the user: they stay when the project folder is
  cleaned up and when the workspace is deleted for good (which removes
  `workspaces/<ws>/`), until the user deletes them on the Artifacts page.
  There is no version history: the file is the artifact, and the agent
  changes it with its ordinary file tools (`read`, `edit`, `write`) by its absolute path.
- That folder is a writable root of every chat's file sandbox except
  incognito ones (`build_backend(..., artifact_root=chat_artifact_root(...))`;
  protected-writable when Scratchpad
  fences off the rest of the data dir), and the console capability lets edits
  to existing artifact files (a known extension, in an artifact's own folder,
  symlinks resolved first) skip the workspace edit approval, the way
  Scratchpad `work/` does; deny rules still apply. Any other write there asks.
- `ArtifactsCapability` (`harness/capabilities/artifact/`) gives build-style
  modes `create_artifact` (writes the file and registers it, returning its
  absolute path) and `list_artifacts` (those made in this workspace), and
  tells the agent when to make one: when the user asks, or when the answer is
  a substantial standalone piece worth keeping or sharing. It sits right
  after `PlanCapability`, and is offered only where an artifact can be made,
  looked at and shown: in a chat, outside plan mode, with a desktop app
  attached (so not to the CLI on its own, nor to an SSH runtime, which the
  desktop app does not serve), and not in incognito chats, since an artifact
  outlives its chat. Auto review treats `create_artifact` as an in-project
  write.
- `ArtifactStore` (`persistence/artifact/artifact_store.py`) keeps one
  registry beside the folder, `<data-root>/artifacts.json`: id
  (`art_<10 hex>`), kind, title, file name, the workspace and chat that made
  it, and its last known web share (`share_id`, `url`, `visibility`), so lists
  show sharing without asking the web client. Lists read each file's size and
  modification time; a registered file that is gone shows as missing. An
  `html` artifact the agent makes as a report (`create_artifact(report=True)`)
  is recorded as one (`report`), carried by forks, copies and shares, so
  Desktop shows and filters it with the documents (`artifactLook`) while it
  still runs as a page.
- Routes under `/api/artifacts` list artifacts (all, or `?workspace_id=` for
  the ones made in a workspace), read one with its file content, rename one
  or hand it to another chat (`PATCH`, which freezes its link's key in the
  record as `share_key` so its web link survives the move), delete one
  (its web link first, so a link that cannot be removed keeps the artifact),
  and look up, publish (the file as it is now; an optional body
  `{"visibility": "link" | "public"}` says who may find it, omitted a new link
  is `link` and an existing one keeps its visibility), set the visibility of
  (`PATCH`, `link` or `public`) and delete its web share. Sharing is refused
  when the chat that made it is incognito. `GET /api/artifacts/public` and
  `GET /api/artifacts/shared/{share_id}` proxy the public gallery (most
  popular first) and a shared artifact's content from the web client (each
  item carries `visibility`, `likes`, `dislikes`, `forks` and the user's
  `my_vote`), `PUT /api/artifacts/shared/{share_id}/vote` likes, dislikes or
  clears the user's vote, `POST /api/artifacts/clone`
  copies a shared artifact into the user's own (recording its `source`: share,
  title, owner; then, best effort, telling the web client so the copy is
  counted: a failure never fails the copy), and `POST /api/artifacts/{id}/fork`
  copies one of the user's own (its `source` names the original artifact; the
  fork has no web link).
  Both can go straight into a chat, and both carry the assets.
  `GET /api/artifacts/{id}/assets` returns the assets as `data:` URLs for the
  pages that show the artifact, and `/archive` the folder as a zip (Desktop's
  Download when there are assets). A share uploads the same zip with a
  manifest. See
  [Shared Artifacts](web-client.md#shared-artifacts).
- The Artifacts page is reached only with the **Artifacts** experiment on
  (Settings → Experimental, off by default, `artifact-availability.tsx`): with
  it off, neither the sidebar nor the command palette offers it and its route
  redirects to New Chat. Everything else is unchanged: artifacts in chats, the
  Artifacts panel and the full-page viewers its links open, and the runtime's
  artifact tools.
- Desktop builds on that. Every artifact chat starts on the New Chat page:
  making one (the Artifacts page's kind tiles), **Fork and edit** (a copy of
  the user's own artifact or of a shared one, changed in a new chat, the
  original untouched), and **Ask Cairnly to fix** from the full-page viewer (an
  edit in place, the artifact handed to the new chat). The page's `artifact`
  search param carries the intent (`features/artifact/artifact-intent.ts`);
  the page shows it as a pill above the composer, starts in **No project**
  where the Space allows it, and once it has made the chat
  (`artifact-chat.ts`) forks, copies or hands over the artifact and words the
  first message: the kind, its bundled skill and the file, then the user's
  words. The chat shows that instruction as a chip
  (`parseArtifactRequest`). The agent's `rename_artifact` retitles a reworked
  copy; its file keeps its name. None of these start in a Remote SSH Space,
  whose runtime has no artifact tools since the desktop app does not serve it
  (`artifact-availability.tsx`): the Artifacts page shows a note in place of
  the kind tiles, Fork and edit and Ask Cairnly to fix are left out, and a stale
  link on New Chat starts a plain chat. An artifact chat is never incognito
  either: the intent switches Incognito off and hides its toggle.
- Four bundled skills guide the agent per kind of work: `artifact-reports`
  (outline first, then one section per file edit), `artifact-slides`,
  `artifact-posters` and `artifact-dashboards`. The artifact instructions name
  them, and four workspace templates (Reports, Slides, Posters, Dashboards) in
  the template catalog point at them too. A report is an `html` page by
  default, in the instructions, the skill and the Artifacts page's starting
  prompt; a Markdown `document` only when the user asks for Markdown or the
  text is headed for a wiki, GitLab or an email. All four build on a
  fifth bundled skill, `artifact-base`: the brief, planning, facts, checking
  with `view_artifact`, the neutral review, revising, the shared Avoid table,
  and references for Chinese text, charts and images. Each declares it under
  `metadata.requires.skills`, and `load_skill` delivers it ahead of the first
  one loaded in a conversation (skills flow, "Skills that build on another").
  Detail needed only sometimes stays in `references/`, read with
  `read_skill_resource`; reports add their own for Markdown, diagrams
  (Mermaid from cdnjs or inline SVG) and drawing charts on a page.
- The agent checks its own work with `view_artifact` (read-only for auto
  review), there in every chat that has the artifact tools. The runtime
  reads the file and calls the desktop MCP host's `artifact_render`, a tool
  the builder always hides from the model
  (`_DESKTOP_MCP_INTERNAL_TOOL_NAMES`). Desktop main
  (`services/artifact-render/`) draws the artifact's capture page
  (runtime-bindings `artifact/capture.ts`: a poster or one slide on a
  real-size canvas, every slide on an overview sheet, JSX elements stamped
  with their source line) in a hidden offscreen window with its own in-memory
  session, loaded from the same `artifact-sandbox.html` as the panel. It waits
  for the page to mount and settle, sizes the window to what it drew, and runs
  an in-page probe that reports render and console errors; text that is
  outside its canvas, cut off, too small to read for the kind, overlapping,
  hidden under a shape or low in contrast; panels that run into other shapes;
  and slides or posters whose content leaves the lower part empty, by slide
  and line. The size floors (`ARTIFACT_MIN_FONT_PX`) only catch unreadable
  text: the agent chooses each deck's or poster's type scale for its audience,
  and the skills give no fixed sizes. The runtime sends the artifact's assets along as `data:` URLs, so the
  page draws with them. The model gets that
  report and, if it can see images (itself or through `ask_image`), a JPEG
  screenshot (long edge 1568px); a text-only model gets an outline of where
  each piece of text sits instead. Cancelling the turn closes the window.
  Markdown kinds are not rendered; the agent reads them. Checking is not
  optional: `ArtifactsCapability.after_output_process` holds back a reply
  while any renderable artifact the turn changed has not been viewed since
  (read from the turn's messages, `checks.py`), once per turn.
- A neutral review is the agent's to ask for, not a gate. The author has
  looked at its own work for too long, so for a deck, poster, report page or
  dashboard of substance it delegates to the built-in **`artifact-reviewer`**
  subagent (`subagent/artifact_reviewer.py`), registered beside
  `general-purpose` only when subagents exist and the desktop can render
  (the builder checks the artifacts capability's `get_review_toolset()`; a
  workspace profile cannot take the id). The reviewer starts from nothing: no
  conversation or reasoning, only what the author puts in the `subagent`
  prompt, which the artifact instructions limit to the artifact's id and
  the user's request in their words, never the author's own verdict. It
  judges as a stranger would (the ask and its facts, first glance,
  real subjects drawn instead of shown, specificity, craft, leftovers) and returns a verdict and up to seven ranked
  findings plus what works; it cannot ask the author questions. Its tools are
  read-only: `view_artifact` and `list_artifacts` (the same functions as the
  author's, shared with every subagent through `toolsets_factory`) plus the
  console's read tools; it never gets `create_artifact` or the file writers.
  It runs on the subagent model, so a different model from the author's makes
  for a more independent look. A review that fails is reported, not counted
  as a pass.
- Desktop shows a card for each artifact an assistant message created or
  edited, below the message once it has finished streaming (so it survives
  the collapsed work summary): read
  from `create_artifact` results, and from completed `write` and `edit` calls (including legacy `write_file`,
  `edit_file` and `hashline_edit` names) on absolute `…/artifacts/` paths
  matched to the registry. While a reply streams, a new artifact opens the
  **Artifacts** side panel (`tool-artifacts`) and any artifact write
  refreshes its data. The panel lists the artifacts made in its workspace
  (through that workspace's runtime), shows one rendered (its source in the
  Files pane's read-only Monaco viewer, `CodeFileViewer`), copies or downloads
  it, and shares it with the same popover as chat sharing. (The Files pane
  only opens workspace paths, so there is no "Open file".) HTML and React previews run in
  `src/renderer/public/artifact-sandbox.html` in an opaque-origin iframe,
  never in the renderer. Desktop builds them with `reportStatus`, so the page
  tells the host when it has rendered or failed (`cairnly-artifact:status`), and
  with the app's own surface colours as the backdrop decks and posters sit on
  (`ArtifactStage` in `artifact-view-states.tsx`). Until a page reports, the
  view shows the kind's sketch as a building state; while a streaming message
  is writing the file (`artifact-in-progress.ts`) a failure still counts as
  being built; otherwise a failure shows the error with **Ask Cairnly to fix**,
  which fills the chat's composer in the panel. The sandbox is answered on
  every ready, since a moved iframe reloads.
- Comments on parts of an artifact go to the chat's composer as `artifact`
  annotations (`ArtifactAnnotationTarget` in `cairnly_sdk.chat.scratchpad`: the
  artifact id, a `sha256:` revision of the content shown, lines when known);
  workspace file annotations cannot point outside the workspace. The runtime
  resolves the file and names its absolute path in the annotation it hands
  the agent, so the agent edits the right place.
  **Annotate** in the panel turns on pick mode in a running artifact: Desktop
  builds every sandbox page `annotatable` (`cairnly-runtime-bindings/artifact`),
  which compiles React, slides and posters in JSX dev mode with a
  `react/jsx-dev-runtime` shim that stamps each DOM element with
  `data-cairnly-src="<line>"`, and adds a small agent script that outlines the
  element under the pointer and posts the clicked one (tag, text, slide,
  line) to the host over `postMessage`. The host validates the pick, finds
  the element's line span (`artifact-annotation.ts`; HTML artifacts map the
  element's tag index back to the source), and opens the comment popover on
  it. In Markdown artifacts, selected text maps back to its lines. Cairnly web
  pages are built without the agent.
- **Artifacts page** (`/artifacts` in the sidebar): create cards (Docs &
  reports, Slides, Posters, Dashboards & pages), the user's library (every
  artifact on the local runtime, with the workspace and chat that made it)
  and the public gallery, filtered by type and searchable. Creating asks
  what to make and where: a new workspace from the category's template (or
  General until the catalog serves it) or an existing project as context; it
  starts a chat whose first message names the kind and its skill, and opens
  it. Artifacts open full page (`/artifacts/view/{artifact}`), with "Open in
  chat" going back to the Artifacts tab of the chat that made it (while its
  workspace exists) and Delete; shared ones open in-app at
  `/artifacts/shared/{share_id}`. The share popover has a "List in Public"
  switch before the link exists (read by the create call: "anyone with the
  link" off, "anyone with the link and listed in Public" on) and after (a
  `PATCH`; "Update link" never changes it); under it the owner sees the likes,
  dislikes and copies. The gallery opens most popular first (its own remembered
  sort; the order is the web client's) and each card, and the shared
  artifact's page, shows like and dislike buttons (not on your own artifact)
  and the number of copies; a vote shows at once without re-ranking the cards
  under the cursor. Route files are flat
  (`artifacts.index.tsx`, ...) because `.gitignore` drops any
  `artifacts/` directory.
- React, slides and poster artifacts run through the page builders in
  `cairnly-runtime-bindings/artifact` (shared with Cairnly web): an import map pins
  one React on esm.sh and points every other import at esm.sh with React kept
  external (common packages at pinned versions, `REACT_ARTIFACT_PACKAGES`),
  Sucrase compiles the JSX/TSX inside the sandbox, the module is imported from
  a blob URL and mounted under an error boundary, and Tailwind's CDN build is
  available. Slides and posters draw on a fixed-size stage scaled to fit;
  decks add keyboard navigation, notes and full-screen presenting (frames
  allow fullscreen). Load and render errors show in the frame. The agent's
  instructions name the same packages (`test_artifact_sandbox_policy.py`
  keeps them in step).

## Inline HTML

`show_html(title, html, height?)` puts a small page (a chart to hover, a
calculator, a small tool) that belongs to one answer in the reply, above its
final text. It follows T3 Code's `html_render`: the model is told to show the
page after its other work and then write the reply, and a finished turn keeps
the page where it was shown while the work around it folds away, so the reply
reads "worked for…", the page, the text. `preview_html` lets the model check
a page first. It complements Artifacts: anything the user keeps, shares or
revises is an artifact, and each capability's instructions say so.

- Runtime: `InlineHtmlCapability` (`harness/capabilities/inline_html/`) is
  offered in a chat with the desktop attached (`desktop_mcp`), including plan
  mode and incognito, since it writes nothing. Both tools are read-only for
  auto review. It sends back pages over 64 KB, pages with viewport-height units
  (the frame grows to fit the page) and pages that load from hosts outside the
  artifact CDN list, and answers a shown page with a fixed sentence.
- `preview_html(html, width?, appearance?)` draws the page through the
  desktop's hidden `artifact_render` tool with kind `inline` (desktop
  `services/artifact-render`): the inline bootstrap in a fixed light or dark
  preview theme (`INLINE_HTML_PREVIEW_THEMES`), on the chat background, in an
  offscreen window. It measures the content height the way the reply's frame
  does at the column widths 360-900 px, runs the artifact probe (cut off,
  overlapping, low contrast, small text), collects console errors and, when the
  model can see images, a screenshot. The model passes that height to
  `show_html`.
- Wire and persistence: none of its own. The page is the call's `html`
  argument (and `height`), kept in chat history like any tool call, so reload
  and stream resume replay it; deleting the chat deletes it.
- Runtime-bindings `cairnly-runtime-bindings/inline-html` parses a shown call;
  `buildTimeline` lifts it into an `inline-html` item; the bootstrap injected
  into `<head>` themes the page, reports its height and turns link clicks into
  host requests. Outside a frame (the preview) it still sets up `cairnly` and the
  theme, with nowhere to post.
- Desktop `InlineHtmlFrame` runs it in `artifact-sandbox.html` with
  `sandbox="allow-scripts"` (opaque origin, no popups, dialogs or forms; CSP
  allows only the artifact CDNs). It passes the app's theme tokens in and live,
  holds the call's `height` until the page reports its own, fits the frame to
  the page (24-2000 px, remembered per call for remounts), fades it in once,
  and routes links like chat links. The completed layout keeps shown pages
  outside the work fold, in stream order and keyed `html-<callId>`, so a frame
  keeps its mount (and loaded page) through turn completion.
- The CLI and VS Code show the call through its tool label ("Showed <title>").
- Theme: T3 Code's token set for embedded HTML (`INLINE_HTML_THEME_TOKENS`),
  read from the app's computed tokens (`inline-visual-theme.ts`). As in T3
  Code, `--accent` is the brand colour and `--accent-surface` the quiet
  surface the app calls `--accent`; `--destructive-surface` is mixed from
  `--destructive`. `--chart-1` is the brand colour and `--chart-2` to
  `--chart-6` T3 Code's palette (teal, amber, purple, rose, lime), brighter in
  dark mode (`theme.css`).
- Design kit (runtime-bindings `design-kit.ts`): SVG colour classes
  (`c-blue` … `c-gray`, `t`/`ts`/`th`/`line`/`box`; an element's own `fill` or
  `stroke` attribute wins over a class, and the helpers win over a class),
  form styles, and an esm.sh import map for `three`, `d3` and `chart.js`
  (skipped when a page brings its own). A page's button may call
  `cairnly.sendPrompt(text)`; only with a user gesture, and the host only fills
  the composer, never sends. Canvas cannot read CSS variables, so
  `cairnly.color(name, alpha?)` returns a theme token as plain hex or rgba (painted
  on a 1px canvas and read back, since Chromium keeps `oklch()` as written),
  and the window gets a `cairnly:theme` event after each restyle so a chart can
  redraw.
- What the model is told: the always-on "Visuals in the reply" section says
  when a picture helps (and when it does not: step lists, code answers), which
  form to use, that a page comes last and the reply after the last tool call
  (only pages and the last text survive the fold), the SVG basics (no tool
  carries them) and artifacts versus inline. The page rules (layout, theme
  tokens, `cairnly.*`, CDNs, size) travel in the `show_html` description, as T3
  Code's do; `preview_html`'s description points there.

### Drawings in Markdown

The instructions rank the forms: a ```mermaid block for standard diagrams, a
```svg block for static custom drawings, `show_html` for charts and anything
interactive.
Desktop draws both fences itself through Streamdown `plugins.renderers`
(`diagram-fences.tsx`), once the fence closes:

- ```mermaid: pele (`pele/lazy`, a chunk per diagram type) renders SVG that
  DOMPurify cleans; `--pele-*` variables in globals.css follow the theme.
  Mermaid 11 and `@streamdown/mermaid` are gone.
- ```svg: one `<svg>` element, cleaned by DOMPurify (no script, style, links,
  images, `foreignObject`, SMIL; references only to its own `#id`s, which are
  prefixed per block). Its wrapper carries the theme tokens and the kit's
  classes.
- A ```svg block fills the reply column but never past 1.5x its viewBox width
  (at least 280px), so small drawings keep their text in scale.
- A hover bar toggles source, copies it, saves a PNG (computed styles written
  onto a copy) and opens the drawing large in a zoomable viewer.
- An inline page opens large too: its box moves into a layer on <body> (the
  chat's containment and transforms trap a fixed box) and back on close or
  Escape, with `moveBefore` so the page keeps its state (without it the move
  would reload the frame and the page would redraw). A drawing that fails shows why,
  with its source.

## Provider Catalog And Incognito Chats

- Model execution uses one shared Pydantic AI retrying HTTP transport for both
  runtime-managed and user-managed providers. It makes at most five attempts
  for transport failures and HTTP 408/429/502/503/504, honors `Retry-After`
  within the bounded wait, and leaves provider SDK retries disabled. During
  each backoff the runtime publishes a numbered live status (`1/4` through
  `4/4`) scoped to the active model stream. Desktop appends each observed
  attempt on its own line in the streaming placeholder and clears the live
  list as soon as model output resumes; retry statuses are never persisted as
  transcript messages. If the final retryable attempt also fails, the runtime
  publishes an explicit exhaustion status; Desktop retains those lines in a
  terminal notice, adds the total-attempt failure message, and offers an
  explicit Retry action that regenerates from the committed user turn. A
  different terminal failure after earlier retries is shown as that failure
  instead of being inferred as retry exhaustion.
  The event contract and live retry state are owned by
  `cairnly-runtime-bindings/streaming`. Desktop consumes its `/stream-manager`
  entrypoint directly.
  The user prompt and message history are committed before model execution;
  transport retries retain the same live Pydantic AI run and serialized chat
  request. If Desktop reconnects while the runtime remains alive, its
  file-backed stream snapshot allows the UI to reattach to that work. A full
  runtime restart preserves the committed chat and partial stream snapshot but
  marks the interrupted turn as failed rather than automatically replaying
  model output or tool side effects.
  A model run may be replayed once for an in-band transient failure only before
  text, reasoning, usage, or tool activity makes that run non-replayable, and
  only when the provider HTTP transport has not already exhausted its own
  five-attempt budget.
  Each pending model request has a recovery checkpoint stamped with the
  conversation revision. Any change to that history before the next send,
  such as an edit, cancels the automatic fallback or resume. The turn's own
  compaction moves its checkpoint with it. A fallback model with a smaller
  window can therefore compact and continue in the same turn. The history is
  fingerprinted right before and after the compaction under its chat lock, so
  a concurrent write by anyone else still cancels recovery. A resumed run
  (fallback, restart, approval or elicitation) compacts within its first
  model request, so its active user request survives the summary.
- User-managed provider discovery prefers context-window metadata returned by
  the provider, including nested metadata and Ollama's model-detail endpoint.
  When that is absent, the runtime consults the cached Marketplace model
  snapshot before falling back to 32k. Marketplace merges context-window data
  from [BenchLM](https://benchlm.ai/data)'s `models.json` into its existing
  price-map response, ignores missing or non-positive limits, and preserves the
  last known good snapshot across transient refresh failures. A context window
  saved for an added model in Desktop settings is authoritative over either
  inferred source. User-managed provider display names remain editable so
  multiple connections of the same provider kind can be distinguished without
  changing their stable runtime IDs.
- Incognito models live in Marketplace's separate
  `incognito_llm_definitions` collection. Operators configure them through the
  Admin `Incognito Models` page; ordinary hosted `llm_definitions` records and
  `/catalog/llms` consumers are unchanged.
- The LLM service publishes only enabled Incognito metadata at
  `/catalog/llm/incognito-models` (gateway:
  `/v1/store/llm/incognito-models`). It requires authentication and never
  contains execution credentials. Existing profile IDs and capabilities remain.
- The runtime's provider and model catalog routes accept `incognito=true`.
  Default requests keep the standard catalog for CLI, VS Code, and other
  clients, while Incognito requests return only the Incognito catalog.
- Incognito is a chat-owned composer preference, not a renderer or runtime
  global. Desktop scopes model queries to the active chat and persists changes
  through the normal composer-preference update path.
- Runtime caches both authenticated catalogs for 30 seconds, scoped to the
  account and session; an expired catalog cannot authorize models during an
  outage.
- Model execution is still runtime-owned: an enabled Incognito catalog entry
  runs through the Cairnly Gateway provider with the same credential path as every
  other hosted model. Absent or disabled Incognito selections are rejected
  instead of falling through to the normal catalog.
- The gateway-only `X-Cairnly-Conversation` delta-cache header is omitted for
  Incognito and user-managed providers, including retries and model switches.
  Account changes/logout clear catalogs. Local custom providers remain
  independent.

Agent-provided files, long pastes, external document references, and generated
outputs use the [Agent Scratchpad](desktop-runtime/agent-scratchpad.md) flow.
Durable personal preferences and workspace-specific facts use the
[Agent memory](desktop-runtime/agent-memory.md) flow.

## Local Development

The root `make test` runs the Desktop SSH regression suite through
`desktop test-ssh`. It discovers every `desktop/tests/ssh-*.test.mts` file
without requiring a configured remote host. To check a real host, set
`SSH_TEST_HOSTS` to a JSON array of SSH identities and run `make test-ssh-live`.
Each entry can include `runtimeLockPath` for read-only runtime health, workspace,
chat-list, and WebSocket checks. The lock file remains on the remote host; the
test reads its transport token only in memory.

```sh
SSH_TEST_HOSTS='[{"host":"ssh.example.com","user":"alice","sshPort":22,"runtimeLockPath":"/home/alice/.cairnly/runtime/instances/INSTANCE/runtime.lock"}]' make test-ssh-live
```

Most desktop work can use hosted gateway/registry instead of a local
Docker stack. Start a local runtime and point it at hosted services with
`RUNTIME_API_GATEWAY_URL` and `RUNTIME_REGISTRY_URL`, and at a Supabase project
for sign-in with `RUNTIME_SUPABASE_URL` and `RUNTIME_SUPABASE_ANON_KEY`.

From the repo root:

Terminal 1:

```bash
npm install

export RUNTIME_API_GATEWAY_URL=https://gateway.example.com
export RUNTIME_REGISTRY_URL=https://registry.example.com
# Sign-in: local Supabase (`supabase start`) or your deployment's project.
export RUNTIME_SUPABASE_URL=http://127.0.0.1:55321
export RUNTIME_SUPABASE_ANON_KEY=<anon key from `supabase status`>
export CAIRNLY_MESH_SECRET=dev-mesh-secret-CHANGE-ME

npm run dev:runtime
```

Terminal 2:

```bash
npm run dev:desktop
```

For attach mode, start runtime on a stable port and point clients at it:

Terminal 1:

```bash
npm run dev:runtime:attached
```

Terminal 2:

```bash
npm run dev:desktop:attached
```

Terminal 3:

```bash
CAIRNLY_RUNTIME_URL=http://127.0.0.1:54321 npm run --workspace=cli dev -- chat
```

For VS Code extension work, build or watch `vscode-extension` and run an
Extension Development Host. It should talk to the local runtime; hosted service
URLs belong on the runtime process.

Use a local Supabase ([setup](local-development/supabase.md)) when changing
auth behavior or callback handling; its redirect allow-list already admits the
runtime's `/api/auth/callback` on any loopback port. Otherwise point the
runtime at your deployment's Supabase project (`https://<project>.supabase.co`),
whose redirect allow-list must include the same callback.

## Workspace Config

- `.cairnly/Agents.md` - workspace instructions created or refreshed by the bundled
  `init` skill. See [bundled and authored skills](desktop-runtime/skills.md).
- `.cairnly/mcp.json` - repo-level MCP servers.
- `.cairnly/skills/` - repo-authored skills.
- `.cairnly/prompts/<name>.prompt.md` - [reusable slash prompts](desktop-runtime/prompts.md).
- `.cairnly/agents/agent-name.agent.md` - [custom subagent profiles](desktop-runtime/subagents.md).
- `AGENTS.md` - agent entrypoint and context-loading rules.
- `CONTEXT.md` - repo glossary for agents.
- `docs/flows/` - compact task-oriented docs.

## State Boundary

Before changing desktop state ownership, read
`docs/architecture/desktop-state-ownership.md`.

## Related Docs

- `docs/desktop/installer-architecture.md`
- `docs/desktop/runtime-client-parity.md`
- `packages/runtime-bindings/README.md`
- `packages/runtime-bindings/docs/source-layout.md`
- `apps/runtime/docs/event-driven-architecture.md`
- `apps/runtime/docs/opencode-parity.md`
- `apps/runtime/generated_docs/` for generated lifecycle, event, and
  state reference docs.
- `scripts/diagnostics/README.md` for the offline Windows
  diagnostics: `cairnly-doctor.ps1`, which diagnoses and repairs, and
  `cairnly-fix.ps1`, the standalone restart loop that gets Cairnly running again without
  the diagnosis. Use them when a Windows machine cannot start or reach its local
  runtime: they measure latency to the hosted services, check the ports recorded
  in the runtime lock files against reserved ranges and firewall rules, resolve
  access-denied faults to the process holding the file, and write a redacted
  support bundle.

## Authoritative Files

- `apps/runtime/local_runtime/`
- `packages/runtime-bindings/src/workspace/discovery.ts`
- `apps/desktop/src/`
- `packages/runtime-bindings/`
- `docs/desktop/stack-readme.md`
- `RELEASING.md`
