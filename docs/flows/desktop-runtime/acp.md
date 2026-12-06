# External ACP chat harnesses

The local runtime has a generic ACP client and chat runner in
[`local_runtime/acp`](../../../apps/runtime/local_runtime/acp/__init__.py).
Cairnly is the client; an external harness is an agent process. No agent ships
built in: each comes from the official ACP registry, a local command, or the
runtime's trusted settings, and all use the same client with their own
executable, argument array, and environment.

The runtime chat flow and Desktop composer use this module. Cairnly remains the
default harness for existing and new chats. The composer lists Qoder and other
configured ACP harnesses from the chat's Space; missing executables are shown
disabled. Selecting Qoder replaces the native Cairnly model/mode controls with the
agent's own settings (model, mode, effort), as T3 Code does.

The choice is stored as `composer_preferences.harness_id` (`cairnly` by default)
and the agent's settings as `composer_preferences.harness_options` (option id
to value, left out when empty). Both can change between turns. A chat that
moves to another harness keeps one agent session per harness
(`metadata.acp_sessions`); the next turn in a harness hands it, as plain text in
that prompt, the turns it has not seen. Native Cairnly turns read external turns
from the ordinary transcript, so a chat can go Qoder → Cairnly → Qoder.

## Experimental switch and Settings › Agents

External agents are experimental: Settings › Experimental › "External agents
(ACP)" (`acp_harnesses`, off by default) shows the composer's harness picker
and the Settings › Agents page. With it off, the picker appears only on a chat
already using an external agent, so it can be switched back to Cairnly.

Settings › Agents lists agents added from the
official [ACP registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json),
local ACP commands, and any the runtime's settings define, each with a status (Ready, Not installed, Not found,
Unsupported, Off), an on/off switch, Check (start the agent and a session),
Edit and Remove. Whenever the agent advertises sign-in methods (an agent can
report ready with an expired login), the row offers them: a terminal method
opens Cairnly's inline terminal with the agent's own login command typed in (the
user presses Enter); an environment-variable method links to where the key is
issued and points at Edit; an agent method calls `authenticate` (`POST
/api/acp/agents/{id}/sign-in`, up to ten minutes) and re-checks. The client
advertises `auth.terminal` so agents list their terminal logins. Qoder is the
registry's `qoder` (its npm `@qoder-ai/qodercli`); a Qoder CLI already on the
PATH can be added as a local command, `qoder --acp`, instead. An agent the
runtime's settings define under a registry id wears that entry's name, icon and
description, and the registry list shows it as added. Like T3 Code:

- `acp/catalog.py` fetches the registry at runtime (validated per entry,
  packages must pin a version), keeps it on disk for offline use, and reuses
  it for five minutes.
- `acp/installer.py` installs on the Space's machine under
  `<data>/acp/agents/<id>/<version>/`: a binary for this platform (SHA-256
  checked when the registry gives one, archives with unsafe paths refused), or
  an npm/uv package in its own prefix (`npm`/`uv` must be on PATH), so a launch
  never resolves a package again.
- `acp/library.py` stores the user's entries in `<data>/acp/agents.json`
  (mode 0600: the environment may hold keys). Registry and local agents get
  the user's whole environment, as from their shell; an agent from the
  runtime's settings gets only the variables its `inherit_env` names.
- `acp/agents_router.py` serves `GET /api/acp/registry`, `GET /api/acp/agents`,
  `PUT`/`DELETE /api/acp/agents/{id}`, `POST …/install` and `POST …/check`,
  and `POST …/sign-in`, behind the runtime bearer token: the only API that can name a command, set by
  the user for their own machine, never by a chat.

## Configure the runtime

Agents are usually set up in Settings › Agents. A runtime can also define
agents in its trusted settings, for a managed machine say; they appear in
Settings › Agents as "From runtime settings":

```bash
export CAIRNLY_ACP_HARNESSES='{"qoder":{"name":"Qoder","command":"/absolute/path/to/qoder","args":["--acp"],"inherit_env":["QODER_PERSONAL_ACCESS_TOKEN","HTTPS_PROXY"]}}'
```

Each entry names its `command`, `args`, `env` and the `inherit_env` variables
it may read; nothing else from the environment is passed.
The authenticated `GET /api/execution-harnesses` endpoint returns only ID,
label, kind, availability, and a setup reason. It never returns commands or
environment values and never launches an agent. Restart the runtime to apply
launch settings. Adding a configured ACP agent needs no runner or UI branch.

## Runtime chat behavior

`SessionManager` delegates to `acp/factory.py`, which chooses `ChatAgent` for
Cairnly or `acp/chat.py:AcpChatAgent` for external harnesses using the shared
`ChatServices` bundle. The latter shares turn locking, lifecycle, submission
deduplication, queues, approval responses, and canonical transcript persistence;
it does not build a native model. A chat runs one ACP process, for its current
harness, and keeps a saved binding per harness (`acp_sessions[harness_id]`: native
session, owner, workspace fingerprint, the last transcript message the session
has seen, and a digest of the guidance it was given). A later process loads the
binding through `session/load`; if the agent cannot load it, a new session
starts and is handed the whole conversation. Loaded history is quarantined from
the live UI stream.

