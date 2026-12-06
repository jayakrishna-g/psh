# Desktop State Ownership

This note defines where desktop app state belongs. Use it before adding a new
store, cache, IPC endpoint, or persisted renderer preference.

## Boundary Rules

| Layer | Owns | Does not own |
| --- | --- | --- |
| React Query | Async data fetched from IPC, runtime APIs, Git, filesystem, catalog, and health endpoints; cache freshness; loading/error state; invalidation | Renderer-only UI toggles, dock layout, user preference controls |
| Zustand | Renderer-owned UI state and preferences; dock layout; shortcut bindings; local workbench affordances | Runtime/server data, Electron-store records, query cache mirrors |
| Electron-store | Main-process durable records needed by Electron services before or during renderer lifecycle | Renderer UI state, React component state, React Query cache |

Connection registries are deliberately process-local state rather than a new
durable owner. Electron main derives SSH hosts from persisted Space records
and keeps host status, retry demand, tunnel ports, runtime URLs, and
endpoint generations only in memory. The renderer keeps one chat stream
manager per currently known runtime endpoint. Neither side persists health,
ports, retry counters, socket state, or endpoint generations.

The existing hot chat stream/hydration path remains workspace/chat scoped. Its
in-flight record reads are coalesced by endpoint and runtime session generation;
only a current mounted pane may apply a completion. Logout/full-pool teardown
invalidates old reads, including across re-login to the same URL. This is not a
new presentation cache or durable store. Closing one pane does not cancel a
shared read needed by another pane, and a chat Retry does not reload the app.

Two rules matter most:

- Never duplicate Electron-store records into Zustand.
- Never mirror React Query data into Zustand just for convenience.

## React Query

Use React Query for data whose authoritative source is outside React:

- local and remote workspaces exposed by IPC
- the durable Space list and active-Space selection exposed by IPC
- chat lists and chat metadata returned by the runtime
- Git status, branches, diffs, and worktree data
- filesystem index and file previews
- marketplace/catalog data
- onboarding, runtime health, and developer diagnostics exposed by IPC
- user customization and global/workspace memory exposed by runtime APIs

React Query owns freshness, request deduplication, loading/error state, and
invalidation. Zustand should not copy this data.

Space presentation caches also live in React Query. Chat-list queries keep
their endpoint/generation-specific keys and add account, Space and resource
identity. A replacement endpoint can display that owner's last-known rows as
placeholder data while fetching. Placeholder reuse does not copy data into the
new query, mark it fresh, or enable an offline request. A newer connection
generation outranks older snapshots even when an older observer finishes later.
Only snapshots updated within the last 30 minutes are eligible; normal query
garbage collection can remove them sooner. Logout clears the query cache. No
new disk cache, credentials or live connection state is persisted.

Marketplace uses the same boundary for catalogs and installed-item summaries.
Community search and page size are part of resource identity; a replacement
endpoint starts its own pagination cursor chain. Retained MCP installation
summaries contain only aliases and runtime-service display metadata, never MCP
environment variables or authorization headers. Cached items can be inspected
but cannot authorize installation, rating or load-more requests. React Query
still owns the original snapshots; no parallel response store is introduced.

Response preferences and memory browsing share that cache boundary. Preferences
are copyable but read-only without a verified current target; form drafts and
save completions cannot cross account, Space or endpoint-generation boundaries.
Personal memory uses the selected Space, while a project memory pane uses its
project's owning Space even when another machine is active. Memory index and
document paths have separate scoped query entries; offline views do not poll.
A workspace-session lookup must agree with the query's endpoint, and cancellation
is checked again after lookup before sending HTTP. No credential editor or live
health response is added to these presentation caches.

## Zustand

Use Zustand for state the renderer can fully own:

- active/focused chat and opened chat IDs used by the dock/sidebar
- outer ChatDock layout: panes, split arrangement, pane IDs
- pane mapping: `paneId -> workspaceId/chatId`
- per-workspace, per-chat composer drafts
- per-pane mini-dock layout and active tool
- per-pane browser URL
- sidebar collapsed/open state and expanded workspace rows
- session-only per-Space working routes and page selections; a new authenticated
  account gets a fresh view store, and removed Spaces are pruned. Only allowlisted
  internal routes and safe query parameters are retained, not fetched data,
  runtime URLs, credentials or connection state
- renderer preferences such as defaults, terminal settings, language preference,
  and shortcut bindings
- global application theme colors, presentation style, and sidebar texture;
  these drive renderer semantic tokens, remain renderer-only, and never contain
  transport data
- per-chat outcome/read cursors used by renderer notification consumers

Zustand persistence is for restore polish and UI continuity. It is not app data
authority.

