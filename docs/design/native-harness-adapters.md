# Native harness adapters: Codex, Claude and Qoder

Status: Codex built with its native extras (2026-10-29): sub-agents, edit
and retry, steering, usage, in-app sign-in. Claude built the way T3 Code does
it (2026-10-29): the user's own Claude Code and login through the Agent SDK.
Qoder built the same way (2026-10-29) through its own SDK, fetched on the
user's machine. Builds on the ACP harnesses
(`docs/flows/desktop-runtime/acp.md`); ACP stays the path for every other agent.

## Why

ACP gives every agent the same small surface. Codex and Qoder each speak a
richer protocol of their own, and through ACP we work around what it lacks:
guidance pasted into the user's message, Cairnly's tools over an MCP bridge whose
cancel never arrives, tool cards guessed from titles, no fork/edit, no steer,
no usage, terminal sign-in. A native adapter talks the agent's own protocol for
those two agents and keeps everything else (composer, stream, transcript,
approvals, questions) exactly as the ACP harness does.

## What each protocol gives (checked 2026-10-29)

| | Codex (`codex app-server`, JSON-RPC v2) | Qoder (`qoder-agent-sdk`, Python) |
|---|---|---|
| System instructions | `developerInstructions` / `baseInstructions` on `thread/start` | `system_prompt` (append or file) |
| Cairnly's tools | Dynamic tools: the client defines them, Codex calls back with `item/tool/call` | SDK MCP servers hosted by the SDK process |
| Approvals | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval` | `can_use_tool` callback, allow/ask/deny rules, hooks |
| Questions | `item/tool/requestUserInput`, `mcpServer/elicitation/request` | user-input callbacks |
| Typed items | `commandExecution` (+ output deltas), `fileChange` (+ patch), `mcpToolCall`, `dynamicToolCall`, `collabAgentToolCall`, `subAgentActivity`, `webSearch`, `plan`, `reasoning`, `contextCompaction`; `turn/diff/updated` | typed assistant/tool messages with real tool names, `parent_tool_use_id`, partial streaming |
| Session control | `thread/resume`, `thread/fork`, `thread/revert`, `turn/steer`, `turn/interrupt`, `thread/compact/start` | resume, `fork_session`, checkpoints and rewind, interrupt, `set_model`, permission mode |
| Models | `model/list`, `effort` per turn | model selection, `set_model` |
| Usage | `thread/tokenUsage/updated`, `account/rateLimits/read`, `account/usage/read` | cost and usage per result, context usage |
| Sign-in | `account/login/start` (ChatGPT browser or device code), API key, `account/read` | personal access token, service account, or the local `qodercli` login |
| License | Apache-2.0 | Qoder Product Service Terms (proprietary): not redistributable |

## Decisions

1. **Codex speaks `codex app-server` directly**, as T3 Code does, with a small
   typed JSON-RPC client in the runtime. Not the `openai-codex` Python SDK: it
   pins `packaging>=26.2` (the runtime has 25.0) and pulls a 125–159 MB binary
   package we already have. The binary is the one Settings › Agents installs
   (`@openai/codex`, inside the Codex registry entry), or a `codex` on PATH. The
   protocol is checked against `codex app-server generate-json-schema` for the
   pinned version in a test.
2. **Qoder loads its SDK in the runtime, fetched on the user's machine**
   (superseding a sidecar plan). The SDK is a fork of Anthropic's Agent SDK,
   so Claude and Qoder share one chat agent (`native/agent_sdk/`). It is
   proprietary and not redistributable, so it is never bundled or listed as
   a dependency: turning Qoder on fetches the pinned source distribution
   (~175 KB; the 68–99 MB wheels only add a `qodercli`), checks its hash and
   unpacks the pure-Python package under `<data>/acp/agents/qoder-sdk/<version>/`.
   The SDK declares `mcp<2`, but it imports fine under the runtime's `mcp`
   2.3; only `create_sdk_mcp_server` uses the removed API, and Cairnly hands it
   its own server object instead. The SDK runs the user's `qodercli`
   (`cli_path`) on the CLI's own login (`qodercli_auth()`); Cairnly holds no
   Qoder token. Edit and retry use Qoder's `rewind` (it cannot resume at
   streamed uuids).
3. **One chat agent, three engines.** `AcpChatAgent` becomes the shared
   external chat agent (turn locking, persistence, stream, approvals sheet,
   questions, permissions policy, handoff, attachments, Cairnly's sub-agent) over
   an engine interface; `AcpEngine` is today's code, `CodexEngine` and
   `QoderEngine` are new. Each engine maps its own events onto the existing
   stream events and `content_parts`, so the desktop changes only where a
   native feature is new (fork, steer, usage, sign-in).
4. **Harness ids.** Native adapters appear as their own harnesses (`codex`,
   `qoder`) beside the ACP ones (`codex-acp`, Qoder's ACP entry), behind the
   same `acp_harnesses` flag. Settings › Agents shows the native connection for
   an agent that has one and keeps ACP as the fallback.
5. **Claude goes through Anthropic's Python Agent SDK, in the runtime**, on
   the user's own `claude` binary and login, as T3 Code does: no Claude
   credentials in Cairnly and no bundled CLI (the SDK is installed from source;
   its wheels carry a ~120 MB CLI). The SDK's in-process MCP server works
   with the runtime's `mcp` 2.3, so Cairnly's tools need no bridge. Steering is
   not wired yet: messages wait for the next turn.

## Phases

1. **Engine split** (no behaviour change): extract the engine interface from
   `AcpChatAgent`; the ACP suite must pass unchanged.
2. **Codex, parity**: start/resume a thread with developer instructions, turns
   with streaming items, approvals and questions in Cairnly's sheets, Cairnly's tools as
   dynamic tools, models and effort, interrupt. Live-check against Codex.
3. **Qoder, parity**: sidecar install and host, sessions, streaming messages,
   `can_use_tool`, Cairnly's tools, models, interrupt. Live-check against Qoder.
4. **Native extras**, per agent: fork and edit, steer, compaction, usage in the
   usage panel, in-app sign-in, sub-agent nesting.

## Open questions for the spikes

- Codex dynamic tools: how they are registered (not in the stable
  `ThreadStartParams`; likely an experimental capability or config).
- Codex approvals: which of the v1/v2 approval requests the pinned version
  sends, and how "approve for session" is expressed.
- Qoder (answered 2026-10-29): the Python SDK takes `cli_path`, so it runs
  the user's `qodercli`; no sidecar is needed, since the SDK loads in the
  runtime with Cairnly's own tools server.
- Qoder: whether a later SDK release changes the in-process server contract
  (`request_handlers` for `ListToolsRequest`/`CallToolRequest`); the pinned
  version and its hash move together, so a bump is a deliberate check.