**Settings.** `acp/options.py` reads the session's `configOptions` (or `modes`)
from `session/new` / `session/load` and later `config_option_update` /
`current_mode_update` notifications. Before each prompt the chat's picks are
applied with `session/set_config_option` (`session/set_mode` for bare modes); a
pick the agent no longer offers is skipped. `GET
/api/execution-harnesses/{id}/options?workspace_id=&chat_id=&picks=` answers
from the chat's live session when it already has the picks, from the live
session's own model list for a new pick (a native agent's), or else from a
throwaway probe session that applies the picks first (what an agent offers
depends on them: Qoder adds `reasoning_effort` once a reasoning model is
picked), in the workspace's folder or the home folder before a project is
chosen. Answers that start an agent are kept (`acp/answer_cache.py`): after ten
minutes the kept one is still served while a fresh one is fetched in the
background, so only the first ask waits; the runtime asks each native agent
that is on at startup (`HarnessRegistry.warm`). The composer draws the
agent's mode in Cairnly's mode picker and its models and effort in Cairnly's model
picker; while the agent is asked, or when it cannot be, the row says so.

**Plan mode.** Cairnly's Plan mode is the agent's own planning mode (a mode
choice named `plan`, `planning` or `architect`): with the chat's `mode` set to
`plan`, each turn puts the agent in it, whatever the stored mode pick says,
and the composer's mode picker shows it. Picking the agent's plan mode turns
Cairnly's Plan on; picking another turns it off. Out of Cairnly's Plan (an accepted
plan) a stored plan pick is dropped, so the agent goes back to its default.
An agent that leaves plan mode itself is followed: at the end of the
turn the runtime stores the agent's current mode as the chat's pick, sets
`mode` to `edit`, and publishes `chat_preferences_updated`, so the next turn
does not put it back. Agents without a planning mode ignore Cairnly's Plan.

**Context.** ACP has no system prompt, so `acp/context.py` wraps the first
prompt of a session, and any prompt after the guidance changes, as
`<cairnly_instructions>` / `<conversation_so_far>` / `<user_request>`. Handed-over
turns are rendered verbatim (tool calls as their names), newest first within a
48 000-character budget. Older turns that do not fit are left to the
transcript tools on the `cairnly` server (`search_transcript`, `read_transcript`,
the ones a native run reads compacted history with), and the handover says
so. The turn records what it handed over (`execution.handoff`: from which
harness, how many turns, whether truncated), and the chat shows it as a
"Handed over" row above the reply. A prompt starting with `/` goes as typed, so the
agent's own slash commands work; guidance and handover then wait a turn. An
agent whose config names a `system_prompt_arg` (Qoder: `--append-system-prompt`,
set by `HarnessRegistry.resolve` for the registry `qoder` agent or any
`qodercli` command) is instead launched with the guidance in that flag and its
prompts carry no `<cairnly_instructions>`; guidance changes only with a rebuild,
which restarts the process and `session/load`s the bound session. Guidance over
24 000 characters (Windows command lines cap at 32 767) falls back to the
prompt. Agent
`plan` updates stream as `todo_state`; `usage_update` streams as
`context_usage` for the composer's context ring.

