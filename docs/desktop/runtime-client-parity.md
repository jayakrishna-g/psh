# Runtime Client Parity

`cairnly-runtime-bindings` owns the runtime-linked contract for Desktop, CLI, and
VS Code. A feature belongs in this contract when its source of truth is the
local runtime HTTP or socket API.

The parity contract deliberately excludes host features:

- Desktop git panels and GitLab shipping
- SSH workspace bootstrap
- Desktop-native workspace switching, terminal, and updater UI

## Shared Core Surface

- `cairnly-runtime-bindings/client-contract` lists the runtime feature ids all
  three clients are expected to support.
- `cairnly-runtime-bindings/query-keys` owns runtime-backed React Query keys.
- `cairnly-runtime-bindings/runtime-queries` owns runtime query fetchers and cache
  constants without importing React.
- `cairnly-runtime-bindings/runtime-mutations` owns runtime write helpers for
  installs and store refreshes without importing React.
- `cairnly-runtime-bindings/catalog` owns shared marketplace/catalog item
  normalization, filtering, installed-state shaping, and install payload
  conversion for clients adopting the shared runtime catalog contract.
- `cairnly-runtime-bindings/lifecycle` owns the shared workspace registration and
  chat-session restore/create handshake used by CLI and VS Code. Host clients
  provide a `WorkspaceBinding`; the runtime returns the stable `workspace_id`.
- `cairnly-runtime-bindings/workspace-session` owns shared workspace/session
  identity labels, tooltips, command availability, and compact status text so
  CLI and VS Code answer the active workspace/chat question consistently.
- `cairnly-runtime-bindings/chat-history` owns shared workspace chat-history page
  sizing and limit progression for clients adopting the shared runtime chat
  history contract.
- `cairnly-runtime-bindings/sub-agent` owns delegated task stream reduction and
  compact task preview formatting for non-Desktop clients.
- `cairnly-runtime-bindings/runtime-utility-commands` owns the shared runtime
  utility grammar, text formatters, and executor for todo, plan,
  workspace/session status, installed skills, MCP config, workspace memory,
  catalog, and runtime install surfaces. VS Code uses these commands for its
  runtime panels; the CLI keeps a smaller renderer-equivalent slash surface.
- `cairnly-runtime-bindings/approval` owns approval-request normalization,
  ask-user-question parsing, compact approval summaries, and response payload
  shaping so clients send the same `approval_response` contract.
- `cairnly-runtime-bindings/react-query` owns the shared React Query provider,
  hooks, and cache policy for React clients, including runtime reads, plan
  actions, catalog installs, and chat lifecycle mutation wrappers. VS Code uses
  these hooks now; Desktop adoption is staged so the delivered app can keep its
  existing query layer until it moves over deliberately.
- `cairnly-runtime-bindings/view-state` owns `ClientViewState` normalization,
  host-message reduction, pending approval state, and composer-preference
  patching for clients that use a host/webview split. VS Code keeps
  host-synced runtime state in `ClientViewStateStore`; Desktop retains its
  current delivered stores until it adopts this layer.
- `cairnly-runtime-bindings/react-state` adapts the shared view-state store to
  React via `useSyncExternalStore`.

## Adoption Rules

- Add new runtime routes to `runtime-queries` first, then expose a React hook
  from `react-query` when a React client needs cache ownership.
- Keep Node-only bootstrap, release, variant, and runtime CLI code out of
  React-safe entrypoints.
- Keep Desktop-only host capabilities in Desktop. Do not add git, SSH,
  native terminal, or updater keys to `query-keys`.
- Some local-runtime route names still use legacy `agents` vocabulary. Client
  UI and shared feature labels should expose those records as modes; visible
  runtime display names should pass through the shared display-text sanitizer.
- Prefer the shared view-state reducer for new host/webview client work. When
  Desktop adopts it, migrate deliberately rather than changing delivered
  Desktop app code as a side effect of CLI/VS Code parity work.
- Runtime stream interrupts such as approvals and elicitations must flow
  through shared protocol/socket types before client-specific UI is added.
- Ask-user-question is part of runtime approval parity: interactive clients
  should answer through `approval_response.answers`; non-interactive clients
  must explicitly deny or cancel rather than hanging the stream.