The account-session Space view store also retains Memory document selection and
index collapse state per machine/project, and Marketplace search, categories,
catalog source/type and explicit project choice per machine. Each preference
collection retains at most 100 entries; removed Spaces/projects are pruned and
account changes replace the store. These are UI identifiers and controls, not
documents or catalog responses. A missing/expired Memory index cannot erase the
saved selection; an available index validates paths before a document is read.
Marketplace remounts transient controls on account/Space handoff so pending
search debounce, dialogs and refresh feedback cannot move to another machine.

Pipeline inspection uses the same session owner, keyed by Space, canonical
GitLab review source and pipeline ID. It retains at most 100 run views, each with
at most 100 expanded job identifiers, not job logs or pipeline responses. The
initial failure is opened once; later data refreshes cannot overwrite the user's
reading position. Different runs/instances have independent choices. Missing
source or pipeline identity permits local inspection only, without borrowing a
retained view. This state never grants refresh, log-read or fix permission.

MR reply and inline-comment drafts use the same account-session view store,
bounded to 100 recently edited entries. Keys include Space, canonical GitLab
review URL, project/MR and discussion or file; URL credentials, query and fragment
are excluded. Numeric IDs alone are not a source identity. An unresolved source
cannot borrow or edit a saved draft. Only user text, a resolve choice and explicit diff-anchor
inputs are retained; a reviewed commit identifies the user's selected anchor,
not a cached server response. Removing a Space or replacing the account clears
its drafts. Closing an editor preserves text; Discard removes it. None of these
drafts are written to browser storage or survive restarting the app.

Posting state belongs to React Query mutations, so a remounted editor still
sees an in-flight submission and cannot duplicate it. Every send captures the
verified account/Space/endpoint generation and rendered GitLab revision;
reconnecting never auto-posts. Revision checks happen synchronously, not only
when React remounts a page after a credential or instance change.
Confirmed success retires only the exact submitted draft from its captured
session store and invalidates only the original discussion query without an
off-page fetch, provided its GitLab revision remains current. Retired-identity
success cannot invalidate replacement-instance discussions that reuse the same
numeric IDs. Newer edits survive, including edits made offline. Page refresh
and success UI additionally require the original mounted action owner. Failed
or uncertain requests leave the text for user-directed retry.

The same account-session navigation owner holds at most 100 explicit MR chat
handoffs, keyed by Space/workspace/chat. These record the user's selected MR
reference and a one-shot action intent, not copied MR responses or log caches.
They are not persisted. Pending actions carry a short-lived connection/selection
capability, expire after 30 seconds, and require a visible current chat to consume
them atomically. Account replacement and removed-project pruning discard them.
Each handoff records the non-secret GitLab integration revision that admitted
its launch, not a token or an authorization cache. The navigation owner listens
for revision changes in QueryClient and prunes retired references across visible,
hidden and unmounted chats. Enqueue, capture and atomic consumption check the
current revision synchronously as well, so a queued render cannot reopen the
old identity. Ordinary reconnection retains same-identity references; changing
another Space or an independent integration does not discard them.
Pipeline logs and folder summaries stay in React Query and are borrowed only
from verified matching reads at dispatch. No background completion writes back
into the handoff. Durable MR/chat association still belongs in a future Runtime
contract; this session state must not become its authority.

Auxiliary Pet/ghost windows do not mount the main window's navigation owner.
Their ordinary `ChatShell` has no MR handoff or action capability; reading the
optional navigation context must not create a fallback session or switch Spaces.

Current renderer-owned storage keys:

- `cairnly:renderer:chat-ui:v1`
- `cairnly:renderer:sidebar-ui:v1`
- `cairnly:renderer:shortcuts:v1`
- `cairnly:renderer:preferences:v1`
- `cairnly:renderer:unread-chats:v1:<encoded-user-id>` (v4 completed/read-cursor schema)

Old renderer `localStorage` keys do not need migration unless a future product
decision explicitly asks for it.

## Electron-store

Use Electron-store only from the main process for durable desktop records:

- window bounds
- recent folders and current folder
- workspace registry and remote workspace configs
- Space registry, SSH connection descriptors, and last active Space id
- last active workspace id
- authenticated user id and client profile id
- onboarding state
- browser bookmarks, browsing history and browser preferences
- workspace chat id mapping used by main-process services

Browser library data is owned by `BrowserLibraryService` in Electron main.
Native top-level navigation records visits even while a tab's React panel is
unmounted. Renderer history is one-time migration input; it is no longer a
second authority. Dock layout still owns per-tab restore URLs, while the main
process owns live page state and native presentation permission.