**Cairnly's tools.** `acp/tool_bridge.py` serves Cairnly's own tools to the agent as an
MCP server named `cairnly`, mounted at `/api/acp/mcp/` outside the runtime
bearer token. Each session gets a per-chat bearer
grant in `mcpServers`; the grant reaches only that chat's tools and is revoked
with its connection. An agent that does not advertise `mcpCapabilities.http`
gets it over stdio instead (as ACP requires every agent to support):
`acp/stdio_relay.py`, a stdlib script run as `python -I stdio_relay.py`,
forwards each JSON-RPC line to the same endpoint with the grant in its
environment, requests concurrently. With the desktop attached it serves the desktop browser
tools, `show_html` / `preview_html`, and the artifact tools (`create_artifact`,
`list_artifacts`, `rename_artifact`, `add_artifact_asset`, which reads a local
source only inside the chat's folder, and `view_artifact`). Always, Cairnly's own
skills: the built-in ones and those in `.cairnly/skills` and Cairnly's global skills
folder, not the shared `.agents` folders the agent reads itself (`list_skills`,
`load_skill`, `read_skill_resource`, `run_skill_script`; find-skills cannot
install), and the transcript tools above. Native Cairnly runs keep reading `.agents` skills as before. Their guidance (inline pages, skills listing,
desktop) travels in `<cairnly_instructions>`. The server records every call it serves for the chat
(tool, arguments, result), and the transcript takes those from the record, not
from the agent's report, as T3 Code keeps its `html_render` pages server side:
agents name, wrap and summarise MCP calls each their own way. The agent's tool
card is linked to the record by the Cairnly tool's name in any known convention
(`mcp__cairnly__show_html`, `mcp.cairnly.show_html`, `show_html (cairnly)`), or else by the
arguments it carries; a card linked late is re-sent under its Cairnly name. So a
bridged call keeps its Cairnly name and arguments, and the app draws a `show_html`
page inline as for a native run. Permission prompts for the
display/read-only tools (inline pages, skill reads, `list_artifacts`,
`view_artifact`, questions, `subagent`) are answered allow-once without
asking; others, such as creating an artifact or running a skill script, go to
the approval sheet.

**Cairnly's sub-agent.** `subagent` on the `cairnly` server (`acp/cairnly_subagent.py`)
hands a self-contained task to Cairnly's general-purpose sub-agent on the chat's
Cairnly model instead of the agent's provider. It is the child a native run
delegates to (`subagents-pydantic-ai` via `build_runtime_subagent`, with
`build_subagent_toolsets`: read, search and commands in the chat's mode, under
the console's permissions and Auto reviewer), built from a hidden `ChatAgent`
for the chat that is never run itself: it has a private lifecycle and no
desktop connection. A bridged call runs in the MCP server's task, so the tool
re-binds the turn's stream and elicitation channel: the child's activity
(`sub_agent_event`) streams into the agent's tool card, re-sent as `subagent`,
and a command it needs approved asks in the approval sheet as a native child's
does. It cannot ask the calling agent questions; its final answer is the
tool's result. The runtime owns the child's lifetime, since an agent's cancel
does not reach a bridged call (the stdio relay posts each message alone): it
stops after four minutes, inside the agent's own tool timeout (Codex waits
300 s), with a message asking for a smaller task, and when its turn ends. The
guidance tells the agent to use it, not its own sub-agents, when the user asks
for sub-agents or delegation (Codex otherwise picks its `spawn_agent`). The chat keeps its Cairnly model (`llm_id`) while an external
agent runs it, for this and for switching back.

**Questions.** An agent asks the user in Cairnly's question sheet, the one native
`ask_user_question` uses, either way: with its own question tool through ACP
form elicitation (the client advertises `elicitation.form`; Claude Agent sends
its AskUserQuestion this way), or with `ask_user_question` on the `cairnly` MCP
server, for agents with none of their own. `acp/questions.py` turns a form's
fields into questions (choices, multi-selects, yes/no, numbers, free text, and
Claude's `<field>_custom` "Other" box folded into its question) and the
sheet's answers back into the form's values. Questions wait their turn with
permission prompts; dismissing the sheet cancels the form, and a
non-interactive run declines without asking. Elicitation is still in ACP's
unstable schema, so the client enables it only alongside the capability.

Text, thoughts, and tool updates project into the existing stream and
`content_parts` shapes. Terminal turns persist the same content for reload,
including partial output on Stop and failures. Socket reconnect uses Cairnly's
existing stream snapshot/replay. Native tool IDs are scoped to their turn.
Permission replies select the original opaque allow-once/reject-once option;
ambiguous choices cancel. Noninteractive execution denies permission requests.

**Permissions.** `acp/permissions.py`, like T3 Code's policy: reads, searches
and thinking that name paths inside the chat's folder are allowed without
asking. Otherwise the sheet offers "Allow for this chat" (`persist_scope:
"chat"`, its scope named in words) for a command's program (`git commands`;
never a command that chains, pipes, redirects or substitutes), edits inside the
folder, a host to fetch from, a Cairnly tool, or an agent tool by its own name. The
grant is held by the chat's agent in memory, answered as allow-once each time,
and never written as the agent's `allow_always` rule or a Cairnly project rule. A
request with nothing sensible to remember (`persist_scope: "none"`) offers
only once or deny.

**Attachments.** Scratchpad attachments go through the native claim
lifecycle (claim, `prepare_turn`, finalize or roll back) and are saved in the
chat's Scratchpad inputs folder. `acp/attachments.py` names each in the
prompt where the user put it and lists where it is saved, as T3 Code does, so
the agent reads it with its own tools; an image up to 5 MB also travels as an
image block when the agent accepts images. External resources are named only.
Image URLs are still rejected.

**Slash commands.** `available_commands_update` (an agent's own commands and
skills) is kept per session and served by `GET
/api/execution-harnesses/{id}/commands`, from the live session or a probe;
the composer's slash menu lists them, and a prompt starting with one goes to
the agent as typed.

**Tool display.** `acp/tool_display.py` maps an agent's own tool calls onto
the Cairnly tools the chat already draws: by Claude Agent's
`_meta.claudeCode.toolName` (Read, Edit, Bash, Grep…) or else by ACP `kind`
with `locations`, `rawInput` and `diff` content, to `read_file`,
`edit_file`/`write_file` (diffs as `old_string`/`new_string`), `execute`,
`grep`/`glob`/`ls`, `web_fetch`, `write_todos`, and Claude Code's task list and
skills (TaskCreate as `add_todo`, TaskUpdate as `update_todo_status` or
`remove_todo`, TaskList/TaskGet as `read_todos`, Skill as `load_skill`). A
mapped call keeps only its text result (fences stripped); a command's output
streamed as `_meta.terminal_output(_delta)` (Codex, whose result is just the
exit code) is its result. A call that cannot be placed ("List files" with no
path) keeps the agent's title and the generic view.

Cairnly's views read a result's wording, so `tool_display.cairnly_result` puts every
external agent's results (ACP and native) in Cairnly's: a command under the
execute status line (`Command failed (exit code 3):`, from Claude Code's
`Exit code 3` or Codex's `exitCode`; `exit code unknown` when the agent gives
none), Claude Code's Grep and Glob results under Cairnly's search headers
(`Files containing '…':`, `Matches for '…':`, `Found N file(s) matching '…':`),
`→`-numbered reads as tab-numbered lines, and any other failed call as
`Error: …`, so a failure reads as one live and after a reload. Approvals show
the Cairnly tool the call is drawn as (`execute` with its command, `edit_file`
with its diff), from its card (`TurnProjection.drawn_as`) or, for the Agent
SDK, which may ask first, the same mapping; an agent's reason (Codex's) is
the approval's `reason`. A Claude or Qoder task list also fills the todo panel
(`todo_state`, kept per chat agent since the task list outlives a turn).

