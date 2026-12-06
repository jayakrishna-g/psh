# Desktop code editor improvement plan

Status: initial direction selected; implementation proposed. Inspected on 2026-09-05 at `46e939e129859eee355f7f40e7b9adbb028fe8df`, on `feat/monacco-editor`.

The goal is a dependable code editor inside Cairnly's existing Files workbench: open a project file, navigate its code, edit with language assistance, inspect changes, save safely, and bring selected code into a conversation. Monaco is the recommended editing engine. Cairnly must supply the document lifecycle, project services, and integration with the surrounding workbench.

This document records the editor baseline, implemented phase-1 boundaries, and the remaining language-service plan. Basic editing supports TypeScript/JavaScript, Python, and C/C++; project intelligence for these languages belongs to phase 2. C/C++ is an explicit user requirement.

The selected **phase 1** is Monaco, the existing Python Runtime as the authority for registered-workspace filesystem operations, and a richer Cmd+K command palette. **Phase 2** adds installable language servers for TS/JS, Python, and C/C++. The installation and LSP sections below describe that next phase; they are not phase-1 delivery claims. Extension installation/hosting and a Code-OSS workbench remain separate future decisions.

## 1. Baseline before phase 1 and gaps

The existing [T3 comparison](t3-code-files-side-panel-parity.md) predates several implemented improvements. In particular, its descriptions of a singleton file preview and read-only text editing do not describe this commit. The following baseline comes from the owning code.

| Area | Verified implementation | Improvement needed |
| --- | --- | --- |
| Editing engine | [CodeFileViewer](../../apps/desktop/src/renderer/src/features/files/components/CodeFileViewer.tsx) uses `@pierre/diffs/edit` and Pierre's file renderer, syntax highlighting, wrapping, and Cmd/Ctrl+S. Monaco is absent from Desktop dependencies. | A dedicated editing engine with find/replace, multiple cursors, folding, selection commands, and language-provider integration. |
| File tabs | [Dock actions](../../apps/desktop/src/renderer/src/chat-dock/dock-actions.ts) already open a normalized path as its own persisted `tool-file` tab. [ConversationMiniDock](../../apps/desktop/src/renderer/src/chat-dock/ConversationMiniDock.tsx) supplies file icons, dirty indicators, a shared explorer, and maximize controls. | Persistent document models, per-view cursor/scroll state, preview/pinned tabs, and deliberate support for split file views. `prepareFilesDock` currently brings file tabs back into one group. |
| Saves | [FileSaveCoordinator](../../apps/desktop/src/renderer/src/features/files/lib/file-save-coordinator.ts) tracks pending/saving/saved/conflict/error, serializes saves, and handles edits arriving during a save. [FilePreview](../../apps/desktop/src/renderer/src/features/files/components/WorkspaceFilesPanel.tsx) provides manual Save, Retry, Reload, and Overwrite. | Move the text document lifecycle outside the mounted preview. Add Save All, recovery, lifecycle-wide close handling, and compare/merge when the disk version changes. |
| Filesystem boundary | [FilesystemService](../../apps/desktop/src/main/services/filesystem.ts) owns per-workspace/path write locks and selects [local/SSH providers](../../apps/desktop/src/main/services/filesystem/registry.ts). Writes use expected content revisions and atomic file replacement. | Keep the renderer adapter stable while moving registered-workspace file execution into Python Runtime before enabling the new editor. Preserve revision checks and atomic writes. |
| Navigation | Breadcrumbs, a lazy Git-decorated tree, external editor launch, and an [FZF-backed path index](../../apps/desktop/src/renderer/src/features/chat/hooks/use-workspace-path-index.ts) for composer mentions already exist. [File opening](../../apps/desktop/src/renderer/src/chat-dock/dock-actions.ts) accepts a path without a line/range. | Quick Open, line/range-aware opening, navigation history, symbols, and workspace content search. |
| Commands | The app has a [command registry](../../apps/desktop/src/renderer/src/features/command-palette/lib/default-commands.ts) and [configurable shortcuts](../../apps/desktop/src/renderer/src/features/settings/lib/shortcuts-store.ts). The default palette binding is Cmd/Ctrl+K. | Register editor commands here and resolve focus/shortcut conflicts with chat, terminal, and browser surfaces. |
| Document freshness | The file query disables refetch on window focus; the editor seeds its content once and explicitly remounts on Reload. The filesystem provider contract has no change subscription. | Reload clean documents when changed, retain dirty buffers, detect deletion/rename, and reconcile after reconnect or focus. |
| Text limits | [Preview](../../apps/desktop/src/main/services/filesystem/preview.ts) defaults to 256 KiB; the [write limit](../../apps/desktop/src/main/services/filesystem/revision.ts) is 5 MiB. Text decoding currently uses UTF-8 replacement behavior. | Separate full editable reads from previews; handle unsupported encodings, BOM, line endings, and large files explicitly. Never save a truncated or lossily decoded preview. |
| Language intelligence | No editor LSP integration was found in Desktop, runtime bindings, or Runtime. | Project-aware completion, hover, definitions, references, diagnostics, symbols, formatting, and refactoring. |
| Rich previews and Git | Files also renders Markdown, images, PDF, HTML, presentations, spreadsheets, audio, and video. [GitDiffView](../../apps/desktop/src/renderer/src/features/git/components/GitDiffView.tsx) already uses Pierre. | Keep dedicated viewers and Git review rendering. Add source mode where useful, especially HTML, and connect code editing to existing Git actions. |

