# Qoder ACP integration with the local runtime

Status: runtime chat integration and Desktop harness switcher implemented, with
the agent's own model/mode settings, harness switching mid-chat with transcript
handover, and Cairnly's tools (desktop browser, inline HTML, skills) served to the
agent over MCP. The "first release" rules below (locking the harness, hidden
model controls) are superseded; see the
[running flow and configuration](../flows/desktop-runtime/acp.md).

The implementation uses `composer_preferences.harness_id`, a runtime-owned
`HarnessRegistry`, and `AcpChatAgent` in `local_runtime/acp/`. Existing chats
normalize to Cairnly. The preview supports appended text, live/persisted tool and
thought output, one-time approvals, Stop, queues, stream reconnect, and native
session binding/load without replaying loaded history into the transcript.
Unsupported history operations and attachments fail before admission or edits.
Generic configured agents use the same path as Qoder.

Qoder 1.1.79 initialization and unauthenticated failures are verified; an
actual authenticated Qoder model/tool conversation still needs a signed-in
installation. The protocol/chat behavior is exercised with independent SDK
agents. The later parity sections below describe remaining design work, not
features promised by this preview.

## Recommendation

Add an execution boundary to the Python local runtime, keep the existing Cairnly
agent as its default implementation, and add an ACP client implementation with
Qoder as the first configured agent. Desktop, CLI, and VS Code continue to use
the Runtime API and its chat events. The runtime launches `qoder --acp` on the
machine that owns the workspace.

Qoder owns its model calls, native tools, authentication, context management,
and agent session. Cairnly owns workspace/chat identity, prompt admission, queues,
the visible transcript, client streaming, and the approval interaction. Treat
Qoder as an agent execution backend, rather than an LLM in `/api/llm/providers`.

The first release should support text conversations, native tool activity,
one-time approvals and denial, Stop, two independent chats, client reconnect,
and durable transcript reload. Native session continuation after a runtime
restart is enabled only after a real Qoder compatibility probe proves it.
Runtime-managed MCP tools and Scratchpad integration follow that working path.

## User-facing outcome: composer harness switcher

The composer gains a **Harness** selector beside its model and mode controls.
The first release offers **Cairnly** (the current harness, selected by default) and
**Qoder** when configured on the active Space. The architecture supports adding
other configured ACP-compatible harnesses through the same adapter boundary.

Selecting a harness changes which agent executes the chat. With Cairnly selected,
the existing model catalog and native controls apply. With Qoder selected,
the preview uses Qoder's default model and tools; model/mode controls remain
hidden until capability-driven selection is implemented.
Keep chat history, workspace navigation, streaming, tool cards, approvals, and
Stop in the same Cairnly interface. Native-only features remain unavailable until
their external-agent integration is implemented.

The selection belongs to the chat and survives reload; changing it in a new
chat does not affect other chats. Resolve availability, executable paths, and
sign-in on that chat's Space. Show missing-executable status for an unavailable
configured harness without silently falling back to Cairnly. Login failures surface from session creation;
the catalog does not probe accounts or initiate authentication.

For the first release, a fresh chat can change harness before its first
accepted prompt. The selector locks after the first accepted submission,
including a queued prompt. Its tooltip directs the user to start a new chat.
Changes are also disabled during an active turn. Continuing the same
conversation across harnesses requires a later explicit context
handoff; each harness owns its execution history and session state.

The UI label **Harness** maps to `composer_preferences.harness_id`. Existing
`mode`/`harness_mode` values such as edit and plan remain operation/permission
settings; they do not become agent selectors.

## Research scope and evidence

Inspected on 2026-10-27:

- Cairnly baseline: `05445f9a88b1afa70135473faf6d922e318db18a`, the current
  `feat/runtime-optimizations` checkout when this worktree was created.
- Worktree: `.worktrees/qoder-acp-plan`, branch
  `feat/qoder-acp-integration-plan`.