Native goals are rejected, and edit/regenerate only for agents that list
them (`history_modes`). **Compaction**: an agent that compacts itself on
request (`compacts`, reported as `compact` in `history_modes`) runs Cairnly's
/compact as its own (Codex `thread/compact/start`, Claude and Qoder
`/compact`); a compaction the agent does by itself mid-turn (`compact_boundary`,
Codex `contextCompaction`) is marked after its reply. Either way the transcript
gets Cairnly's compaction separator as a UI-only `runtime_activity` line
("Codex compacted its context"); Cairnly's own history segments are untouched.
**Plans**: in Plan mode, Claude's and Qoder's ExitPlanMode and Codex's `plan`
item (Codex's own Plan mode, `collaborationMode`) go to Cairnly's plan card
(`acp/plans.py`, as `write_plan` saves one); ExitPlanMode is refused with
"Cairnly showed your plan", so the agent stays in plan mode until the user accepts
the plan, which leaves Plan mode. The pill offers "Continue with" any agent
that can run, defaulting to the plan's writer (`harness_id` on `plan_saved`);
accepting for another agent switches the chat. As in T3 Code, the next turn's
prompt carries the plan in full (`<accepted_plan>`, from `accepted_plan_slug`
in `meta.json`) for any external agent, whoever wrote it; the transcript keeps
the one-line message. Accept & edit, Accept & auto and Accept & bypass set the
agent's own mode (`accept_modes`: ask, its reviewer, or full access). A plan the user moves to another agent without accepting
reaches it in the handover. Cairnly's own harness reads the active plan each turn. Qoder (and newer Claude Code) write the plan
to a `…/plans/*.md` file first and call ExitPlanMode empty; the card reads that
file. **Resume** (`continue`) works for
every agent: a stopped turn's work is still in the agent's session, so the
chat sends Cairnly's hidden resume prompt to it. **Fork** is a handoff: the
fork drops the parent's agent sessions (`ChatRepository.fork_chat`; both
chats would write into one), so its agent starts a new session handed the
conversation, as on a switch of agent. The composer disables the native
controls that remain unsupported. Host
filesystem/terminal callbacks are follow-on work. Agent native tools still
execute under that agent's own configuration. See the
[integration design and remaining work](../../design/qoder-acp-runtime-plan.md).

## Native agents (Codex, Claude, Qoder)

**Finding, installing and signing in.** Each CLI is looked for on PATH, then
where installers put it (`acp/native/locate.py`: `~/.local/bin`, Homebrew's
folders, npm's on Windows), since an app started from the Dock does not get
the shell's PATH. Edit on a native agent names a binary to use instead
(`command` in `agents.json`, on the machine that runs the agent); one that
cannot run is `not_found`, with no fallback. A missing CLI is `not_found` with its official installer as
the entry's `install_command` (Claude's and Qoder's install scripts, Codex's
on macOS/Linux, npm on Windows); Settings › Agents types it into a terminal,
and Check again finds the CLI and checks its sign-in, whose terminal method
types the agent's login command (its path shell-quoted). The sign-in terminal
waits for the code font before measuring its cells, and types the command once
the shell's prompt has settled. How much reasoning an agent shows follows T3
Code and is not a setting: Claude launches with thinking summarized
(`showThinkingSummaries`), and Codex gets `summary: "detailed"` on each
`turn/start`.

Some agents Cairnly speaks in their own protocol instead of ACP, for what ACP
cannot carry (see the [design](../../design/native-harness-adapters.md)). The
code is split so the transport is the only per-agent part:

- `acp/external.py:ExternalChatAgent`: everything a chat on an external agent
  shares (Cairnly's tools and guidance, the approval and question sheets, the
  permission policy, the sub-agent, handover, attachments, Plan mode, turn
  persistence). Subclasses implement `_connect`, `_disconnect`, `_connected`,
  `_offer_tools`, `_apply_options`, `_new_projection` and `_run_prompt`.
- `acp/chat.py:AcpChatAgent`: the ACP subclass.
- `acp/toolkit.py:CairnlyToolkit`: lists and calls Cairnly's tools outside a model run;
  the MCP bridge serves it to ACP agents, native adapters hand it over in
  their own protocol.
- `acp/projection.py:TurnProjection`: the base for each family's mapping of
  its events onto stream events and `content_parts`.
