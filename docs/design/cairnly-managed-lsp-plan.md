# Cairnly-managed language services

Status: proposed implementation plan; no LSP implementation is delivered by this document.
Researched 2026-09-07 against Cairnly HEAD `46e939e12` plus the current editor working tree.
This is the detailed Phase 2 plan for the [Desktop code editor plan](desktop-code-editor-plan.md).

## 1. Outcome and scope

Make the Files workbench a project-aware editor for Python, TypeScript/JavaScript,
and C/C++. Users can install language support on the Runtime that owns their
workspace, then use Cmd/Ctrl+click, definitions, references, hover, completion,
diagnostics, symbols, formatting, and reviewed rename/code-action edits.

The Python Runtime owns language-server installation, project discovery, process
supervision, protocol sessions, and host-local indexes. Monaco owns interaction
and live document buffers. Electron main resolves workspace authority and carries
authenticated traffic. A workspace can contain several languages and independent
project configurations.

Basic editing stays available without language support. An installed, enabled
provider starts on demand. First use offers Install or Use existing; downloads
require that choice or a previously enabled automatic-install preference.

The first release does not require VS Code, a VS Code extension host, hosted
indexing, SCIP, a vector database, or a new marketplace service. Cross-language
relationships through HTTP, FFI, generated bindings, or templates require later
specialized providers. Optional agent access is a separate delivery slice.

## 2. What OpenCode does, and what we should adopt