- T3 Code: [`92e645032c35bf4b186809e6e04ac1c7c9c99755`](https://github.com/pingdotgg/t3code/tree/92e645032c35bf4b186809e6e04ac1c7c9c99755),
  cloned into `/tmp/t3code-qoder-acp-reference`.
- Official Qoder and ACP documentation, plus the official Python ACP SDK
  source and Context7 documentation. Online documentation is dated evidence;
  the implementation spike must record the exact executable and SDK versions.

The initial research found neither `qoder` nor `qodercli` on this shell's PATH.
The subsequent client spike used a temporary Qoder CLI 1.1.79 installation:
ACP v1 initialization and the unauthenticated-session error were verified
locally, through loopback OpenSSH, and on the selected separate Linux `devbox`.
The separate-host run passed all 40 client checks and five SSH acceptance cases.
See the [client verification record](../flows/desktop-runtime/acp.md#verification)
for tested versions and the repeatable SSH suite. An authenticated Qoder turn
and the chat/composer integration below remain unverified follow-on work.

### What T3 Code implements

| Area | Verified implementation | What to adopt |
| --- | --- | --- |
| Common boundary | [`ProviderAdapterV2`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/packages/provider-core/src/server/ProviderAdapter.ts) separates capabilities, sessions, turns, events, interrupt, responses, fork, and rollback. | Define a small Python boundary around execution and lifecycle; preserve the existing Runtime API. |
| Provider instances | [`builtInDrivers.ts`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/apps/server/src/provider/builtInDrivers.ts) registers drivers; [`ProviderSessionManager.ts`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/apps/server/src/orchestration-v2/ProviderSessionManager.ts) owns session reuse and release. | Separate the integration kind from one configured instance and one chat's agent session. |
| ACP transport | [`AcpSessionRuntime.ts`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/packages/provider-acp/src/server/AcpSessionRuntime.ts) supervises a subprocess, initializes, creates/loads sessions, handles cancellation, and gates replay. | Keep process ownership, protocol handling, and Cairnly event projection separate. |
| ACP compatibility | [`effect-acp/client.ts`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/packages/effect-acp/src/client.ts) negotiates v2 preview and v1, including differing response shapes and method names. | Explicitly support a tested protocol generation; a version number alone is insufficient evidence of compatibility. |
| ACP events | [`adapter.ts`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/packages/provider-acp/src/server/adapter.ts) and [`runtimeModel.ts`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/packages/provider-acp/src/server/runtimeModel.ts) normalize messages, thoughts, incremental tools, plans, usage, and pending requests. | Translate at one adapter boundary, retaining native IDs and partial-update semantics. |
| Installed and registry agents | [`provider-acp-registry/settings.ts`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/packages/provider-acp-registry/src/settings.ts) supports local executable settings and registry distributions. Its [`adapter`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/packages/provider-acp-registry/src/server/adapter.ts) has compatibility hooks for specific agents. | Start with an installed Qoder executable and a small Qoder definition over generic ACP machinery. Add registry installation later. |
| Claude | [`ClaudeAdapterV2.ts`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts) uses `@anthropic-ai/claude-agent-sdk`, including streaming, resume, permission callbacks, and interrupt. The ACP registry also supports `claude-agent-acp` separately. | Native Claude and Claude over ACP are separate integration choices. The common execution contract should accommodate either later. |
| Codex | [`CodexAdapterV2.ts`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts) uses the Codex app-server protocol. | Add a native adapter when ACP cannot express the needed behavior. |
| Other native integrations | [`OpenCodeRuntime.ts`](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/packages/provider-opencode/src/server/OpenCodeRuntime.ts), the [OpenCode v2 adapter](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/packages/provider-opencode/src/server/v2/adapter.ts), and [Pi RPC](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/packages/provider-pi/src/server/rpc.ts) use their own server/RPC integrations. | Reuse orchestration and presentation across agents without forcing every transport through ACP. |
| Verification | [ACP replay integration tests](https://github.com/pingdotgg/t3code/blob/92e645032c35bf4b186809e6e04ac1c7c9c99755/apps/server/src/orchestration-v2/testkit/AcpRegistryReplayFixtures.integration.test.ts) exercise recorded traffic through adapters and orchestration. | Record real Qoder traffic, replay it in CI, and supplement it with failure-injection tests. |

T3's overall structure is the useful reference. Its Effect/TypeScript
orchestration and v2 preview implementation do not need to be ported into our
Python daemon.

### What Qoder and ACP currently document

Qoder's [ACP documentation](https://docs.qoder.com/cli/acp) specifies a stdio
agent launched with `qoder --acp`, shared CLI authentication, images, MCP,
native tools/subagents, and client filesystem/terminal capabilities. Its
[CLI reference](https://docs.qoder.com/cli/cli-reference) also documents the
launch flag. [Authentication](https://docs.qoder.com/cli/authentication) uses
`qoder login` or `QODER_PERSONAL_ACCESS_TOKEN`.

Qoder's [permissions reference](https://docs.qoder.com/cli/permissions) lists
`default`, `accept_edits`, `auto`, and `bypass_permissions`. Its ACP
overview describes only default and bypass behavior. Consequently the running
session's advertised modes, confirmed by a versioned probe, must determine what
we offer. Do not infer ACP mode IDs from the CLI labels or map Cairnly Auto mode
to Qoder's `auto` mode by name.

ACP's [initialization contract](https://agentclientprotocol.com/protocol/v1/initialization)
negotiates version and capabilities. The official site currently labels v1
latest and v2 draft. The [Python SDK metadata](https://github.com/agentclientprotocol/python-sdk/blob/main/src/acp/meta.py)
inspected here uses schema reference `schema-v1.23.0` and `PROTOCOL_VERSION = 1`.
Begin with the mutually supported v1 contract; make v2 a separate future
compatibility decision.

## Verified Cairnly integration points

All paths below are relative to the repository root. These findings were checked
against code, rather than inferred from the flow documentation.

| Current owner | Existing behavior and required seam |
| --- | --- |
| [`chat/sessions.py`](../../apps/runtime/local_runtime/chat/sessions.py) | `SessionManager._get_or_build_agent()` directly constructs `ChatAgent`. `run_prompt()` dispatches to `run_turn()` and `_stream_agent_turn()` supplies the shared stream. Choose the chat runner here. |
| [`chat/agent.py`](../../apps/runtime/local_runtime/chat/agent.py) | Owns the per-chat lock, lifecycle, Stop, and native turn execution. `_stream_turn()` assumes a Pydantic AI agent/model; it cannot directly execute an ACP session. |
| [`chat/runtime_builder.py`](../../apps/runtime/local_runtime/chat/runtime_builder.py) | Builds the native model, capabilities, permissions, and Pydantic AI `Agent`. ACP must bypass this model construction path. |
| [`chat/registry.py`](../../apps/runtime/local_runtime/chat/registry.py) | Caches concrete `ChatAgent` objects and suspends idle agents. Generalize its lifecycle contract and make ACP suspension depend on safe native session recovery and background-work state. |
| [`schemas/common.py`](../../apps/runtime/local_runtime/schemas/common.py), [`composer.py`](../../apps/runtime/local_runtime/composer.py), [`chat/repository.py`](../../apps/runtime/local_runtime/chat/repository.py) | Composer preferences select a native `llm_id`, mode, thinking level, and MCP settings; normalization reconstructs the fields explicitly. Add execution selection and preserve it through normalization and persistence. |
| [`persistence/chat/message_store.py`](../../apps/runtime/local_runtime/persistence/chat/message_store.py), [`history_codec.py`](../../apps/runtime/local_runtime/persistence/chat/history_codec.py), [`chat_turns.py`](../../apps/runtime/local_runtime/persistence/chat/chat_turns.py) | User/model history is encoded as Pydantic AI messages in JSONL segments; UI records and submission lookup derive from these records. Add a versioned external-agent transcript representation and shared admission/commit helpers. |
| [`schemas/storage.py`](../../apps/runtime/local_runtime/schemas/storage.py), [`harness/tools/approval.py`](../../apps/runtime/local_runtime/harness/tools/approval.py), [`main.py`](../../apps/runtime/local_runtime/main.py) | Native approvals convert deferred tools into wire requests and native resumable sidecars. ACP needs a response route bound to a live RPC, rather than native deferred-tool recovery. `main.py` also owns queued-prompt steering and needs capability checks. |
| [`chat/stream/events.py`](../../apps/runtime/local_runtime/chat/stream/events.py), [`ws_protocol.py`](../../packages/cairnly-sdk/cairnly_sdk/client/ws_protocol.py), [`runtime-bindings/core/types.ts`](../../packages/runtime-bindings/src/core/types.ts) | Existing text, thought, tool, approval, commit, status, usage, and done events provide the presentation contract. Reuse them and add only necessary capability/approval metadata. |
| [`chat/side_calls.py`](../../apps/runtime/local_runtime/chat/side_calls.py) | Titles and prompt suggestions build the chat's native model. ACP chats need deterministic titles/provider metadata and no implicit native-model side calls. |
| [`auth/events_router.py`](../../apps/runtime/local_runtime/auth/events_router.py) | Loss of Cairnly authentication pauses turns and holds admission. Preserve this ownership; Qoder authentication failures remain scoped to its agent instance. |
| [`runtime-bindings/facades/acp-runtime.ts`](../../packages/runtime-bindings/src/facades/acp-runtime.ts) | Convenience facade for ACP adapters calling Cairnly's Runtime API. It does not launch external ACP agents or implement the required client transport. |

## Proposed architecture

```mermaid
flowchart TD
    Clients[Desktop / CLI / VS Code] --> API[Existing Runtime API and Socket.IO]
    API --> Sessions[SessionManager: admission, queues, lifecycle, streams]
    Sessions --> Native[Native ChatAgent]
    Native --> PAI[Pydantic AI and Cairnly capabilities]
    Sessions --> ACP[AcpChatRunner]
    ACP --> Session[AcpSession: SDK protocol and event translation]
    Session --> Qoder[Supervised qoder --acp process]
    Qoder --> Callbacks[Permission / filesystem / terminal callbacks]
    Callbacks --> Runtime[Runtime interaction and execution services]
    Sessions --> History[Cairnly transcript and submission ledger]
    ACP --> History
    ACP --> Binding[Chat to native-session binding]
```

### Execution selection and ownership

The current API stores a stable runtime harness identifier:

```json
{"harness_id": "cairnly", "llm_id": "existing-native-model"}
```

```json
{"harness_id": "qoder", "llm_id": null, "incognito": false, "auto_mode": false}
```

Missing `harness_id` means Cairnly execution. External execution never builds a
native model or consumes native MCP/model selections. Its composer hides those
controls and submits null native model/effort values. The runtime composer
resolver returns no native model/tool choices for ACP preferences. Named ACP
model/mode selection remains future work.

`CAIRNLY_ACP_HARNESSES` is trusted runtime configuration keyed by harness ID. The
built-in Qoder preset launches `qoder --acp`; explicit override fields replace
preset fields. Other IDs use the same generic launch configuration. Commands
cannot come from the chat API, workspace instructions, or model output.

`GET /api/execution-harnesses` returns only descriptors and executable
availability, with Cairnly first. It performs no process launch or login. Discovery
and launch happen on the chat's Space, including SSH hosts. A future explicit
probe/setup API can add compatibility and authentication status.

The chat metadata binding stores `harness_id`, native `session_id`, `owner`,
and a fingerprint of the executable, arguments, and canonical workspace cwd.
Workspace/chat identity remain in their existing owning rows. PID and live
health remain process-local. A binding does not establish that a process is
alive or credentials are valid. A later configuration UI may also need protocol,
model/configuration, and process-generation tracking. The first release pins an agent
instance to a chat after its first accepted prompt; changing agents creates a
new chat until explicit context handoff is implemented.

Use one supervised process per chat initially. Mutable protocol/session state
must not cross chat or instance boundaries. The preview uses one existing
Qoder CLI account per runtime; instance IDs alone do not isolate the CLI's
credential storage. Add multiple-account support only after verifying Qoder's
home/profile controls. Explicitly select required launch environment values,
including Qoder authentication and host networking settings, without passing
unrelated model credentials or Cairnly bearer tokens to the process.

### Chat runner boundary

`SessionManager._get_or_build_agent` delegates to `acp/factory.py` to select the
implementation from persisted preferences and construct its `ChatServices`
bundle. `acp/admission.py` pins the choice before the runtime Socket.IO server
starts or queues a prompt. Native `ChatAgent` remains the default. `acp/chat.py:AcpChatAgent`
shares its lifecycle controller, turn lock, Stop, registry, and turn-persistence
services, while overriding build, input validation, external approval routing,
and turn streaming. It never calls `ChatRuntimeBuilder.build` or constructs a
native Pydantic AI agent, model, toolset, or MCP pool. Real-process tests make
the native builder fail if it is invoked for an ACP chat.

This keeps the first integration bounded. A later extraction of a typed runner
interface/shared lifecycle base can remove inheritance once another execution
backend needs it. Native deferred-tool recovery remains outside the ACP path;
unsupported continuation, fork, and history mutation operations are rejected.

The transport/client, launch presets, process supervision, HTTP catalog, chat
runner, and event projection all live in `local_runtime/acp/`. The protocol
client contains no Qoder-specific branches. Adding an installed ACP harness
requires configuration; model, filesystem/terminal, or MCP capabilities can be
added at the existing adapter callbacks when their behavior has been verified.

### Transport and capabilities

Use the official [`agent-client-protocol` Python SDK](https://github.com/agentclientprotocol/python-sdk)
for typed messages and bidirectional stdio JSON-RPC. Its
[`connect_to_agent` / launch helpers](https://github.com/agentclientprotocol/python-sdk/blob/main/docs/quickstart.md)
provide the protocol foundation. Pin the package and schema versions after the
probe; do not write a second JSON-RPC implementation.

Own the subprocess lifecycle in Cairnly. The inspected SDK
[`spawn_stdio_transport`](https://github.com/agentclientprotocol/python-sdk/blob/main/src/acp/transports.py)
cleans up the direct process but does not establish our process-tree ownership.
Prefer connecting the SDK to streams from a Cairnly-owned process. Reserve stdout
for one ACP reader, drain stderr separately with bounded local diagnostics,
and reject unsupported protocol generations with a useful error.

Use bounded initialization/configuration timeouts and a separate policy for
long-running prompts and approval waits. The JSON-RPC reader must continue
while an approval, terminal wait, or prompt response is pending. Prove this
with an interleaved-request test. Configure deliberate frame/output limits,
including a future image budget; never silently drop tool or terminal events
under backpressure.

Report capabilities from the intersection of the implemented adapter, the
agent handshake, and verified behavior. Distinguish unknown from unsupported.
Session mode/model choices may arrive after creation; wait for the relevant
advertised option before applying it and confirm accepted state. Advertise
filesystem and terminal capabilities only when their handlers are enabled.

## Qoder turn flow

1. Resolve the chat's persisted execution selection and check supported
   operations before claiming attachments, modifying history, or promoting a
   queued prompt into steering. Keep existing submission deduplication and
   per-chat serialization.
2. Ensure the selected Qoder process is ready on the workspace's Space;
   initialize the connection and create or load its session. Persist the new
   native session binding before the first prompt is dispatched. Registration
   and initialization must not automatically launch interactive login.
3. Commit the user input and submission identity through the common admission
   path. Publish `prompt_committed` only when durable. A repeated submission
   reuses its receipt and never sends another Qoder prompt.
4. Apply only verified session configuration, then send a typed text content
   block through `session/prompt`. Track whether dispatch occurred and retain
   a process generation so late frames cannot enter a replacement session.
5. Normalize `session/update` messages into the existing stream, servicing
   permission and execution callbacks concurrently.
6. On terminal response, flush the event accumulator, commit one assistant
   transcript record, update chat activity/usage, publish `committed_message`,
   then finish the stream. Reuse existing queue behavior: a successful/stopped
   turn allows the next queued input; a failed turn pauses it for explicit retry.

### Event translation

| ACP input | Cairnly projection and rule |
| --- | --- |
| `agent_message_chunk` | `text_delta`, preserving stream order. |
| `agent_thought_chunk` | `reasoning_delta` when supplied; do not invent reasoning. |
| `tool_call` / `tool_call_update` | Stable tool identity and accumulated state. Merge omitted fields, preserve structured arguments, retain output/diffs/locations, and emit one terminal result/error. Updates can precede the initial call. |
| `session/request_permission` | `approval_request` linked to the native pending RPC and exact advertised options. |
| Available commands/config/mode changes | Runtime-owned session metadata and capability updates. Forward only advertised commands; resolve collisions with Cairnly commands explicitly. |
| ACP `plan` | Provider progress/checklist state. It is not automatically a Cairnly saved implementation plan or a plan-review request. |
| Usage/context updates | Publish only reported quantities with their source. Context occupancy is distinct from billable input/output tokens; absent usage remains unknown. |
| Prompt terminal response | Finalize once; distinguish normal end, cancellation, output limit, and failure. Stop success comes from the prompt's terminal outcome, not from sending a notification. |
| Child-session / unknown updates | Route only with verified lineage. Retain bounded diagnostic metadata; do not flatten child text into the root reply. |

Prefix native tool IDs with the binding/process generation as needed to avoid
collisions. Preserve an ordered content-parts accumulator so streamed and cold
history render the same tool calls, thoughts, diffs, and text. A completed ACP
tool is a report of work already done; never execute it again through Cairnly's
native tool loop.

### Permissions and execution callbacks

The current approval response is largely boolean, while ACP replies select
opaque native option IDs. Store the original option mapping and pending RPC
under chat, session, request, and process generation. For the first release,
expose one-time allow, deny, and cancel only when the agent supports the
corresponding outcome. Do not derive an option ID from its display label.

Generalize the live response broker so `main.py` routes ACP responses to their
pending callback and native responses to the existing deferred-tool path.
Add approval metadata that explicitly disables remembered grants. Update
runtime-bindings and Desktop's approval sheet: its current remembered-allow
button cannot be controlled merely by omitting `persist_options`. Reject
`persist=true` on ACP requests server-side until grant semantics are implemented.
Duplicate, stale, or cross-chat responses have no effect.

Start Qoder in its verified interactive/default permission mode. Offer additional
modes only after native enforcement is demonstrated. Cairnly `plan` includes a
saved-plan/review workflow, and Cairnly `auto_mode` includes its own reviewer; neither
is implemented by choosing a similarly named Qoder mode. Hide unsupported
controls and reject their API requests.

Implement the negotiated [filesystem methods](https://agentclientprotocol.com/protocol/v1/file-system)
and [terminal methods](https://agentclientprotocol.com/protocol/v1/terminals)
through runtime-owned services. Resolve canonical paths and cwd against the
chat's permitted roots, use the runtime permission evaluator, enforce sizes,
and preserve read-only input directories. Client callbacks must enforce policy
even if the agent skipped a permission request. ACP notifications themselves
are not proof that all Qoder-native operations are sandboxed by Cairnly.

For terminal execution, reuse
[`managed_shell.py`](../../apps/runtime/local_runtime/harness/managed_shell.py)
and its existing platform process-tree support. Preserve command/argv
boundaries and native output limits; implement output, wait, kill, and release
with session-owned terminal IDs. Bridge exactly one command execution to its
tool card. Do not run synchronous shell/file work on the runtime event loop.
If Qoder can operate without a callback capability, test that fallback before
using it; its documentation alone does not establish fallback behavior.

### Transcript persistence and recovery

Keep the two durable histories explicit: Qoder's native session for execution,
and Cairnly's visible transcript for reload/share/export. Do not replay a Cairnly UI
transcript as if it were a native Qoder session or encode ACP output as fake
Pydantic AI tool traffic.

The preview reuses the canonical user/assistant turn persistence services and
existing JSONL format. ACP assistant text is stored in a `ModelResponse` text
container for the existing readers, with rich ordered `content_parts` and
`message_metadata.execution` provenance. This container is never sent to a
native model, and tool traffic is not encoded as native model tool calls.
Live committed messages and reloaded history contain the same projected parts.
Stopped and failed turns use the existing finish metadata and persistence
paths; submission lookup prevents a duplicate durable user turn.

A separate versioned external-message format remains an option if future
requirements exceed these existing records. Fork/edit/regenerate/continue/
compact are currently blocked for ACP chats; no reader can use those actions
to manufacture a native Qoder conversation from Cairnly's transcript.

Recovery rules:

- A renderer/socket reconnect attaches to Cairnly's existing stream snapshot and
  does not create an agent session or send another prompt.
- A runtime/process restart marks an active turn interrupted and preserves
  visible partial output. Do not automatically resend an ambiguously
  dispatched prompt: the agent may already have changed files.
- A later user prompt can load the saved native session only when Qoder
  advertises and passes the relevant load/resume test. Quarantine history
  replay while loading so it does not duplicate Cairnly's committed messages.
- A missing/unloadable native session yields an explicit continuation error
  and a new-chat action. Do not silently replace it with an empty session.
- Pending ACP permission RPCs expire with their process. A persisted UI
  request is resolved as interrupted; it cannot enter native
  `PendingApproval.deferred_messages` restart recovery.
- Automatic idle suspension is permitted only after the adapter establishes
  quiescence and a safe recovery path. Pin sessions with outstanding
  terminals/known background work. If Qoder background-work state is unknown,
  keep the process while its chat remains open instead of claiming it is idle.

Stop needs its own race handling: serialize it against prompt dispatch, send
`session/cancel`, and keep draining until the prompt settles. If Qoder ignores
it, use a bounded grace period and terminate the owned process tree, then
persist the stopped partial turn. Test immediate Stop, approval waits, and
running terminals separately. Close, logout, workspace disposal, shutdown, and
failed startup must all release callbacks, child processes, and streams.

## Runtime MCP, context, and follow-on parity

The first working preview can use Qoder's native tools with no injected Cairnly MCP
servers. Keep Cairnly MCP switches unavailable in that preview. Qoder may still
discover its own configuration; Cairnly must describe which tools it controls.

The next milestone adds a per-chat MCP bridge over existing runtime-owned tool
connections. The current `/api/mcp` routes edit configuration; they are not an
MCP protocol server for external agents. Build a new narrow endpoint/bridge
instead of assuming those REST routes can be passed to ACP.

Pass one bridge in `session/new`/load according to negotiated MCP transport
support. Prefer an authenticated local HTTP MCP endpoint; if the agent needs
stdio, supply a packaged runtime bridge entrypoint. Use short-lived chat-scoped
credentials, resolve identity per call, honor disabled aliases and enabled
defaults, and revoke access on teardown. Avoid copying expanded MCP secrets
into workspace files or starting a second copy of every configured server.
Bridge failures stay local to the affected tool/server.

Expose selected runtime tools through an allowlist, rather than wrapping the
whole native harness. Qoder already owns file editing, shell tools, planning,
and subagents. Separately specify how runtime skills, memory, personalization,
Artifacts, and Scratchpad enter an external session. ACP v1 does not provide a
portable replacement for Cairnly's complete system-prompt/capability stack.

Add Scratchpad claims and typed content blocks only after testing Qoder's
image/resource capabilities and read-only input access. Preserve claim rollback
and expiry; never turn a raw user-supplied path into implicit access. Until
then reject attachments before queue admission or draft claims and disable
their composer actions for ACP chats.

For titles use advertised session metadata or deterministic prompt-derived
text. Disable model-generated suggestions and native Auto review for ACP
chats. Preserve Cairnly auth checks and distinguish Qoder login/quota failures
from app sign-out. The provider process owns its outbound network traffic;
retain appropriate host proxy/CA settings without routing its agent protocol
through `GatewayProxy` or attaching the Cairnly session credential to it.

## Delivery sequence

The first integrated preview is implemented with the smaller boundary above.
The original research milestones are now tracked as follows:

| Area | Current result / remaining gate |
| --- | --- |
| Real Qoder probe | Qoder 1.1.79 negotiates protocol v1 and returns a structured authentication error in isolated unsigned-in tests. A signed-in model/tool/permission conversation is still required for vendor acceptance. |
| Runtime contract and storage | Harness preferences, trusted registry/catalog, per-chat session binding, admission lock, duplicate lookup, canonical commits, and reload are implemented. |
| ACP process and callbacks | SDK transport, process-tree supervision, explicit environment, ordered output, one-time permission broker, bounded cancellation, and backpressured shutdown are implemented. Host filesystem/terminal callbacks remain disabled in chat execution. |
| Chat runner | Appended text, thoughts/tools, queues, Stop/error persistence, terminal stream reconnect, eviction/load replay quarantine, and unsupported-operation guards are implemented and tested with independent agents. |
| Desktop | Space-scoped catalog and Harness selector default to Cairnly; Qoder hides native controls, missing executables are disabled, and accepted chats retain a fixed harness. Older runtimes retain the Cairnly composer. |
| Integration parity | Runtime MCP bridge, attachments/context/skills, ACP model/mode controls, external background-task control, and authenticated account/setup UX remain follow-on work. |
| More agents | Other installed ACP agents use configuration now. Native Claude SDK/Codex app-server adapters and registry distribution remain separate extensions. |

### First-release capability policy

| Feature | Initial policy |
| --- | --- |
| Text, tools, allow/deny, Stop, queue, transcript reload, renderer reconnect | Required for preview. |
| Filesystem/terminal callbacks | Implement and enable according to the real probe; required if Qoder depends on them. |
| Session continuation after runtime restart | Enable only with tested load/resume; otherwise preserve read-only history and show a continuation limitation. |
| Model/effort/mode choices | Show only choices advertised and verified for the running session; start with provider defaults. |
| Native Cairnly Auto mode, plan review, mid-turn steering | Disabled until equivalent behavior exists. API requests are rejected before mutation; queued text still works. |
| Retry/regenerate, edit history, fork, provider switching, Space hand-off | Disabled until conversation and filesystem semantics are defined and tested. |
| Incognito | Reject for external execution in the first release. |
| Cairnly MCP, Scratchpad, runtime skills/memory/Artifacts | Explicit follow-on milestone; do not imply native parity in preview. |
| Qoder-native subagents/background tasks | Show reported tool activity. Detailed Task-panel lifecycle/control requires verified IDs, lineage, completion and cancellation semantics. |

## Verification and rollout

Build deterministic CI around recorded Qoder frames and a controllable fake
stdio peer for failures that are difficult to reproduce live. Exercise the
real session manager, transport, stream snapshots, persistence, and client
reducers. The fake peer supplements real recordings; it does not establish
Qoder compatibility.

Required scenarios include:

- Text and multi-turn prompts; partial/out-of-order tool updates; stable live
  and committed content; absent usage; unexpected child-session updates.
- Concurrent chats; queued inputs; submission retry after a lost ACK; changing
  capabilities; missing binary/login; quota and malformed/closed transport.
- One-time approval, denial, cancellation, disconnect/rejoin while waiting,
  duplicate and cross-session answers, and a restart with an expired RPC.
- Stop immediately after Send, Stop during tools/approval, ignored Stop,
  process exit, shutdown, and idle/background-work behavior.
- Reload/rebuild/share after successful, stopped, failed, and interrupted
  turns; native-session load replay; unsupported operations from older clients.
- Canonical/symlinked cwd, paths outside permitted roots, session-isolated
  terminals, Windows npm shims, and macOS/Linux/Windows process cleanup.

The standalone client tests live in `runtime/tests/acp/`, including opt-in SSH
acceptance against an isolated source deployment. Keep captured fixtures in
that subtree. Add
meaningful persistence tests and Runtime API integration tests, then extend
runtime-bindings/desktop reducers and approval tests where contracts change.
Keep real authenticated Qoder tests opt-in and record the executable version
with every result.

Relevant existing validation commands, run from the repository root after
implementation changes and dependency setup:

```bash
make test-runtime-chat-admission
npm --prefix packages/runtime-bindings run typecheck
npm --prefix apps/desktop run test:streaming
```

Also run targeted native lifecycle, registry, history-codec, message-store,
approval and auth tests affected by each slice, plus the new ACP suite.
Regenerate contracts through `local_runtime.schemas.typegen` and check both
generated API types and the hand-maintained stream/approval types. Include
the ACP dependency and bridge entrypoint in runtime wheel/pyapp packaging
checks; the user-installed Qoder binary stays external in the first release.

The runtime catalog advertises installed executable availability; the composer
queries it on the chat's Space, including SSH Spaces. Store settings/catalog
results in the active Space's runtime and React Query, following
[Desktop state ownership](../architecture/desktop-state-ownership.md).
Older runtimes hide the selector. Disabling the feature stops new ACP
execution while preserving readable external-agent transcripts and existing
native chats. The initial implementation retains the existing storage format; reassess
downgrade behavior if a new record format is introduced later.