- `acp/native/`: one package per native agent, each with a
  `NativeAdapter` (`base.py`: where the agent is, its chat agent class, its
  settings probe and readiness check), listed in `native.ADAPTERS`, plus the
  shared JSON-RPC-over-stdio transport (`jsonrpc.py`) and what the two Agent
  SDK agents share (`agent_sdk/`: the chat agent, the turn projection over
  the SDK's messages, the mode and model settings).

Native agents appear in Settings › Agents with source `native`, off until
turned on (switch, Check and sign-in; no Edit or Remove), and in the composer
like any external agent. The registry, router and factory dispatch on the
adapter; nothing else needs to change for a new one.

**Codex** (`acp/native/codex`, harness id `codex`) runs `codex app-server`
(JSON-RPC v2, experimental API on): the user's `codex` on PATH, else the binary
the registry's Codex agent installed. One app-server and one Codex thread per
chat; the thread starts with Cairnly's guidance as `developerInstructions` and
Cairnly's tools as `dynamicTools` (Codex calls them back with `item/tool/call`,
served in-process), and is resumed by id later. A thread's tools are fixed,
so a chat whose tools or guidance changed (`binding.setup` digest) starts a
new thread, handed the conversation. Each turn carries the composer's picks:
model and effort from `model/list`, Fast mode (a model's faster service
tier, `priority` named "Fast", sent as `serviceTierForTurn`; a Speed pick
when a model offers several), and a mode as approval policy, reviewer
and sandbox: Ask for approval (`user`, workspace-write), Auto (Codex's
reviewer, `auto_review`; a chat starts here, as a Cairnly chat starts in Auto),
Plan (read-only; Cairnly's Plan mode maps here), Full access. Asking
the user overrides an `approvals_reviewer` in the user's Codex config, so
approvals reach Cairnly's sheet. Command, file-change and permission approvals go
through Cairnly's policy and "Allow for this chat"; `item/tool/requestUserInput`
and MCP elicitations go to the question sheet. Items are drawn as Cairnly's tools
(`commandExecution` as `execute`, or `read_file`/`ls`/`grep` when Codex says
so; `fileChange` as `edit_file`/`write_file` rebuilt from the diff; dynamic
tools by name; MCP calls, web searches and Codex's own sub-agents as cards);
plans become `todo_state`, token usage `context_usage`. Stop sends
`turn/interrupt`.

Codex's own sub-agents (`subAgentActivity`) are drawn as Cairnly's `subagent`
card; the child thread's events (filtered out as not the chat's thread
otherwise) stream into it as `sub_agent_event`s. Each reply records its
Codex `turn_id` (`execution.turn_id`), so **edit and retry** work
(`history_modes`, also checked at admission): the chat forks the thread at
the last Codex turn before the edited message (`thread/fork` with
`lastTurnId`; a fork keeps turn ids, so any earlier thread of the chat
works), or starts a new thread when there is none, and then the transcript is
rewritten as for a native turn. **Steering** (`acp/steering.py`, for every
external agent): messages steered while no turn ran go with the next turn's
prompt; ones steered during a Codex turn go in with `turn/steer` within half
a second (an ACP agent gets them next turn); each is shown live
(`steering_applied`), saved where it arrived as the steering request a native
turn saves, and acknowledged. Settings: Check reads `account/read` and the
account's rate-limit windows (`usage`, drawn as bars in the row); sign-in is
ChatGPT's device code (`account/login/start`, shown as a link and code,
finished in the background) or `codex login` in a terminal.

**Claude Agent** (`acp/native/claude` over `acp/native/agent_sdk`, harness id
`claude`) runs the user's
own Claude Code (`claude` on PATH, `~/.local/bin/claude` or
`~/.claude/local/claude`) through Anthropic's Python Agent SDK
(`claude-agent-sdk`, installed from source with `no-binary-package`, so the
runtime ships no Claude Code binary of its own), signed in as the user signed
it in: a claude.ai subscription or an API key. Cairnly never holds Claude
credentials. One `ClaudeSDKClient` per chat; the session starts with Claude
Code's own system prompt plus Cairnly's guidance (`append`) and Cairnly's tools as an
in-process SDK MCP server named `cairnly` (`mcp__cairnly__<tool>`, drawn under the
tool's own name), and is resumed by session id later. Models, effort and Fast
mode come from what Claude Code reports at startup (`get_server_info`,
refreshed in the background after ten minutes); the model and the mode (Ask for approval, Auto,
Accept edits, Plan, Bypass permissions; Cairnly's Plan mode maps to Plan) change
live. A chat starts in the agent's own `auto` mode (Qoder's too) unless the
user set another default for the agent, and an accepted plan returns to it;
effort and Fast mode (`settings` `{"fastMode": …}`) restart the client
on the same session. Every tool asks `can_use_tool`, which runs Cairnly's policy
and "Allow for this chat" (Read/Glob/Grep/Edit/Bash/WebFetch read as their
ACP kinds); `AskUserQuestion` goes to the question sheet and its answers back
as the tool's input; `ExitPlanMode`'s plan goes to Cairnly's plan card (see
Plans above). Tools are drawn through the same Claude mapping as the ACP path;
the Task tool is Cairnly's `subagent` card, its messages
(`parent_tool_use_id`) stream in as `sub_agent_event`s. Each reply records its
message `uuid` (`execution.message_uuid`); **edit and retry** fork the session
there (`fork_session` with `resume_session_at`), else start a new one. Stop
sends `interrupt`. **Steering** goes into the running turn as another user
message (`query`), which Claude Code takes between steps, as when typed into
it. With `--replay-user-messages` each message comes back once taken; one
steered just as the agent finished is answered as a next response, so the turn
waits for that (or, if never taken, ends 5 s after its result). A steer first
moves running top-level sub-agents to the background (`background_tasks`
control request, 5 s at most, as T3 Code does), since the steer would
otherwise wait for them: their Task call returns at once, their card stays
open until their `task_notification`, and the turn stays open past Claude's
result until they report and it wakes to answer (or 30 s after they report,
if it never does); Stop also stops them (`stop_task`). The model picker names
Claude's "Default (recommended)" after the model it is ("Opus 5.5",
recommended) and leaves out that model's own entry. Qoder steers
the same way. Settings: Check asks `claude auth status --json` (`loggedIn`)
and, for a CLI without it, reads the startup account (newer versions give its
email and plan, no `tokenSource`); it shows `Claude Agent (Claude Max)` and
the version. Signed out, sign-in is `claude auth login` in a terminal.