Native browser documents survive switching chats: the hidden tab still owns its
view, including JavaScript, form and scroll state. A mini-dock snapshot reconciles
only its pane, workspace and chat; another chat's layout is not a tab-close event.
The renderer presents a restored view only after main acknowledges its mount,
so its visible bounds cannot be lost before registration. Explicit tab/pane
closure and window shutdown still release the native view.

Automatic history events update a bounded pending map and save/publish once per
one-second batch. IPC snapshots can include pending visits before they are
durable. Explicit edits and imports include those visits in their acknowledged
save; failed explicit writes preserve the pending batch. Automatic save failures
retain the live batch and retry after five seconds. Coordinated quit and the
final `will-quit` hook attempt a drain; forced termination or a final disk failure
can lose unsaved history. The batch flush still uses synchronous Electron-store.

Browser import source paths and parsed records are temporary main-process state
owned by `BrowserImportService`. The renderer caches profile metadata and preview
counts in React Query; window-bound tokens authorize the confirmed library merge.
Cancelling, completing or closing the owning window releases the preview.

The renderer reads these through IPC and React Query or host-state messages. It
must not import or mutate Electron-store directly.

`lastActiveWorkspaceId` is written only by an explicit focused-workspace
activation (or cleared by removal/auth cleanup). Chat-list hydration, mounted
background panes, sidebar expansion, and read-only workspace-session lookups
must not change focus or initiate SSH.

`lastActiveSpaceId` is the durable execution-environment selection. Projects
reference a Space by stable id; they do not own the SSH connection. Selecting a
Space or explicitly navigating to one of its projects may establish its Runtime
endpoint. Runtime-scoped pages resolve their API client from that active Space URL. An SSH
Space remains available after its last project is removed.

Machine activation clears outgoing project focus but does not restore a project
after connection. The renderer selects a Space's retained working route without
waiting for transport, then the current route owns project activation. Settings
and Marketplace therefore leave project focus empty. Background connection
completion cannot override a newer working view.

Space creation stores machine identity through `createSshSpace`, independently
of workspace registration. It neither requires a folder nor creates a default
workspace. Activation can bootstrap an empty machine; adding a project later
registers that folder with the same runtime and does not redefine the Space.
Machine connection and recovery never register saved folders or wait for their
inventory reads. Project activation registers one folder on a verified existing
endpoint, with account, connection-generation and focus guards; it cannot start
SSH. Even a failed first-folder registration leaves the empty Space connected.
Pending navigation IDs are not published as registered Runtime projects.

The switching connection dialog is ephemeral renderer state owned by the current
account and Space-selection attempt. Its log comes from the main-process host
registry, not renderer-selected file paths. It auto-closes on machine readiness;
folder failures and slow inventory refreshes cannot hold it open. Add Space
embeds the same log and authentication terminal in its own dialog; its attempt
is still recorded, unshown, so the page's machine notice stays hidden while
either surface presents the connection. The attempt is recorded synchronously
when the selection starts, because a queued Space snapshot can render the new
active Space before the attempt's React state commits.

Space names, icon identifiers and colors are persisted alongside connection
identity in Electron-store and exposed through the Space snapshot. They contain
no transport tokens or live URLs. Light/dark intensity and grain remain global
renderer preferences; the active Space color feeds the existing semantic-token
palette and contrast calculation. Sidebar transitions animate opacity/transform
without remounting chats or tearing down inactive Runtime connections.

## Git And Repository State

Runtime executes Git for the workspace's local or SSH host. Git on disk owns
branches, status, remotes and linked-worktree topology; Runtime persists creation
provenance in its workspace database. Its catalog verifies that provenance against
the current worktree incarnation and returns the current branch from Git.
React Query caches these results by Runtime endpoint. Actionable clone/MR matching
refreshes identity and reports unavailable state instead of trusting an offline
record. A nested workspace receives explicit Explorer-relative paths while Git
mutations continue using repository-relative paths.

Electron stores workspace labels, roots, connection settings and navigation IDs.
It does not persist new Git identities or worktree descriptors. Old descriptors
are private migration input: Runtime validates and adopts them, and Electron
clears them only after acknowledgement, preserving newer navigation edits.
Disconnected hosts retain pending migration data without displaying it as current
Git state or initiating an SSH connection. Per-workspace catalog errors do not
hide healthy workspaces on another host.

## Chat UI Persistence

During a signed-in session, each visited Space owns a live Dockview root retained
by `SpaceChatDocks`. Leaving a chat route or selecting another Space only hides
that root. Its panes keep their own workspace/chat identity; user commands use
only the visible root while chat-addressed agent commands can reach retained
panes. Account changes and Space/project removal dispose the corresponding
instances. The registry contains live UI API references, not Runtime responses
or credentials; no new outer-layout disk restore is introduced.