- Interactive CLI and VS Code clients must surface runtime elicitations and
  let the user respond; only headless/non-interactive flows may auto-decline.
- `sub_agent_event` is runtime chat state. Clients that do not use Desktop's
  side dock should still expose delegated task progress persistently, with
  inline `subagent` tool-call previews as a compact entry point.
- MCP App markers attached to tool results are runtime chat state. Non-Desktop
  clients should keep the marker visible and open a persistent surface for the
  resource through the local-runtime `/api/mcp-apps/resource` proxy. The runtime
  indexes `ui://` resources from MCP tool metadata and stamps `mcp_app` onto
  matching tool-result stream events.

## Current Cross-Client Parity Notes

Desktop remains the richest host shell. CLI and VS Code intentionally omit
Desktop-only host capabilities such as git panels, SSH workspace
bootstrap, native terminals, updater UI, and native workspace switching. For
runtime-backed work, the clients should line up as follows. Desktop app code is
currently allowed to keep some duplicated implementations while the shared
contract settles; parity here is feature/user-contract parity, not full Desktop
implementation adoption.

- Workspace identity: CLI derives a binding from `cwd`; VS Code derives one
  from the active workspace folder. Both call `/api/workspaces` and scope
  session/chat calls with the returned `workspace_id`. CLI exposes workspace,
  runtime, and chat identity through `/status`; VS Code exposes the same
  underlying state through its runtime panel/topbar model.
- Chat lifecycle: all clients can restore/create/open chats, and CLI/VS Code
  expose list/open/new/rename/pin/archive/fork/variant/retry/edit flows through runtime
  commands or compact UI. Desktop and VS Code both support incremental
  workspace chat-history loading from the runtime, including pinned/recent
  separation and active/open chat affordances.
- Composer: all clients expose mode, model, and MCP tool-server preferences.
  VS Code keeps the compact Desktop composer shape but uses VS Code tokens,
  a topbar with a back button to Recent chats, the active chat title, and a
  small active-chat action menu. It also mirrors Desktop's prompt-history recall
  and installed skills in both slash suggestions and the Tools popover.
  VS Code and CLI share the same runtime context-window/token indicator
  formatting from `cairnly-runtime-bindings/context-indicator`; Desktop keeps its delivered component until
  the staged adoption pass.
- Runtime interrupts: approvals, ask-user-question, elicitations, delegated
  task progress, todos, plans, workspace memory, installed skills, catalog,
  MCP config, and MCP Apps are runtime state and must remain available outside
  Desktop. CLI keeps slash commands for the interactive chat loop: approvals,
  runtime questions, elicitations, composer settings, chat lifecycle, retry,
  edit, auth, cancellation, and status. VS Code approval and runtime-question
  banners preserve Desktop's practical flow, including per-call deny,
  allow-once/workspace approval, multi-question progress, previous/next
  navigation, and answer review before submit. VS Code exposes a compact
  Runtime views menu; todos, plans,
  delegated tasks, memory, installed skills, MCP config, and catalog browse/install open
  persistent VS Code-style side panel tabs backed by shared `react-query`
  hooks, `cairnly-runtime-bindings/sub-agent` stream reduction, and `cairnly-runtime-bindings/catalog`
  shaping. VS Code saves the selected runtime
  panel tab in webview-local state alongside the shared view snapshot, so
  runtime panels survive normal webview refreshes without making Desktop/CLI
  inherit VS Code-specific layout chrome. The VS Code memory panel preserves
  Desktop's project-memory shape with a collapsible index rail for `MEMORY.md`
  and collected memories plus a markdown reader. Active plans also raise a
  compact VS Code composer-adjacent review banner, matching Desktop's plan
  review sheet while routing actions through the shared runtime utility command
  executor. The plan panel also exposes those actions, and plan transcript
  cards focus that persistent panel just like Desktop focuses its dock tool.
- Long-running transcript state such as compaction markers should render as
  neutral chat structure in every client, not as errors. Plan messages should
  render as plan entries/cards in every client, with action controls provided
  by the host UI that supports them.
- Transcript navigation should preserve Desktop's practical affordances without
  cloning Desktop chrome: Desktop and VS Code both expose a slim user-message
  timeline rail for long chats, while CLI keeps the same structure as readable
  transcript prefixes.