**Qoder Agent** (`acp/native/qoder`, harness id `qoder-sdk`; `qoder` stays
the ACP entry) runs the user's own `qodercli` (PATH, `~/.local/bin`,
`~/.qoder/bin`) through Qoder's Python Agent SDK, a fork of Anthropic's, so
a chat runs as a Claude one does. The SDK is proprietary (Qoder Product
Service Terms), so Cairnly neither ships it nor lists it as a dependency: when
the user turns Qoder on (its first check or chat), `qoder/sdk.py` fetches the
pinned source distribution (`qoder-agent-sdk==1.0.17`, ~175 KB, from
`UV_DEFAULT_INDEX`/`PIP_INDEX_URL`, then PyPI), checks its
SHA-256, and unpacks only the pure-Python package into
`<data>/acp/agents/qoder-sdk/<version>/`, imported from there. Its wheels'
bundled `qodercli` is never fetched. The SDK pins `mcp<2`, but only its
`create_sdk_mcp_server` needs the old API; Cairnly's tools are served by
`CairnlyToolsServer`, which answers the two request handlers Qoder's query layer
calls. Sign-in is the CLI's own (`qodercli_auth()`, `qodercli login` in a
terminal); Cairnly holds no Qoder token. Models are the account's enabled ones
(no Fast mode). A thinking model's catalog entry lists its efforts
(`thinking_config.enabled.efforts`, one marked default), offered as Effort;
the SDK has no effort setting, so the chat's `resolve_model` hook sends the
pick as `parameters.reasoningEffort` before each of the chat's own requests
(purpose `main`), read live so a change needs no restart. Every Qoder model
streams its thinking (`thinking_delta`), shown as the chat's reasoning.
Qoder's results carry no token counts, so context
usage comes from `get_context_usage` after each turn, and Settings shows
the plan (`Qoder Agent (Free)`) and credits used (`get_usage_info`). Qoder
resumes only at uuids it saved, not the streamed ones, so **edit and retry**
rewind the live session in place to the edited turn's prompt
(`--replay-user-messages` gives each prompt's uuid, kept as
`execution.user_uuid`; `rewind(…, scope="conversation")`), else start a new
session handed the conversation.

## Standalone probe and prompt

From the repository root, with Qoder installed and signed in on this machine:

```bash
uv run --project apps/runtime --frozen cairnly-acp probe --command qoder --arg=--acp
uv run --project apps/runtime --frozen cairnly-acp prompt --command qoder --arg=--acp --cwd /path/to/project --text "Describe this project" --permissions ask
```

`probe` only initializes the connection and prints capabilities; it does not
create an agent session or initiate login. `prompt` creates a session and sends
one text turn. `--session-id ID` loads a previous native session when the agent
advertises support. Qoder uses its own CLI login or an inherited
`QODER_PERSONAL_ACCESS_TOKEN` (`--inherit-env=QODER_PERSONAL_ACCESS_TOKEN`);
the client never authenticates through Cairnly's model gateway. Only proxy and CA
variables pass by default; name any other with `--inherit-env`.

Repeat `--arg` for multiple arguments. Arguments are passed directly, with no shell expansion. Windows npm `.cmd`
shims require an executable entry point, for example `--command node` plus the
CLI JavaScript path and `--acp` arguments.

Both commands also work as `python -m local_runtime.acp` from the runtime
directory/environment. Output is JSON Lines: `initialized`, `session_started`,
`session_update`, `permission_request`, and `prompt_completed`. Loaded history
uses `session_replay` so it cannot be mistaken for new live output. Errors go
to stderr with a nonzero exit code; Ctrl-C exits with code 130 after cleanup.

Permission requests are denied by default. `--permissions ask` allows explicit
one-time selection through stdin; prompts go to stderr, leaving stdout as JSON.
Interactive input requires the platform event loop's pipe-input support. The
Python API can inject a UI permission handler independently of terminal input.

## Run on an SSH Space

The ACP client belongs in the Space's runtime: both the client and harness run
on the remote host. The executable, workspace path, and harness login therefore
belong to that host. Desktop uses its ordinary remote runtime connection;
the protocol client can also be exercised directly through OpenSSH:

```bash
ssh -T my-space '/path/to/runtime/.venv/bin/python -m local_runtime.acp prompt --command qoder --arg=--acp --cwd /path/to/project --text "Describe this project" --permissions ask'
```

Use an environment containing the updated runtime. `-T` keeps stdout suitable
for JSON Lines and still carries stdin for permission replies. Noninteractive
SSH shells can have a shorter `PATH` than login shells. Qoder's npm executable
also needs Node on that remote `PATH`; an absolute path to the npm shim alone
does not supply Node. Set the remote environment explicitly when needed.

## Python API