The source comparison uses `anomalyco/opencode` at
[`ecbc6ccac85b3e8087b6445e584318419b9e2b34`](https://github.com/anomalyco/opencode/commit/ecbc6ccac85b3e8087b6445e584318419b9e2b34)
(the `dev` commit fetched on 2026-09-07). This is the established
`packages/opencode` implementation. Its current [LSP docs](https://opencode.ai/docs/lsp/)
say LSP is disabled until enabled. The separate [V2 docs](https://opencode.ai/v2/docs/lsp)
say V2 accepts configuration but has no LSP runtime yet. Do not present the two
implementations as equivalent. This comparison is source inspection, not an
OpenCode execution benchmark.

| Verified OpenCode behavior | Evidence | Cairnly decision |
| --- | --- | --- |
| Provider descriptors contain language extensions, root detection, and spawning. Root detection walks upward within an instance boundary. | [Server registry][oc-server] | Adopt a provider registry, with project configuration and host identity explicit. |
| File access selects matching providers. Clients are reused by root and server ID; concurrent starts share an in-flight promise. Failed starts enter an instance-local broken set. | [Session selection][oc-lsp] | Adopt lazy startup and start deduplication. Add configuration/client isolation, bounded retry, and an explicit Retry action. |
| TypeScript resolves the workspace TypeScript server. Pyright searches for an executable and a Python environment. clangd searches PATH/cache before downloading a release. | [Provider implementations][oc-server] | Reuse project-aware discovery. Separate managed installation from startup and expose the selected environment. |
| clangd uses background indexing and clang-tidy. Its download path resolves a latest release into the shared tool directory. | [clangd adapter][oc-clangd] | Keep background indexing. Use catalog-pinned artifacts, explicit updates, atomic activation, and per-configuration caches. |
| The client uses stdio JSON-RPC, negotiates capabilities, and tracks push/pull diagnostics with bounded waits. | [Protocol client][oc-client] | Adopt protocol negotiation and bounded diagnostics work. Add editor cancellation, progress, and document-version handling. |
| `notify.open` reads text from disk and emits an open or a full-document replacement change, depending on whether the file was previously opened. | [Document synchronization][oc-sync] | Use Monaco's unsaved buffer as the source for editor sessions. Disk refresh belongs to saved-file/agent sessions. |
| The LSP tool exposes definitions, references, hover, symbols, implementation, and call hierarchy. Write/edit tools collect diagnostics after changing files. | [Agent tool][oc-tool], [write feedback][oc-write], [edit feedback][oc-edit] | Reuse the service for optional agent queries later, with explicit document-source and freshness metadata. |

OpenCode's agent-oriented integration is a useful foundation pattern. It does
not establish correct behavior for our live editor, multiple independent clients,
or interrupted remote installations. Those are explicit Cairnly acceptance gates.

## 3. Existing Cairnly integration points

Verified against owning code, rather than relying only on earlier design notes:

| Existing owner | Reuse or required extension |
| --- | --- |
| [EditorDocument](../../apps/desktop/src/renderer/src/features/files/lib/editor-document.ts) | Shared models, stable workspace/path URIs, dirty state, and undo. Attach LSP lifecycle here, not to each Dockview tab. |
| [Monaco loader](../../apps/desktop/src/renderer/src/features/files/lib/monaco-loader.ts) | Bundled workers and Monaco 0.56. Add capability providers while avoiding duplicate semantic providers. |
| [File navigation](../../apps/desktop/src/renderer/src/chat-dock/dock-actions.ts) | Existing line/column opening; extend to complete ranges, multiple targets, and navigation history. |
| [Electron Runtime filesystem provider](../../apps/desktop/src/main/services/filesystem/runtime.ts) | Reuse host resolution and disconnected-workspace behavior. Never redirect SSH operations to local files. |
| [Runtime bindings](../../packages/runtime-bindings/src/workspace/filesystem.ts) | Follow typed, workspace-scoped API and Runtime authentication conventions. |
| [Runtime application](../../apps/runtime/local_runtime/main.py) | Register the service, authenticated routes, independent socket handlers, and bounded shutdown. |
| [Workspace lifecycle](../../apps/runtime/local_runtime/workspace/http_router.py) | Dispose sessions on workspace disposal/removal even when no chat Workspace object was created. |
| [Config watcher](../../apps/runtime/local_runtime/workspace/watch.py) | Reuse watchfiles lifecycle techniques. This existing watcher covers agent configuration; it is not a complete source/dependency watcher. |

No existing LSP transport or provider installation manager was found in these
owners. The old [OpenCode parity tracker](../../apps/runtime/docs/opencode-parity.md)
must point here instead of depending on a hypothetical agent-framework extension.

## 4. Architecture and ownership

```mermaid
flowchart TD
    UI[Monaco providers and shared documents] <--> MAIN[Electron language-service connection]
    MAIN <--> BIND[Runtime bindings: workspace language channel]
    BIND <--> MANAGER[Python LanguageServiceManager]
    CONFIG[Project discovery and provider selection] --> MANAGER
    INSTALL[Host-owned tool inventory and install jobs] --> MANAGER
    MANAGER <--> PY[Pyright sessions]
    MANAGER <--> TS[TypeScript sessions]
    MANAGER <--> CPP[clangd sessions]
    AGENT[Optional agent adapter: later slice] -.-> MANAGER
```

Implement this as a Runtime subsystem with child processes, not separately
deployed network services. It must initialize without a chat, MCP session,
LLM connection, or hosted-service request.

| State | Authority |
| --- | --- |
| Unsaved text, document versions, undo | Renderer shared document registry; Runtime holds only the corresponding session copy |
| Endpoint selection and authenticated client binding | Electron main; tied to the sender window and owning Runtime |
| Installation inventory, project overrides, install jobs | Runtime data root, scoped to the existing user/variant owner |
| Running sessions, queues, leases, diagnostics | Runtime process memory; generations invalidate stale clients |
| Semantic analysis and index data | The relevant language server; isolate caches where its configuration permits |
| Installation/health UI | React Query over Runtime results |
| Panel preferences, references-panel layout | Renderer UI state following [state ownership](../architecture/desktop-state-ownership.md) |

Do not persist source buffers in layout state or write unsaved text to disk just
to obtain diagnostics. Durable draft recovery remains a separate editor feature.

### Project and session identity

Discover candidates on demand from an opened file; cache discovery and invalidate
on relevant configuration changes. Explicit project selection wins over discovery.
Keep discovery inside the registered workspace unless an additional root was
explicitly registered. A build database may be selected outside the source root;
that does not grant arbitrary write access outside the workspace.

The logical session key is:

`Runtime authority + workspace/checkout + project group + provider/version + configuration fingerprint + editor client`

The fingerprint includes selected environment/toolchain, roots, effective options,
and initialization settings. Use structured fields or a canonical hash, not string
concatenation. Server restart adds a generation; tunnel port changes do not change
workspace identity. Session IDs are opaque and bound to the authenticated client.
Editor model/cache keys must include stable Runtime authority wherever workspace
IDs alone could collide; audit the existing workspace/path registry in slice S1.

Tabs in one editor client share documents and sessions. Independent windows or
clients get independent unsaved overlays. Server binaries can be shared across
clients; sharing a running document model requires identical ownership semantics.
C and C++ use the same clangd session for a build configuration. Different Git
worktrees and incompatible build configurations do not share mutable sessions.

The provider resolves project groups rather than launching a process for every
manifest. TypeScript project references/package workspaces should remain coherent;
separate Python environments can require separate sessions. Honor multi-root
support only when the selected server and configuration support it. Workspace
symbol queries fan out to relevant active sessions and identify partial coverage.
They must not start every possible language server merely to open the palette.

### Provider ownership and first catalog

| Provider | Roots/configuration | Initial capabilities |
| --- | --- | --- |
| Pyright | pyproject/pyright configuration, selected interpreter, environment and import paths | Definitions, references, hover, completion, diagnostics, symbols, rename |
| TypeScript Language Server | tsconfig/jsconfig, project references, package workspace, compatible project TypeScript with a managed fallback | Navigation, completion, diagnostics, symbols, rename, formatting/code actions |
| clangd | compile_commands.json or selected build directory, .clangd, toolchain, generated headers | C and C++ navigation, completion, diagnostics, symbols, formatting/rename; source/header switching where supported |
| Ruff, optional follow-up | Python project configuration | Formatting and lint fixes; Pyright retains semantic navigation |

Provider entries declare selectors, root resolver, executable resolver,
initialization/configuration adapter, supported operations, capabilities to own,
and artifact targets. A descriptor says what to launch; an install job acquires it.
The server handshake remains authoritative about actual capabilities.

Select one primary provider for each document/capability. Distinct diagnostic
sources can coexist, with source labels and deduplication. A framework provider
owns embedded-language mapping; do not route pieces of Vue/HTML/JSX using filename
extension matching alone. Add such providers after the first three families.

Python configuration must handle separate environments in one repo. clangd must
report configuration-needed when compiler flags/headers cannot be resolved.
Installing analysis tools does not create virtual environments, install SDKs, or
run a build. Provide an explicit build-database selection action. Compiler probing
and project/plugin execution require the applicable workspace/tool authorization.
See [Pyright configuration](https://github.com/microsoft/pyright/blob/main/docs/configuration.md)
and [clangd compile commands](https://clangd.llvm.org/design/compile-commands).

## 5. Managed installation and settings

Ship a small trusted provider catalog with Runtime; no hosted marketplace dependency.
Catalog entries specify exact versions, OS/architecture, source, digest, executable,
prerequisites, redistribution notices, and compatibility constraints. Lock the
actual versions after the compatibility spike, rather than guessing them here.

Store immutable artifacts under a proposed `data_dir()/language-tools/` subtree:

```text
language-tools/
  inventory.json
  settings.json
  jobs/
  staging/
  installs/<provider>/<version>/<target>/<digest>/
  caches/<workspace>/<project>/<provider>/<configuration>/
```

Use the existing Runtime data-root resolver. Inventory writes are atomic and
locked across daemons sharing that root. Jobs persist enough state to reconcile
after restart; transient process IDs and health are not durable authority.

Installation is a separate state machine:

`requested -> resolving -> downloading -> verifying -> extracting -> validating -> activating -> installed`

Failure/cancellation leaves the previous version usable. Downloads stream with
size limits; validate checksums and archive containment before activation. A
version probe and bounded LSP handshake validate the executable. Concurrent
requests for the same artifact join one job. Offline sessions can use installed
versions. Updates install beside the active version; sessions switch by reopening
their current buffers. Rollback selects the previous verified installation.
Uninstall stops affected sessions and removes only owned, unreferenced artifacts.

For Node-based servers, install a locked dependency tree plus compatible managed
Node where necessary. Reuse existing managed prerequisites only after checking
their compatibility and lifetime. Avoid changing system Node/Python, global npm
packages, or the repository's package manifests. Native distributions must include
required resource files. Unsupported targets offer Use existing with a clear
status; they must not silently download another architecture's binary.

Settings live at two levels: Runtime preferences/approved executable selections,
and a proposed versioned `.cairnly/lsp.json` for portable project choices. Precedence
is explicit user override, project selection, then catalog default. Repository
configuration can select known providers and relative roots; it does not by
itself authorize arbitrary commands, downloads, or compiler execution. Custom
executables are a user-selected, host-scoped setting with arguments passed as an
array. Strip Runtime credentials from child environments while preserving the
explicit toolchain environment the provider needs.

Editor settings expose a Runtime selector, provider source/version, Install,
Update, Repair, Uninstall, Use existing, Enable/Disable, and Retry as applicable.
Keep these state axes separate:

- Installation: absent, installing, installed, failed, unsupported.
- Session: stopped, starting, ready, restarting, failed, disconnected.
- Project: configured, indexing where progress is available, configuration needed.

Do not imply complete indexing from a successful handshake. Show provider/project
context in errors, and bounded local logs without source text or credentials.

## 6. Protocol, transport, and recovery

### Runtime is the LSP client

Runtime launches subprocesses with asyncio and exchanges framed JSON-RPC on stdio.
Keep stderr separate and drained. Use standard protocol types such as
[lsprotocol](https://github.com/microsoft/lsprotocol); these supply types, not a
complete process supervisor or transport. The implementation spike selects and
tests the framing/client layer. Do not depend on a Pydantic AI LSP extension.

Support initialization, server capabilities, configuration/workspace-folder
requests, open/change/save/close, cancellation, progress, diagnostics, and bounded
shutdown/exit. Advertise only implemented client capabilities. Handle both static
and dynamic registrations needed by the chosen servers; unsupported operations
receive a protocol-appropriate response instead of being acknowledged as supported.

Negotiate position encoding. Convert Monaco's UTF-16, one-based positions at a
single boundary to the server's negotiated encoding and zero-based positions;
test emoji, surrogate pairs, CRLF, and multiline edits. Respect full/incremental
sync and server save options. Runtime initialization uses the client Runtime PID,
not the language-server child PID.

### Desktop-to-Runtime channel

Add typed HTTP management routes and a dedicated workspace language channel over
the existing authenticated Socket.IO infrastructure. Do not put LSP messages in
chat turns or share a chat join lifecycle. Socket.IO is not a raw WebSocket LSP
transport, and `vscode-ws-jsonrpc` cannot be pointed at its URL unchanged.

Proposed management routes:

| Route family | Purpose |
| --- | --- |
| `/api/language-tools/catalog`, `/installations`, `/jobs/{id}` | Catalog, host inventory, install/update/remove jobs and reconciliation |
| `/api/workspaces/{id}/language-services/projects` | Discovered project groups and effective configuration |
| `/api/workspaces/{id}/language-services/sessions` | Create/list/close/restart owned sessions and inspect capabilities |
| `/api/workspaces/{id}/language-services/resources/{resourceId}` | Bounded read-only access to approved dependency targets |

Requests to install or mutate configuration use POST/PUT/DELETE as appropriate;
all routes use existing Runtime auth/error/version conventions. Session creation
is idempotent for a caller's session key. A plain inventory read never launches a
server, installs a tool, or initiates an SSH connection.

The language channel carries typed document events, requests/results, diagnostics,
and progress. Each envelope contains protocol version, session ID, generation,
sequence/request ID, and document version where relevant. Runtime binds the
session to the authenticated connection; caller-provided client IDs alone are
not authorization. Electron main binds renderer traffic to its sender and cleans
subscriptions up on window destruction. Only supported LSP operations are exposed;
there is no arbitrary shell-command or arbitrary server-command relay.

### Ordering and reconnect

1. Renderer sends the current unsaved snapshot when attaching a document.
2. Changes advance monotonically; a request declares the document version it needs.
3. Runtime processes preceding changes before issuing that request to the server.
4. Cancel superseded requests. Results from older generations or document versions
   are discarded, rather than moving the cursor or applying an obsolete edit.
5. On disconnect, keep editing locally and mark language results unavailable.
   Reconnect revalidates authority, establishes a new generation, and resends all
   current open snapshots. Do not replay uncertain edits or requests blindly.
6. A bounded disconnect lease keeps short reconnects economical; expired leases
   release processes. Explicit close, workspace removal, and Runtime shutdown
   always dispose owned sessions. Shut down gracefully, then terminate the process
   tree within a deadline, including Windows child-process cleanup.

Bound queues, frame sizes, diagnostics, and result counts. Queue overflow triggers
an explicit resynchronization state, never silent loss of document changes.
Interactive requests get priority over workspace scans. Initially limit concurrent
cold starts/indexing and idle sessions with configurable budgets; set concrete
defaults from S0 measurements. Dirty buffers stay in the renderer even if an idle
language session is reclaimed. A broken server cannot block typing or chat.

Diagnostics are keyed by authority, project, provider, generation, and document.
Versioned stale diagnostics are rejected. For servers omitting diagnostic versions,
label results as provisional after edits, debounce refresh, and avoid claiming an
exact revision match. Empty reports clear that provider's markers; one provider
must not erase another's results. Pull diagnostics need cancellation, result IDs,
and bounded related-document handling.

### Resource and edit boundaries

Normalize and validate returned URIs, including LocationLink, related diagnostics,
and WorkspaceEdit targets. A server-returned path is data, not permission. Workspace
targets use existing Runtime filesystem APIs. Dependency definitions outside the
root require a Runtime-issued read-only resource ID constrained to approved
dependency/toolchain roots. Reject arbitrary schemes and preserve remote authority.

Navigation is read-only. Formatting and rename return a previewable edit set.
Validate every open-buffer version and every unopened-file revision before
applying. Apply open-document changes through Monaco's edit/undo APIs. Unopened
files require a Runtime edit transaction with mutation ID, staged writes, a
recovery journal, and explicit partial-failure reconciliation. Do not advertise
multi-file atomicity using the existing single-file save API. Reject unsupported
file operations until create/rename/delete handling has equivalent guarantees.
Server-requested `workspace/applyEdit` goes through this same review path.

## 7. Monaco adapter and user flows

Keep a Cairnly `LanguageProvider` interface between Monaco and Runtime so library
choices do not become document ownership decisions. The initial baseline is thin
Monaco provider adapters with Runtime owning the LSP session.

S0 also evaluates `monaco-languageclient`. Its [compatibility table](https://github.com/TypeFox/monaco-languageclient/blob/main/docs/versions-and-history.md),
checked on 2026-09-07, pairs Monaco 0.56.0 with `11.0.0-next.3` marked unreleased;
the listed stable 10.7.0 uses Monaco 0.55.1. This is a real dependency gate, not a
drop-in installation assumption. Adopt it only if the spike demonstrates one
Monaco instance, compatible document ownership, bundled workers, acceptable bundle
cost, and the existing Electron `loadFile` CSP. Otherwise retain the thin adapter;
do not downgrade or replace the editor incidentally.

Attach document lifecycle once per shared EditorDocument. Register/dispose
definition, reference, hover, completion, symbol, and diagnostic providers by
capability. Disable overlapping built-in semantic providers when the external
provider owns a language; retain syntax highlighting and basic editing.

User-visible flows:

- First Python/C/C++/TS file: edit immediately; show language status and an install
  or existing-tool action if support is missing. Installation shows the target host.
- Cmd/Ctrl+click or F12: open the target range in the existing Files dock; multiple
  targets open a chooser. References group locations by file with previews.
- Dependency definition: open a clearly read-only tab on the correct Runtime.
- Missing environment/build config: show a concrete configuration action rather
  than an apparently successful installation with unexplained diagnostics.
- Retry/update/reconnect: preserve text, undo, cursor, selection, and dirty status.
- Formatting/rename: preview affected files; stale input requires recomputation.

## 8. Delivery slices and acceptance gates

Slices are independently reviewable and must prove real user behavior. These are
planned gates, not claims that tests already exist or pass.

| Slice | Deliverable | Exit evidence |
| --- | --- | --- |
| **S0: compatibility and protocol spike** | Existing executable, one Python project, real Monaco -> Runtime -> Pyright definition/reference/hover path; decide client dependencies and measure resource baseline. | A definition in an unopened file opens at its range; unsaved edits affect results without disk writes; Unicode positions are correct; packaged Electron worker/editor behavior remains intact. |
| **S1: shared sessions and recovery** | Runtime service, typed bindings/IPC, document-version channel, lifecycle and resource resolver, basic status UI. | Twenty tabs do not create twenty servers; two clients with different unsaved text remain isolated; restart/reconnect resends buffers; stale responses cannot affect the UI; close/removal leaves no orphan process. |
| **S2: mixed-language navigation MVP** | TS/JS, Pyright, clangd; project/environment selection; completion, diagnostics, symbols and references UI. Use existing executables initially. | Mixed-repo fixture covers TS project references, two Python environments, C and C++ headers/build configurations, external dependencies, file switches, and provider conflict handling. |
| **S3: managed tools** | Pinned catalog, host inventory/jobs, install/use/update/repair/rollback/uninstall UI, managed prerequisites. | Fresh install and offline reuse; duplicate requests coalesce; bad digest, interrupted extraction and restart preserve active versions; active-session updates preserve buffers; removal cannot delete user executables. |
| **S4: editable language actions** | Formatting, rename and selected code actions using the reviewed edit pipeline. | Open and unopened files, concurrent external edits, stale versions, duplicate mutation retries, rejected resource operations, and interrupted multi-file application produce recoverable outcomes. |
| **S5: remote and platform release gate** | Host-correct SSH operation, bounded resource use, supported-target packaging, lifecycle polish. | Real local and SSH runs, tunnel loss/reconnect, sleep/wake, differing host architectures, native Windows/macOS/Linux checks for every declared target, and chat/editor responsiveness during indexing. |
| **S6: optional agent adapter** | Read-only language queries and bounded post-edit diagnostics using the same service. | Agent queries state whether they use disk or an explicit editor snapshot; agent activity cannot overwrite the user's LSP buffers; lint/test execution remains available independently. |

S0 -> S1 -> S2 is the useful local MVP. S3 can follow the established session
contract; S4 requires the edit transaction design. S5 is required before claiming
production remote/platform support. S6, additional languages, and shared SCIP
indexes are later work, not prerequisites for editor navigation.

Planning estimate for one engineer familiar with Cairnly: 2-4 working days for the
first vertical slice, 1-2 weeks cumulative for a local navigation MVP, and roughly
4-6 weeks cumulative for S0-S5 if supported-platform environments are available.
These are estimates, not commitments; revise after the dependency spike and first
clangd project test. Broad framework support or unavailable platform infrastructure
can extend the schedule.

### Verification approach

Use deterministic fake stdio servers for fragmented/multiple Content-Length frames,
malformed JSON, server requests, timeout/cancellation, full/incremental sync, push
and pull diagnostics, stderr backpressure, and process death. Test Python contracts
and TypeScript envelope decoding against shared protocol fixtures.

Use real pinned servers for semantic correctness; a fake server cannot prove
import resolution or build configuration. Add editor integration coverage
with mixed-language projects and real definition/reference interactions, unsaved
changes, tab collapse/maximize, and server interruption. Measure cold-start time,
warm navigation latency, memory, process count, and typing responsiveness on a
documented machine. Index readiness and partial coverage must be visible.

Keep native Electron, real SSH, Windows/Linux, and hosted-service independence
claims separate from simulated transport checks. Run focused regression suites
and compare repository-wide typecheck failures with the unchanged baseline.
Planning work requires link/format/scope checks only; no servers need installation
to approve this design.

## 9. Proposed owning files

Names below describe implementation seams; files marked new are not implemented.

| Area | Owning paths |
| --- | --- |
| Runtime subsystem, new | `apps/runtime/local_runtime/language_services/`: `service.py`, `projects.py`, `providers/`, `client.py`, `transport.py`, `documents.py`, `resources.py`, `installer.py`, `inventory.py`, `http_router.py`, `socket_handlers.py` |
| Runtime integration | `local_runtime/main.py`, workspace disposal/removal, existing settings data-root resolution; independent source/config watch lifecycle |
| Shared contract, new | `packages/runtime-bindings/src/workspace/language-services.ts` and `language-service-types.ts`; corresponding entrypoint exports |
| Electron boundary, new | `apps/desktop/src/main/services/language-services.ts`, `src/main/ipc/language-services.ts`, shared channel/types and preload subscriptions |
| Editor adapter, new | `src/renderer/src/features/files/lib/language-services/`; integrate with `editor-document.ts`, `CodeFileViewer.tsx`, and `dock-actions.ts` |
| UI, new | Language Servers settings, provider status/configuration controls, references results and edit review in the existing Files workbench |
| Tests, new | Runtime `tests/language_services/`, Desktop language-service contract/document tests, and editor integration tests with real language servers |

At S1, update the state-ownership documentation with the implemented language
session/document boundary. At S3, record the actual catalog targets/versions and
supported installation matrix. Keep this plan's implementation status explicit.

[oc-lsp]: https://github.com/anomalyco/opencode/blob/ecbc6ccac85b3e8087b6445e584318419b9e2b34/packages/opencode/src/lsp/lsp.ts#L141-L306
[oc-server]: https://github.com/anomalyco/opencode/blob/ecbc6ccac85b3e8087b6445e584318419b9e2b34/packages/opencode/src/lsp/server.ts
[oc-clangd]: https://github.com/anomalyco/opencode/blob/ecbc6ccac85b3e8087b6445e584318419b9e2b34/packages/opencode/src/lsp/server.ts#L935-L1067
[oc-client]: https://github.com/anomalyco/opencode/blob/ecbc6ccac85b3e8087b6445e584318419b9e2b34/packages/opencode/src/lsp/client.ts#L123-L275
[oc-sync]: https://github.com/anomalyco/opencode/blob/ecbc6ccac85b3e8087b6445e584318419b9e2b34/packages/opencode/src/lsp/client.ts#L555-L620
[oc-tool]: https://github.com/anomalyco/opencode/blob/ecbc6ccac85b3e8087b6445e584318419b9e2b34/packages/opencode/src/tool/lsp.ts
[oc-write]: https://github.com/anomalyco/opencode/blob/ecbc6ccac85b3e8087b6445e584318419b9e2b34/packages/opencode/src/tool/write.ts#L60-L95
[oc-edit]: https://github.com/anomalyco/opencode/blob/ecbc6ccac85b3e8087b6445e584318419b9e2b34/packages/opencode/src/tool/edit.ts#L190-L205