The current save checks are valuable, but do not constitute a filesystem transaction with every writer. The Electron mutex covers writes through that facade; an agent or external editor can write outside it. Local code checks the revision before replacement, and SSH checks again before replacement. Neither eliminates every external write race. The plan must retain conflict detection and recoverable versions without claiming stronger guarantees than the filesystem provides.

## 2. What Monaco provides

Monaco separates document models from editor views and supplies editor commands and provider interfaces. Its model URI matters for features such as import resolution. It does not run ordinary VS Code extensions. Those constraints are documented in the [Monaco README](https://github.com/microsoft/monaco-editor).

| Capability | Delivery approach |
| --- | --- |
| Multiple cursors, rectangular selection, line operations, bracket matching, folding, find/replace, undo/redo, indentation guides | Enable and configure Monaco's editor features; test keybindings and accessibility inside Cairnly. |
| Syntax coloring | Load relevant language contributions and map extensions/special filenames to language IDs. |
| Completion, hover, validation, formatting | Depend on a language provider. Monaco's bundled JS/TS, JSON, CSS, and HTML services can provide an initial subset; project correctness requires project files/configuration. |
| Cross-file definitions, references, rename, code actions, Python and C/C++ intelligence | Language servers with access to the actual workspace, build/environment configuration, and unsaved document content. |
| Quick Open, workspace search, tabs, filesystem operations, Git, chat context, recovery | Cairnly features using Monaco APIs where appropriate. |
| Extension marketplace, full debugger, notebook execution | Separate product and architecture work; excluded from this initial program. |

Use Monaco for editable source, retain Pierre for current Git review surfaces, and retain Dockview for the workbench. A full VS Code workbench embedding would require a larger decision about extensions, filesystem services, commands, layout, and compatibility. The current request can be met incrementally within Cairnly's existing shell.

Closing the last workbench tab reveals the same picker used by New tab as the default home screen. Home is an empty-workbench view, with no synthetic tab to recreate on close; saved empty layouts stay empty when restored. Opening an empty side panel or reopening one containing only an unused chooser shows Home without a tab strip. Explicit Add panel and Cmd+T still create chooser tabs in the active workbench group. The side panel now has two independent regions. The workbench contains a nested Dockview grid with a tab strip per editor group. The secondary sidebar is a normal, resizable column outside that grid; Explorer, Search, and Git switch through its icon strip. Splitting, moving, or maximizing workbench groups does not move or resize this sidebar. Git selections open patch tabs in the workbench. The Memory icon opens its navigation without creating or focusing a workbench tab; selecting an index or entry opens the Memory document tab. Closing that tab keeps the navigator available. The Shells navigator groups agent-created Background Shells and user-created Terminals. Selecting an agent shell opens its command, status, and output in the shared Background shells tab; selecting a terminal focuses its existing workbench tab. Sub-agents opens a complete workbench tab without changing the secondary sidebar. The Memory navigator owns its runtime queries and local selection state in the secondary sidebar, and renders document content through a pane-scoped portal only while the Memory tab is open; standalone Memory settings retain their own tree. Clicking an entry or pressing Enter or Space opens its document, including an already-selected entry whose tab was closed. The containing conversation layout owns the chat/side-panel divider and whole-panel expansion, while each chat stores its tool layout, sidebar view, visibility, and preferred width.

### Side-panel surface audit

| Surface | Secondary sidebar | Workbench content |
| --- | --- | --- |
| Files / file tabs | Explorer and workspace Search | Source editor or rich file preview |
| Git | Branch/change list and repository actions | Selected file diff |
| Memory | Memory index and collected entries | Selected memory document |
| Background Tasks | Background Shells group in Shells, sourced from the current chat stream | Selected command, status, and live output |
| Sub-agents | Tab-opening action only | Agent tasks, tool calls, and output |
| Plan | No separate navigator: only the current plan exists | Current plan document |
| Todos | No separate navigator: status sections form the task board | Summary and todo sections |
| Terminal | Terminals group in Shells: tabs across this workbench plus detached user sessions in the same workspace; New terminal action | Terminal, find, restart/stop controls |
| Browser | Address suggestions/history belong to the address input | Page and browser controls |
| SSH connection log | No separate collection in this surface | Log content and refresh |
| MCP app | Navigation belongs to the embedded app | App content and its controls |

Sidebar icons stay right-aligned, with horizontal overflow at narrow widths and keyboard access to every view. The sidebar and content share the desktop's theme tokens, compact headers, focus states, and existing controls. Add panel follows the last tab in each workbench tab strip; whole-panel expansion remains in the secondary sidebar icon strip. The sidebar strip contains Explorer, Search, Git, Memory, Shells, sidebar collapse, and whole-panel expansion. Sub-agents and Add panel actions are removed from this strip. Tab actions preserve sidebar selection and collapse state. Shell navigation uses the existing chat stream store for agent commands and Desktop PTY list/status events for user sessions. It does not merge the two process owners. Reopening an attached terminal reuses its tab; a detached workspace terminal is replayed once. Closing a terminal continues to respect the existing pane/workspace lifetime setting. Every Add panel invocation creates a new chooser, even when another chooser is already open. A tab-strip button targets its own group; the keyboard shortcut targets the active workbench group.

## 3. Target experience

The new-tab Files choice always reveals the Explorer sidebar and stays available when file tabs already exist. It retains the chooser until a file is selected, then replaces that chooser in its own split; it does not create an empty Files tab. The existing Files panel remains the entry point. Opening source creates or activates a file tab. The editor has a compact breadcrumb/command toolbar and a status bar for language, indentation, line endings, cursor position, diagnostics, and save state. The existing right-side explorer remains collapsible. Minimap defaults off in the narrow panel; the existing maximize action makes room for larger editing tasks.

The core workflow should be:

1. Cmd/Ctrl+P opens any workspace file; a `:line` suffix jumps directly to code.
2. Edit with find/replace, multiple cursors, folding, and familiar keyboard commands.
3. Follow a definition, inspect a hover, rename a symbol, or apply a diagnostic fix when that language service is ready.
4. Search project contents and open a match at its exact range.
5. Review unsaved changes against disk or saved changes against Git, then save.
6. Select code and choose Add to chat, Explain, or Request edit; the composer receives the exact selection and its file context for the user to submit.
7. If an agent changes the same file, a clean editor refreshes; a dirty editor retains the user's work and offers comparison/merge.

Keyboard behavior is focus-aware. Editor selection commands cannot trigger composer shortcuts, and Escape dismisses the nearest editor widget before affecting the dock. Keep the existing palette binding and add a familiar Cmd/Ctrl+Shift+P alias after checking conflicts; Cmd/Ctrl+P becomes Quick Open. Expose actions through menus as well as shortcuts.

## 4. Target architecture and ownership

This section includes later language sessions, file events, and recovery. Section 5 lists the narrower implemented filesystem v1 contract.

```mermaid
flowchart TD
    Dock[Existing Files tabs and explorer] --> View[Monaco editor views]
    View --> Docs[Document registry and save sessions]
    Nav[Quick Open, search, diagnostics, chat links] --> Open[Canonical open-file action with range]
    Open --> Dock
    Docs --> Adapter[Workspace file adapter]
    Adapter --> Bindings[Typed runtime bindings]
    Bindings --> Runtime[Python Runtime file API]
    Runtime --> Files[Filesystem on the runtime host]
    View --> Language[Language-provider adapter]
    Language --> Workers[Bundled browser language workers]
    Language --> Runtime
    Runtime --> Servers[Language servers beside the workspace]
```

The same client adapter targets a local Runtime or the workspace's remote Runtime through its existing SSH connection. Electron main retains native UI integration, runtime/SSH lifecycle, and recovery storage. Monaco retains the live working buffer, undo, selection, and view state. Python owns disk I/O, file events, and language-server lifecycle. A missing remote connection never redirects file operations to the local Runtime.

### Target Runtime API contract

Extend the existing FastAPI application and typed runtime bindings. Normal file requests and content streams use authenticated HTTP; file-change notifications and ordered language-session traffic use a workspace-scoped adapter over the existing Socket.IO connection. Keep LSP framing separate from the Socket.IO envelope.

| Operation | Required contract |
| --- | --- |
| List/stat | Registered workspace ID and relative path; bounded directory entries, file kind/size, and capabilities. |
| Read document | Complete text, content revision, byte size, encoding/BOM/EOL, and explicit completeness/editability. |
| Write document | Text, expected disk revision, and mutation ID; saved revision or structured conflict/error. Serialize by canonical file identity and replace atomically. |
| Subscribe to changes | Workspace subscription and generation; changed/deleted paths and revisions where known. Reconnect triggers revalidation when history cannot be replayed. |
| Read media | Authenticated streaming and Range support, initially proxied by Electron's existing `cairnly-file://` protocol. |
| Language session | Open/close session, initialize capabilities, ordered document versions, requests/responses/notifications, cancellation, and bounded errors. |
| Language tools | List compatible catalog entries and installed versions; start installation/update/repair/removal jobs, read/cancel jobs, and select managed or existing executables. Scope requests to the selected Runtime and authenticated owner. |

Resolve roots through Runtime's lightweight registered-workspace store. Opening a file must not initialize a chat agent or MCP workspace. Preserve path/symlink containment and runtime access checks. Agent file tools can later share this service, while watchers cover writes through shell commands and external editors. Keep hashing, directory scans, and subprocess work off the API event loop.

### Document identity and lifecycle

Introduce a renderer document registry, separate from React component state. Use an identity derived from authenticated owner, stable runtime/host authority, workspace ID, and canonical relative path. Do not use chat ID, basename alone, or a temporary tunnel port as document identity. The same workspace file opened in two chat panes shares one document within a renderer; identical relative paths in different workspaces remain separate.

Each document owns its Monaco model, last confirmed disk revision, base content for comparison, current model version, save coordinator, language, encoding/EOL metadata, and recovery status. Each editor view owns its selection, scroll position, and folding state. Split views share content/undo history while retaining separate view state.

Keep live text in the Monaco model. React observes small state changes such as dirty/saving/conflict, rather than receiving the full document on each keystroke. Adapt the existing generic save coordinator for model-version notifications and snapshot-on-save. Its current incrementing change counter is insufficient to recognize that undo has returned to the saved content; establish and test a saved-model baseline.

Closing a view releases its reference. Closing the last view of a dirty document invokes Save/Discard/Cancel. Hiding a tool, switching chats, changing Markdown preview mode, or rearranging Dockview must not destroy the document. Dispose unused clean models with a bounded cache; retain or durably recover dirty models. App/window close, reload, update restart, and workspace removal must use a document lifecycle barrier before disposal.

Follow [Desktop state ownership](../architecture/desktop-state-ownership.md): React Query retains disk snapshots and filesystem results; Zustand retains layout/preferences; the document registry owns unsaved working buffers. Durable recovery snapshots are a new, explicit Electron-main responsibility for Desktop, stored privately in the app data directory and scoped by owner/authority/workspace. Update the ownership document when implementing this exception; do not put source files into layout localStorage or duplicate authoritative filesystem data in Zustand.

### Saves, recovery, and external changes

- Keep manual save as the default. Add Save All; introduce optional autosave only after conflict/recovery behavior passes.
- Serialize saves per canonical document. A save captures a model version; a late acknowledgement must not mark newer edits as saved. Retain the existing `expectedRevision` behavior.
- Record a recovery snapshot and its base revision on a bounded background debounce. Flush on controlled close/reload; acknowledge the small debounce loss window on abrupt process termination. Recovery writes must be atomic and independent of saving to the workspace.
- On restart, compare the recovered base revision with disk. Offer recovery or a three-way comparison using base, recovered content, and current disk content. Never blindly replay a recovered buffer onto disk.
- Add a file-change subscription. Until it is available, revalidate open documents on focus, reconnect, and relevant agent completion with bounded polling for remote active files.
- Clean document plus disk change: update content while retaining a sensible cursor/view position. Dirty document plus disk change: preserve text, mark conflict, and offer Compare/Merge, Reload, or explicit Overwrite. Keep the base snapshot until resolved.
- Detect deletion and renames. A deleted dirty file remains recoverable, with Save As. Rekey tabs, models, subscriptions, and language documents together on rename, including case-only changes and aliases.
- Phase-1 saves compare the expected content hash and recognize a retry whose desired bytes already match disk. A different disk version produces a conflict. Future multi-file mutations need mutation IDs and durable reconnect reconciliation; a restart requires re-reading state before retrying a non-idempotent operation.

### Language service boundary

Start with an isolated language-provider adapter so the view does not depend on a particular LSP library. Evaluate [monaco-languageclient](https://github.com/TypeFox/monaco-languageclient) in the initial integration spike. Its documented [version matrix](https://github.com/TypeFox/monaco-languageclient/blob/main/docs/versions-and-history.md) includes Monaco and VS Code API compatibility packages, so validate the whole dependency set and bundle size before locking it. Use one editor API implementation; avoid accidentally shipping two incompatible Monaco instances.

For project intelligence, run language servers on the machine holding the workspace: local Runtime for local files, remote Runtime for SSH files. Start with one server session per editor client/workspace/provider configuration, shared by its open documents. C and C++ share a clangd session for a build configuration rather than creating independent servers by file extension. Different clients with independent unsaved buffers must not share a server document state blindly.

Use asynchronous subprocess management in Python to speak JSON-RPC/LSP over each server's stdio, with proper framing, separate stderr logs, bounded queues, and termination of the process tree on disposal. TypeScript Language Server and Pyright require a compatible Node runtime; Ruff and clangd supply native executables. The API remains Python-based. No VS Code extension host is required. Send unsaved document updates to language sessions without writing those updates to disk; normal typing never waits for a network response.

The bridge must implement initialization/capability negotiation, document open/change/save/close, ordered document versions, cancellation, diagnostics, timeouts, and process cleanup. Reconnect creates a new session generation and resends current open-buffer snapshots; discard stale responses from the previous generation. URI conversion maps stable editor resource identities to native server file URIs, including remote paths and platform case rules. Dependency definitions outside the project use explicit read-only resource access.

Use existing runtime authentication and endpoint selection. The current transport is chat-shaped [Socket.IO](../../packages/runtime-bindings/src/streaming-core/socket.ts); it is not a raw WebSocket JSON-RPC endpoint. Add a workspace/session transport adapter with typed LSP envelopes and a compatible reader/writer, validated in the spike. Keep editor traffic independent of chat turn events. Do not point `vscode-ws-jsonrpc` at the Socket.IO URL and assume protocol compatibility.

Proposed first providers:

| Language | Initial editor | Project service |
| --- | --- | --- |
| JS/TS/JSX/TSX | Monaco language contribution and limited built-in assistance | [TypeScript Language Server](https://github.com/typescript-language-server/typescript-language-server), with the workspace TypeScript version, tsconfig/jsconfig, project references, and dependency resolution. |
| Python | Syntax coloring and normal editor commands | [Pyright](https://github.com/microsoft/pyright), configured for the selected interpreter/virtual environment and project settings; [Ruff](https://docs.astral.sh/ruff/editors/) for formatting/lint fixes if adopted. |
| C/C++ and headers | Monaco C/C++ syntax coloring and normal editor commands | [clangd](https://clangd.llvm.org/installation), using the selected compilation database, compiler flags, headers, and toolchain on the Runtime host. |
| JSON/HTML/CSS | Bundled language workers | Schemas/configuration as needed; avoid duplicate providers and duplicate diagnostics. |
| Markdown/YAML/TOML/shell/other source | Syntax coloring, snippets, search, editing | Add targeted providers according to actual usage after the initial language families. |

Disable overlapping built-in semantic providers when an external server owns a language. Expose starting/ready/unavailable status and capability-dependent actions. Missing language tooling should leave basic editing usable. Offer installation through the Runtime-owned manager below; opening a file alone does not trigger a download by default. Formatting and code actions execute through a bounded tool policy and return versioned edits.

### Installable language servers

Add a Language Servers page under Editor settings with an explicit Runtime selector. Each row shows the language, server, managed/detected source, installed version, available update, and health. The initial catalog offers TypeScript Language Server plus its compatible TypeScript fallback, Pyright, clangd, and optional Ruff. Basic syntax coloring and editing stay bundled and work without server installation.

The first-open affordance is a small action such as "Install C/C++ language support on <host>" with Install and Not now. Show installation progress in the same surface and settings. Remember dismissal. An optional user-enabled preference can allow automatic installation of recommended servers for that Runtime; it is off by default. No install is required during onboarding or before a file can open.

#### Ownership and placement

Python Runtime owns installation jobs, download/extraction, inventory, version selection, executable validation, and process activation. Electron renders status and calls typed APIs. A remote workspace's installation executes on the remote Runtime; the machine displaying Electron is not an implicit destination. If the remote host cannot download directly, a future transfer adapter may stage the same verified artifact through Desktop, but remote Runtime remains the installer and authority.

Install managed artifacts in a dedicated language-tools directory derived from Runtime's configured user data root, organized by tool, immutable version, and platform/architecture. Resolve this through the existing Runtime path helpers rather than hard-coding a home directory. Workspaces on the same Runtime/owner reuse installations; workspace settings choose activation and project configuration. Keep language tools separate from project node_modules, Python virtual environments, OS package directories, and the packaged Runtime interpreter.

The existing TypeScript [managed-tool installer](../../packages/runtime-bindings/src/node-runtime/toolchain/install-orchestrator.ts) supplies useful patterns for manifests, progress, locking, and staged installs. It is not a Python service and cannot simply be imported into Runtime. Implement the manager in Python, reusing compatible managed prerequisites and shared artifact descriptors where feasible without giving two installers ownership of the same inventory. Existing Runtime [skill installation](../../apps/runtime/local_runtime/skills/http_router.py) also demonstrates API-owned installation; language tools need a separate inventory and lifecycle.

#### Distribution and dependencies

Start with a small curated manifest shipped with Runtime. Each server descriptor declares an ID, languages, compatible versions, OS/architecture/libc targets, artifact source and integrity, dependency versions, executable/argv, and validation probe. Updates use a compatible newer manifest from a configured trusted catalog source; first install must not depend on building a new hosted marketplace. Requests choose known IDs/versions, not arbitrary package names or shell commands.

For Node-based servers, use pinned package trees prepared from locked dependencies and a compatible managed Node executable. Reuse an existing managed Node version if compatible; otherwise install an isolated language-tool prerequisite without changing the system Node version. The managed TypeScript version is a fallback; preserve support for compatible project TypeScript versions. Native clangd/Ruff artifacts include required runtime resources and declare supported targets. Unsupported platforms offer a configured executable or a clear unavailable state, rather than claiming a universal binary.

Support Use existing for a user-selected executable on the selected host. Validate it with a bounded version/LSP handshake and show its source. Use explicit precedence: workspace selection, Runtime selection, then recommended managed version. Detected installations are candidates, not permission to change system packages. Cairnly only updates/removes artifacts it owns. Installing Pyright does not create the project's Python environment; installing clangd does not install the project's compiler, SDK, or generate its compilation database. The upstream tools have their own installation formats: [Pyright package](https://github.com/microsoft/pyright/blob/main/packages/pyright/package.json), [TypeScript Language Server package](https://github.com/typescript-language-server/typescript-language-server/blob/master/package.json), [clangd releases](https://clangd.llvm.org/installation), and [Ruff installation](https://docs.astral.sh/ruff/installation/).

#### Installation and update lifecycle

The UI exposes Install, Update, Repair, Uninstall, Use existing, and workspace Enable/Disable as appropriate. Keep installation state (not installed, installing, installed, failed, unsupported), session state (stopped, starting, ready, failed), and project state (configured, indexing, configuration needed) separate. A successful download is not proof that project intelligence is ready.

An install returns a job ID and publishes bounded progress: resolve, download, verify, extract, validate, activate. Persist enough job state to reconcile after reconnect/restart. Coalesce concurrent requests and lock by tool/version/target across Runtime processes sharing an install root. Cancellation or interruption cleans staged data; it never changes the currently active version. Verify artifact integrity and archive containment before activation. Use immutable version directories and an atomic inventory update only after executable/LSP validation succeeds.

Updates are explicit by default. Install beside the previous version, then switch eligible sessions by snapshotting their unsaved document state and rebuilding the language session. Retain the prior known-good version for rollback. Active sessions reference their concrete version so cleanup cannot remove an executable still in use; Windows replacement constraints are covered by the same immutable-directory design. Uninstall disables/reconciles affected sessions, preserves editor buffers, and removes only owned artifacts after their users release them. Shared prerequisites remain while another tool uses them. Repair validates and reinstalls a damaged version without erasing project settings.

Offline opening still provides the editor and any previously installed server. An interrupted remote connection reconnects to the installation job/status rather than silently retrying installation on the local machine. Store bounded logs and actionable failure codes for unsupported target, download failure, integrity failure, insufficient disk space, invalid executable, dependency mismatch, and project configuration errors.

The installation slice must prove install/use/update/rollback/uninstall, custom executable selection, duplicate requests, cancellation, partial download, interrupted extraction, restart/reconnect, and active unsaved documents. Include local and SSH targets with different architectures and an offline/cached-artifact path. Do not require any new system-wide package installation as part of the normal flow.

### C/C++ project support

Use clangd through the same Python-managed LSP bridge. The initial feature set includes completion, diagnostics, hover, definitions/declarations, references, symbols, rename, and formatting. Its [feature documentation](https://clangd.llvm.org/features) also covers richer capabilities; expose supported code actions through the shared version-checked edit pipeline. Respect project formatting configuration and add source/header switching through a focused clangd adapter where supported.

Accurate analysis requires the project's compiler configuration: include directories, macros, C/C++ language standard, target, and system headers. clangd obtains this through compile commands and can infer commands for headers. Missing flags can produce misleading errors. Use the project's compile_commands.json as the primary source rather than guessing a universal set of flags. [Compile-command documentation](https://clangd.llvm.org/design/compile-commands).

Discover the build configuration and let the user select a compilation-database directory when it is outside normal discovery paths or multiple builds exist. Respect .clangd settings and explicit simple-project fallback flags. Show a configuration-needed/degraded state when no reliable configuration is available. A build-system-specific compilation-database generation action must be explicit; opening a source file does not run a build. Keep generated headers, SDKs, dependencies, and compilation paths on the same host as clangd. [clangd configuration](https://clangd.llvm.org/config).

Provision a pinned clangd binary for each supported Runtime platform or use a configured compatible installation. Include compiler/SDK discovery and resource headers in verification; a working clangd executable alone is insufficient. Restrict compiler queries to explicitly configured toolchain paths because query-driver executes a compiler to discover includes. Bound indexing concurrency and expose indexing status. A build-configuration change must refresh the session/index without dropping unsaved models. Validate C and C++ separately, including ambiguous .h files, rather than treating C as C++ by default.

## 5. Delivery sequence

### Phase 1: Monaco, Runtime file operations, command palette

Implemented boundaries on `feat/monacco-editor`:

- [Runtime filesystem service](../../apps/runtime/local_runtime/filesystem/service.py) and [HTTP router](../../apps/runtime/local_runtime/filesystem/http_router.py) resolve a registered workspace through WorkspaceStore. They do not initialize a chat or MCP workspace. Routes inherit Runtime transport authentication.
- [Shared client and contracts](../../packages/runtime-bindings/src/workspace/filesystem.ts) use the existing Runtime auth, identity, and error transport. Paths are relative to the workspace. Raw content requests support bounded binary saves and byte ranges.
- [Desktop Runtime provider](../../apps/desktop/src/main/services/filesystem/runtime.ts) resolves the current workspace session for each operation. Both local and SSH registered workspaces use this provider. Native pickers retain their existing local/SSH providers; launch/reveal metadata remains native. Disconnection never switches to another host's filesystem.
- [CodeFileViewer](../../apps/desktop/src/renderer/src/features/files/components/CodeFileViewer.tsx) lazy-loads locally bundled Monaco and its workers. Pierre remains the Git review renderer. Rich document/media viewers remain available.
- [Editor documents](../../apps/desktop/src/renderer/src/features/files/lib/editor-document.ts) share a model and save coordinator by workspace/path. Their logical URI does not contain an ephemeral tunnel port. Views own cursor/layout; documents own text, undo, and revision state. Undo to saved text clears the dirty state. Dirty documents survive view remounts in memory.
- [CommandPalette](../../apps/desktop/src/renderer/src/features/command-palette/components/CommandPalette.tsx) uses the existing Command/Dialog components for keyboard navigation, groups, contextual editor actions, recent commands, and fuzzy file search. Cmd+K opens Quick Access, Cmd+P opens files, and Cmd+Shift+P opens commands (Ctrl on non-Mac default bindings). Prefixes `>`, `/`, and `:` select commands, files, and line/column navigation. `path:line:column` navigates into an opened file.

Filesystem v1 endpoints under `/api/workspaces/{workspace_id}/filesystem`:

| Endpoint | Contract |
| --- | --- |
| `GET /capabilities` | Version, write limit, revision algorithm, range support. |
| `GET /children` | Bounded directory listing, hidden/directory filters. |
| `GET /index` | Bounded Git-aware path index; filesystem fallback. |
| `GET /preview` | Text/Markdown plus content revision, or rich preview classification. |
| `GET /resolve` | Validated host path for native launch/reveal. |
| `POST /directories` | Create a child directory within the workspace. |
| `GET /content` | Stream file bytes, including single HTTP ranges. |
| `PUT /content` | Raw text/binary bytes with `X-Cairnly-File-Revision`; return saved or conflict. |

Text previews retain the 256 KiB default limit and 5 MiB maximum write limit. Invalid UTF-8 is treated as binary to prevent lossy saves. Basic C/C++ and Python editing includes syntax and normal editor commands. Project diagnostics/completion require phase 2.

Rendered browser checks verified typing, undo to clean state, Replace and save to disk, folding, Cmd+K from Monaco, Go to Line, Escape focus restoration, and Quick Open at a requested line/column against the production filesystem router. An isolated Electron window verified JSON parsing and TypeScript syntax diagnostics in actual bundled workers using `loadFile` (`file://`). These development checks used a temporary harness that is not maintained in the repository. They provide component/integration evidence, not a full authenticated chat-shell or real SSH end-to-end run.

All 67 focused checks pass: 14 Runtime route cases, 42 Desktop filesystem/document/save/transport cases, and 11 file-wiring checks. Coverage includes Runtime filesystem routes, shared document/save coordination, native picker filesystem behavior, updated file wiring, and Runtime transport routing/auth/binary/range/cancellation behavior. The desktop production build includes all worker assets. Repository-wide TypeScript checking reports the same 22 unique diagnostics in the working tree and an unchanged HEAD archive using the same dependencies and generated inputs, with no added diagnostics.

Deployment requires Desktop and its owning Runtime to include filesystem v1 together. Older or disconnected Runtimes fail visibly and do not fall back to local files. The non-Git index fallback skips common generated directories but does not currently implement nested `.gitignore` rules. Dirty text is retained in memory across view remounts; durable recovery and full application/workspace shutdown barriers remain later work. Static path and symlink containment is tested; hostile concurrent ancestor-directory replacement is not a supported filesystem sandbox guarantee. Native Windows/Linux and real SSH verification remain release checks.

### Phase 2: installable language services

The detailed [Cairnly-managed language services plan](cairnly-managed-lsp-plan.md) defines
the implementation slices, current OpenCode source comparison, mixed-language
session ownership, protocol/installation contracts, and acceptance gates. It
refines this phase's design; it does not mark Phase 2 as implemented.

Runtime installs, launches, and supervises language servers on the host containing the project. Follow the host-scoped installation/lifecycle design in section 4. Add TS/JS, Pyright (optionally Ruff), and clangd; preserve user-selected existing installations. Installing Python analysis does not create a project environment. Installing clangd does not install a compiler/SDK or generate a compilation database.

Attach providers to shared documents rather than views. Synchronize unsaved versions, map logical document URIs to Runtime file URIs, negotiate capabilities/position encodings, cancel stale work, and restart sessions by resending current buffers. Add diagnostics, navigation, hover, completion, formatting, and reviewed multi-file changes. Basic editing must work when servers are absent or disconnected.

### Later workbench improvements

Add durable draft recovery and full application/workspace close barriers, watcher-driven external-change UX, content search, navigation history, split views, expanded file management, and Git/chat integration as independently verified slices. Keep backend state in Runtime and renderer state limited to views and working drafts. VS Code extension hosting requires a separate extension API/host compatibility decision.

## 6. Verification requirements

- Exercise real typing, undo/redo, find/replace, folding, save, and Quick Open in Electron; source-pattern tests alone do not prove those behaviors.
- Verify bundled workers using Electron's packaged `loadFile` mode, offline from CDNs. Preserve the existing security boundary and CSP.
- Test authentication, unknown workspaces, traversal/symlink containment, concurrent saves, external-write conflicts, UTF-8/BOM/CRLF preservation, size limits, rich media, and range cancellation.
- Test separate local and remote endpoint routing, endpoint changes, and disconnection without fallback. Do not claim real SSH or native Windows verification from a simulated transport.
- Keep focused passing checks separate from pre-existing repository-wide typecheck failures.
- Record remaining limitations and the exact scope of any fixture-based UI verification.