```python
from pathlib import Path

from acp.schema import SessionNotification
from local_runtime.acp import AcpClient, AcpHarnessConfig


async def receive(notice: SessionNotification) -> None:
    print(notice.model_dump(mode="json", by_alias=True, exclude_none=True))


async def run(workspace: Path) -> None:
    config = AcpHarnessConfig(name="example", command="example-agent", args=("--acp",))
    async with AcpClient(config, on_update=receive) as client:
        session = await client.new_session(workspace)
        result = await client.prompt(session.session_id, "Hello", timeout=120)
        print(result.stop_reason)
```

`on_update` receives SDK-typed notifications with their native session/tool IDs
and metadata. Updates are delivered in order per session and drained before a
prompt completes. Different sessions can run concurrently; turns within one
session serialize. The callback should publish an event and return, rather
than await another turn or cancellation on the same session.

`on_permission` receives `RequestPermissionRequest` and returns a
`RequestPermissionResponse`. Select an option ID from the supplied options;
the adapter rejects invented IDs. No handler means a cancelled outcome.
Cancelling a turn also cancels its pending permission handler. Handler failures
deny execution and fail the prompt rather than silently dropping errors.

Filesystem and terminal capabilities are disabled by default. To provide them,
inject `host=...` with the corresponding SDK client methods and an explicit
`ClientCapabilities` value. Advertised handlers are validated before launch,
and calls are checked against sessions owned by this client. Host handlers own
path restrictions, permissions, terminal lifetime, and execution policy. The
client does not turn an external agent process into a Cairnly sandbox.

The client exposes `new_session`, `load_session`, `prompt`, `cancel`, and
`close`. A loaded session retains its replay in `AcpSession.replayed_updates`,
separate from the live update callback. The caller owns durable session IDs,
transcripts, and reconnect policy. No prompt is retried automatically.

`request_timeout` bounds setup RPCs; prompts have their own optional timeout.
`cancel_timeout` bounds dispatch, cancellation delivery, and prompt settlement.
An unresponsive agent is stopped as an owned process tree, which closes every
session on that connection. Use one client/process per chat when independent
failure isolation is required. The client is a single-use async context manager;
`close` is idempotent.

## Ownership and extension points

- `config.py`: immutable launch configuration; basic OS environment plus
  explicitly selected inherited variables (proxy/CA by default) and overrides,
  or, for an agent the user set up, their whole environment.
- `process.py`: separate ACP stdin/stdout and drained stderr, using the shared
  cross-platform process-tree ownership helper. It constructs no chat/model
  resources.
- `client.py`: official Python SDK transport, version negotiation, sessions,
  ordered notifications, replay separation, permissions, and host injection.
- `registry.py` / `http_router.py`: runtime-owned launch configuration and
  executable discovery without creating agent sessions.
- `factory.py` / `admission.py`: select the chat runner and check its harness
  can take the prompt before the runtime's Socket.IO server starts or queues it.
- `options.py`, `context.py`, `tool_bridge.py`: the agent's own settings, the
  guidance and handover sent with prompts, and Cairnly's tools over MCP.
- `chat.py` / `projection.py`: ordinary chat lifecycle and persistence using
  external execution, plus live/persisted event translation.
- `__main__.py`: standalone JSON Lines client for protocol probes and text
  turns, without starting the daemon.

The dependency is pinned to `agent-client-protocol==0.12.1` (generated schema
`schema-v1.19.0`, protocol version 1). Protocol v2, automatic authentication,
and multimodal prompt input remain follow-on work. Typed SDK updates are translated only at the
chat adapter boundary; the transport remains independent of native execution.

## Verification

From `apps/runtime`, after `uv sync --frozen`:

```bash
LOAD_INFRA_ENV=0 uv run --frozen pytest tests/acp tests/harness/test_process_lifecycle.py
uv run --frozen ty check
uv run --frozen ruff check --extend-exclude spikes
uv run --frozen python dev_utils/check_file_lengths.py
```