Native browser reconciliation observes the union of live roots and standalone
New Chat tools. Visibility is separate from existence: hidden roots and their
tools report non-visible/non-active and cannot receive user terminal commands,
but do not lose their native browser/PTY lifetime merely because a route changes.

Persist chat UI state with Zustand:

- outer ChatDock layout and split arrangement
- open chat pane IDs
- pane `workspaceId`/`chatId` mapping
- mini-dock layout per pane
- visible/active tool panel per pane
- browser URL per pane
- composer draft text per workspace/chat

Do not persist these in Zustand:

- chat messages, streaming state, pending approvals, or sub-agent task data
- workspace lists or remote connection state
- Git, filesystem, runtime, or marketplace data
- terminal process output or process identity as authoritative state
- auth, workspace registry, onboarding, or window bounds

Composer drafts are removed after successful chat/workspace deletion. The
renderer retains at most 100 drafts as strings without per-draft metadata.
Draft persistence is two-tier: the editor publishes only empty/non-empty
transitions for component-local send-button state, while the exact draft —
serialized as explicitly prefixed native Lexical editor-state JSON (legacy
markdown drafts still restore) — reaches Zustand on a trailing debounce and
immediately when the editor unmounts on a chat switch. The chat UI store
coalesces synchronous localStorage writes to at most once per second and
flushes when the renderer unloads or is hidden. Scoped lifecycle registrations
let those flushes capture drafts still inside their debounce window and let
chat/workspace deletion discard pending writes before removing stored state.

## Notification Events

The renderer notification feature owns a hot RxJS event bus. Producers publish
`turn.completed` and `approval.required` domain events; consumers independently
update renderer activity state or forward eligible events over preload IPC. The
bus is not durable and does not replace runtime chat persistence. The activity
consumer persists each chat's latest completed turn and read cursor in Zustand
so sidebar status survives renderer reloads. Main and Pet register this activity
consumer; native-notification delivery remains Main-only. A conversation is read
only when its matching workspace/chat is visible and focused, not merely mounted
in a hidden Pet panel. Cursors are scoped to the authenticated account. Account
changes clear the visible snapshot and invalidate queued writes; legacy unscoped
badges remain unassigned because their owner is unknown (chat history is unchanged).
Renderer writes rehydrate and mutate the existing localStorage record under a
shared browser lock, with storage events synchronizing other windows. Persisted
revisions order the existing tray IPC projection so stale renderer messages cannot
revive read badges. Both chat renderers can publish the ready account's cursors
without a Pet invocation; Electron validates the top-level sender, account and
revision, retaining only an ephemeral menu/bell projection. No second durable
activity store, Runtime polling or transcript mirror is added.
Streaming and needs-approval state
are never copied into the activity store; the UI derives them from live stream
state and `pendingDeferredByChatId`, and an approval indicator disappears when
the runtime resolves it. Plan-review state follows the same rule without
Zustand persistence: chat-list summaries expose the runtime-owned
`pending_plan_slug`, while a hydrated transcript's latest `plan_saved` record
overrides that fallback so acceptance clears immediately. Home presents these
chats in a separate `Plan ready` group rather than `Needs attention`. Other
pending interaction kinds continue to render in the chat but do not become
notification categories. Turn errors likewise remain chat content and do not
create unread activity or native notifications. A
nonterminal `activeStreamId` also arms a resumed turn, allowing a completion
that lands during renderer reload to be recognized without treating arbitrary
historical terminal snapshots as new. Approvals first discovered during
hydration are restored in the UI but do not produce a fresh native notification.
The raw-stream producer keeps one mutable record per active turn and performs no
allocation for unchanged token snapshots.

Native system notifications remain main-process-owned. The renderer forwards
a bounded event union plus localized category copy through one typed IPC
method, then Electron main validates it, checks window focus, requests Dock or
taskbar attention, and displays the notification. Notification delivery uses
bounded in-memory state rather than Electron-store, and main-process file
logging is configured for asynchronous writes. Main retains at most 100
notification handles and deduplicates active notifications by event type,
chat ID, and event ID. A click restores the current window or queues the exact
chat as the one-shot initial route for a recreated window. Taskbar attention
is best-effort and independent of native notification support.

Notification handoffs do not replace the outgoing Space's retained working view.

Terminal panels are UI layout. Persist that a terminal panel exists, then let
`TerminalSession` decide through IPC whether to create a new process or attach
to a workspace-lifetime PTY. Zustand is never the source of truth for PTY
lifecycle.