The regular suite launches real processes: an independent agent using the
Python SDK and a stdlib-only wire peer for corrupted messages, pipe
backpressure, and duplicate session IDs. It exercises the Python API and
command-line client, approvals/denial, ordered streaming, concurrent sessions,
load replay, callback failures, Stop, Ctrl-C, and process/child cleanup.
`test_chat_flow.py` additionally drives real agents through SessionManager,
canonical storage, and Socket.IO prompt admission/reconnect. It checks generic
harness configuration, session eviction/load, tool history, one-time approvals,
Stop during approval, backpressured shutdown, duplicate submissions, settings
applied mid-chat, harness switching with handover, the Cairnly tools grant (and a
forged token's refusal), and rejection before unsupported history operations
mutate the chat.
`test_codex_native.py`, `test_claude_native.py` and `test_qoder_native.py`
drive the native agents through stand-ins (`fixtures/codex_app_server.py`,
`fixtures/claude_cli.py` under the real Agent SDK, which also plays
`qodercli`). Qoder's SDK cannot be in the repository, so `fixtures/qoder_sdk`
(its API over Anthropic's SDK) is packed as its source distribution and
installed through Cairnly's installer.

Optional interoperability checks use installed tools, without downloading them
inside tests:

```bash
CAIRNLY_ACP_TS_SDK=/absolute/node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js \
CAIRNLY_ACP_QODER_BIN=/absolute/path/to/qoder \
LOAD_INFRA_ENV=0 uv run --frozen pytest tests/acp/test_interoperability.py
```

The TypeScript peer uses the official TypeScript SDK to validate independent
message encoding, tool updates, and allow/deny/cancel permission choices. Qoder
checks use an isolated temporary config directory: initialization succeeds,
while starting a session without credentials produces a structured auth error.
They never borrow the developer's saved Qoder account or token.

The initial Linux run used Python 3.12.14, Pydantic 2.12.5, Python ACP SDK
0.12.1, TypeScript ACP SDK 2.0.2 (stable v1 entry point), and Qoder CLI 1.1.79.
All 40 tests passed with the optional interoperability checks enabled and the
shared process-lifecycle tests included. The runtime wheel also built, contained
the new modules/dependency/entry point, and completed a text turn after installation
into a separate environment outside the checkout.
A full authenticated Qoder model turn still requires an available signed-in
installation. Native Windows/macOS smoke tests remain separate platform checks.

### SSH acceptance

The opt-in SSH suite deploys only the ACP module, its shared process helper,
and focused tests into a unique temporary directory. It verifies the deployed
source is imported, runs the client suite on the SSH side, and exercises JSONL,
Unicode/shell quoting, and permission allow/deny/default-deny replies through
the SSH channel. It removes its deployment and checks for surviving fixture
processes. It does not start or modify an installed runtime daemon.

Set `CAIRNLY_ACP_SSH_FULL_RUNTIME=1` to also deploy runtime/SDK source and run chat
flow/catalog tests remotely. This mode needs the runtime's pinned dependencies
and test dependencies in the supplied remote Python environment. It does not
copy installed state, credentials, or a packaged embedded release. The default
mode retains the minimal standalone-client deployment.

Use a Linux test host with key authentication and Python 3.12+ containing
`agent-client-protocol==0.12.1`, `pytest`, `pytest-asyncio`, and `psutil`:

```bash
CAIRNLY_RUN_ACP_SSH=1 \
CAIRNLY_ACP_SSH_TARGET=my-space \
CAIRNLY_ACP_SSH_PYTHON=/absolute/remote/venv/bin/python \
LOAD_INFRA_ENV=0 uv run --frozen pytest tests/acp/test_ssh.py -v -rP
```

Run this from `apps/runtime`. Existing SSH config and known hosts are
used. Optional `CAIRNLY_ACP_SSH_IDENTITY`, `CAIRNLY_ACP_SSH_PORT`, and
`CAIRNLY_ACP_SSH_KNOWN_HOSTS` select a dedicated identity, port, and host-key file.
Host-key verification remains strict. `CAIRNLY_ACP_SSH_PATH` supplies an explicit
remote PATH. To include vendor checks, set `CAIRNLY_ACP_SSH_TS_SDK` and
`CAIRNLY_ACP_SSH_QODER_BIN` to paths already installed on the remote host; the suite
does not download them or borrow saved Qoder credentials.

The initial SSH acceptance run used a disposable loopback OpenSSH server on
Linux with fresh host/client keys. All five SSH cases passed, including all 40
checks in the isolated remote deployment with the TypeScript/Qoder checks
enabled. A separate CLI smoke run verified Qoder 1.1.79 initializes with ACP v1
over SSH and returns its structured authentication-required error without
credentials. The first vendor attempt exposed a missing Node PATH in the
noninteractive shell; supplying that PATH resolved it without a client change.

A subsequent separate-machine run on the selected Linux `devbox` also passed
all five SSH cases and all 40 client checks (31.39 seconds for the remote suite,
39.82 seconds for the SSH acceptance cases). It used Python 3.12.14, Node
24.21.0, Python ACP SDK 0.12.1, Pydantic 2.12.5, TypeScript ACP SDK 2.0.2, and
Qoder 1.1.79. Test dependencies and vendor tools were installed into a unique
temporary directory; the source deployment and its processes were cleaned up,
and the temporary tool environment was removed. No installed Cairnly daemon or
saved Qoder account was used. The SSH shell again required an explicit Node
PATH. An authenticated Qoder model turn remains an acceptance check.

### Integrated preview validation

The integrated Linux run passed 260 focused runtime/chat regressions (five SSH
cases skipped in that local invocation), plus a separate 210-case native
goal/queue/approval run. The suites overlap. Runtime bindings passed 52
composer/chat tests, typechecking, and build. Schema generation and Ruff checks
passed. The final runtime wheel was installed outside the checkout and passed
the Socket.IO admission → ACP turn → reconnect snapshot test from packaged code.

The rendered Chromium composer checks passed: Cairnly is the default, Qoder sends
without a native model and disables attachments, accepted chats retain their
harness, and a missing remote executable cannot be selected. Run them with:

```bash
cd apps/desktop
node --import tsx --test --test-force-exit tests/e2e/harness-composer.test.mts
```

Full Desktop typechecking reports the same diagnostic set as the pre-integration
baseline; those existing errors are outside the changed files. The runtime
test run also emits deprecation and test-fixture/SQLite teardown warnings.

Final devbox acceptance with `CAIRNLY_ACP_SSH_FULL_RUNTIME=1` passed all 77 deployed
client/chat/catalog/process checks (69.07 seconds) and all five SSH cases
(84.99 seconds), including the real Qoder and TypeScript probes. The source,
dependency environment, and vendor tools were removed afterward with no
surviving owned processes. Vendor initialization/auth-error coverage and
SDK-agent chat coverage remain distinct from authenticated Qoder model/tool
acceptance.
