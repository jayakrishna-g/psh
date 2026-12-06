# Space experience

## Requested outcome

Make Desktop behave as a collection of retained machine Spaces, not as a local
app with remote-workspace controls added to individual pages. Preserve the
current themed shell, content island and footer. A Space is a machine; projects
are folders inside it. Healthy connection status stays out of the way.

> **Note:** Daily Brief has since been removed from Desktop (runtime, routes,
> renderer page, settings and `daily_brief.ready` notifications). The Daily
> Brief entries below are kept as a historical record of this work.

## Work and acceptance evidence

The work is complete only when the following flows are implemented and verified
in the real renderer, in addition to focused lifecycle tests.

1. **Connection experience.** One reusable Space-level presentation and retry
   flow for connecting, disconnected, authentication-required and failed states.
   New Chat, Settings, Marketplace and existing chat panes identify the correct
   machine. Expanded diagnostics are optional. No duplicate project-level
   warnings or local-machine health presented as remote-machine health. Healthy
   footer icons remain quiet; hover/focus exposes status.
2. **Retained data.** Returning to a previously visited Space can reuse its own
   cached data while refreshing against its current verified endpoint. Account,
   Space, resource and project boundaries prevent cross-machine flashes. A new
   tunnel or endpoint generation must not discard the presentation cache, reuse
   credentials, or allow a superseded response to replace current data.
3. **Retained working view.** Restore each Space's last route/project/chat and
   relevant page selection. Rapid switching cannot restore an older selection
   over a newer one. Keep inactive streams and open panes attached to their
   original runtimes. Keyboard switching stays immediate.
4. **Consistent surfaces.** Sidebar projects, New Chat, Settings, Marketplace,
   MR Hub and command navigation follow the same Space model. Remove redundant
   local/remote selectors and legacy connection decorations, retaining real
   project selectors and app-wide account/update controls.
5. **Lifecycle and accessibility.** Test cold start, warm return, slow/failing
   connection, authentication, reconnect with a changed URL, rapid switching,
   empty Space, project removal, logout/account change, keyboard and reduced
   motion. Check narrow-window layouts and the running Desktop UI.

## Cache contract

- React Query remains the only renderer owner of fetched data. Do not copy
  runtime responses into Zustand or Electron-store.
- Retain presentation data in memory with bounded freshness/garbage collection;
  no new disk persistence for transcripts, credentials, tokens or health.
- Use stable account/Space/resource identity to find last-known presentation
  data. Keep actual requests and authoritative query entries bound to endpoint
  generations. A cached view is never a connection or mutation capability.
- Do not use previous data from another project/Space as a loading placeholder.
- Start with chat navigation, then apply the same explicit boundary to catalog
  and other runtime-scoped page data where read-only reuse is appropriate.

## Current evidence / remaining work

Latest local review (2026-09-30): three stale-ownership races and an unstable
composer callback have been fixed with failing-before/passing-after regression
tests. All 21 native Space/renderer fixtures pass across the full run and focused
reruns; the final production build passes. The broad unit suite and typecheck
still contain baseline failures, with no new failure names or TypeScript
diagnostics. See the finalization review at the end for exact evidence and gaps.
This does not close the full-app/live-SSH acceptance requirements below.

The full isolated app is running as `Cairnly Dev 0437` with verified Runtime
health/readiness, hosted sign-in and Desktop MCP attachment. It was rebuilt and
restarted with endpoint pruning and Space-owned failure notifications. Live
switching reached distinct SSH-authentication and Runtime-installation failure
states; successful remote warm returns/reconnects are **not yet verified**. A
checksum-verified development Runtime is staged for both `darwin-arm64` and
`linux-x64` in this worktree. Later live logs confirm Linux SSH, installation
and Runtime startup succeeded, but forced identity validation returned HTTP 500:
the packaged dev settings ignored embedded service URLs and tried local registry
discovery on the remote machine. Source fixes and renderer coverage are recorded
in the latest entry below; the staged artifacts do not include those fixes yet.
Their signing configuration is also absent. Packaging the checkout's configured
development signing credential for `orinci20` awaits explicit user approval.
Do not repeat the old binary build unchanged or bypass identity validation.
The macOS machine still needs interactive SSH authentication. Desktop automation
has not reliably operated the isolated window, so full-app warm-return,
reconnect and narrow-layout acceptance remain open. Native fixtures are not a
substitute for that acceptance.

Latest full-app observation attempt: the UI tool reports that the Mac is locked
and requires manual unlock. The existing Electron session remains live; it was
not restarted. Local deterministic review of the 15 Space feature files reports
no findings, but this does not prove full-app layout or interaction acceptance.
The separate approval to package the development signing credential is still
pending. Neither prerequisite is bypassed by a passing renderer fixture.

Startup follow-up (2026-09-29): real registration coverage reproduced a retired
workspace ID retaining a published Runtime endpoint after the same folder was
registered under a new ID. Host patches now filter bindings through the current
desktop project registry. The 75-check lifecycle/endpoint/Files/view-state set
passes; full-app sign-in replay and successful remote warm returns remain open.

- Footer icons already use light strokes, active/muted foreground and hover or
  keyboard-focus connection status; isolated Electron coverage exists.
- `SpaceSwitcher` now shares account/session-scoped working-view navigation with
  the footer, keyboard, inline picker and Add Space. Routes restore before
  connection completes; settings section and MR selection are allowlisted,
  removed-project views fall back safely, and account changes discard the store.
  Machine activation no longer restores an old project after connection. The
  current route alone chooses focus, gated during selection/connection. Startup
  restoration and late authentication lookup are guarded against newer intent.
  Each visited Space now retains its own in-memory dock. Memory and Marketplace
  page controls are retained as covered below; remaining page preferences and
  full-app integration checks remain open.
- Chat-list cache boundary implemented in `space-query-cache.ts` and wired into
  `useWorkspaceChats`: account/Space/project-scoped last-known data, endpoint
  generation ordering, cancellation, bounded reuse and no offline requests.
  Seven focused tests exercise isolation, replacement endpoints, late responses,
  expiry/clear and manual offline refetch. The native Electron fixture exercises
  the real hook across cold Space selection, disconnect and replacement tunnel;
  its pre-change failure reproduced a remote chat appearing in the local Space.
  Response-preference and memory reuse are covered below.
  Sidebar offline/refresh behavior is now covered
  by the real-renderer checks below.
- Marketplace now uses the same bounded account/Space/endpoint-generation cache
  for official catalogs, community search pages and installed-item summaries.
  Search text/page size and project identity partition the appropriate resources.
  Last-known catalogs remain visible on disconnect and while a replacement
  endpoint refreshes; a quiet callout names the owning Space. Install controls
  (including item details), ratings and pagination cannot use cached metadata
  as a connection capability. Details follow the refreshed item, not an old
  install reference. Installed MCP summaries discard env/header configuration
  before entering the presentation cache.
- Shared `SpaceConnectionNotice` now covers active non-chat pages and independently
  owned chat panes. Retry uses machine-only `connectSpace`, preserves the active
  Space/focused project, and coalesces main-process connection work. Details are
  collapsed by default; authentication lookup has busy feedback and ignores late
  completion after the notice unmounts. Two panes share retry state. Settings no
  longer duplicates the retry banner. Retry feedback now follows the account and
  connection generation, so external recovery supersedes historical failures and
  pending authentication UI. Existing chat hydration-error rendering now uses
  the same notice and scoped read recovery, as covered below. The broader
  app-level connection flow is not complete.
- Remote project rows retain their expansion and cached navigation on disconnect;
  the Space remains the authority for connection/endpoint, not the host-list row.
- Activation responses no longer replace a more recent pushed Space snapshot.
  The real-renderer test reproduced a stale response hiding a replacement
  endpoint; the provider now retains main's newer projection.
- The local network toast and composer indicator now respect machine ownership,
  as covered by the shell-health checks below. Remaining local-health consumers
  still need auditing; this is not a new remote connectivity probe.
- All items above remain open until their implementation and verification are
  recorded here. Existing tests alone do not establish the requested outcome.

### Validation notes for the chat-cache integration

- Native Electron Space fixture passes after reconnect/cold-switch assertions;
  transport is mocked, so this does not verify live SSH or installed builds.
- Full Desktop TypeScript output is byte-identical to the pre-change baseline
  (30 existing diagnostics).
- A wider 70-test run reports 65 passing and 5 source-contract failures in the
  existing New Chat/workspace UI tests: activity subscription shape, Daily Brief
  launcher shape, legacy GitLab host selector, SSH terminal close behavior and
  filesystem error markup. Their asserted source files were not changed by the
  cache work. Audit these contracts during the corresponding surface/lifecycle
  work instead of claiming the broader suite is green.
- Live isolated Desktop still reports missing staged remote-runtime binaries
  for linux-x64/darwin-arm64. Renderer HMR works; live remote reconnect remains
  unverified until that development prerequisite is resolved.

Next: close the recovery/failed-refresh gaps below, retain page preferences
across route changes, and extend bounded cache reuse to remaining
runtime-scoped page data. Do not declare the broader Space experience complete.

### Validation notes for connection and Marketplace retention

- 55 focused Space/Marketplace tests pass; the isolated Electron fixture passes
  pointer/keyboard status, initial and retry authentication, independently owned
  panes, replacement endpoints, cached Marketplace details, disabled offline
  installation, account switching, signed-out late-response isolation and MCP
  credential exclusion. It uses fake transports and a temporary profile; it does
  not prove live SSH, hosted services or installed app behavior.
- One obsolete Marketplace source-regex routing test was removed in favor of
  rendered project selection/request assertions and offline-control coverage.
  Pure catalog error/warning selection moved to `lib/catalog-status.ts` so its
  tests need no renderer host-state initialization.
- Full Desktop TypeScript output is byte-identical to the pre-catalog-change
  baseline (30 existing diagnostics). `git diff --check` passes. The cached-state
  callout was inspected in an isolated Electron screenshot; its surrounding
  fixture layout is not the full production shell.
- Failed replacement refresh, community pagination and mounted cache expiry are
  now covered below. An install already in progress during a Space switch still
  needs rendered verification. A cached view is not proof of completion.
- Remaining UX work includes full-app retained-pane validation and non-route page
  preferences, memory-page selection retention, and distinguishing local runtime health
  from active remote-Space health. Sidebar navigation/action gating is covered
  below; its full-app message hydration and recovery still need verification.

### Validation notes for retained working routes

- 57 focused Space/Marketplace tests pass. The isolated Electron fixture now uses
  a real memory router and React Strict Mode. It verifies per-Space settings/chat
  restoration before connection, navigation while connection is pending, two
  selections before repaint, account reset, removed-project fallback, project
  focus gating, late authentication cancellation, and interrupted/uninterrupted
  startup restore. These use fake IPC/runtime transports, not live SSH.
- Main-process tests verify machine activation publishes its endpoint and clears
  outgoing focus without choosing a project after connection. The shared
  focus-driven hook is used by AppLayout and the renderer fixture.
- The obsolete source-regex test demanding navigate-after-connect was removed;
  real route/focus assertions cover the replacement behavior. The footer now
  treats a click as explicit selection rather than toggling a possibly stale
  checked value. Add Space cancellation handles Strict Mode effect replay.
- Desktop TypeScript still reports the same 30 baseline diagnostics, with only
  shifted line numbers in AppLayout. `git diff --check` passes.
- At this checkpoint the full ChatDock was still torn down on leaving a chat
  route. The retained-dock work below addresses that lifecycle; non-route page
  preferences, cache-refresh failures, sidebar offline navigation and full live
  Desktop checks remain required for the overall goal.

### Validation notes for retained Space docks

- AppLayout now retains one live ChatDock per visited Space for the signed-in
  account. Settings/Marketplace and Space switching hide it rather than tearing
  down its split panes. Account changes and removed Spaces dispose their roots;
  removing a project closes only its panes. No new disk cache is introduced.
- Imperative user commands target the visible root and validate project
  ownership. Explicit pane close and chat-addressed agent commands can reach a
  retained background pane without moving the foreground route. New Chat's
  standalone tools remain eligible when no chat root is visible.
- Outer visibility propagates through Dockview portals into file/git readers,
  terminal commands and browser surfaces. Hidden terminals keep their PTYs, but
  cannot receive global commands or another terminal's Find shortcut. Native
  browser reconciliation sees the union of retained roots and standalone tools;
  hidden tool observations are explicitly non-visible/non-active.
- The new native Electron fixture uses real Dockview, router, terminal rendering,
  browser-panel visibility and native-anchor geometry under React Strict Mode.
  It reproduces the original pane teardown, hidden-terminal targeting and
  standalone-browser ownership failures, then verifies drafts/splits/PTY reuse,
  hover-independent native hiding, background agent routing, late route handoff,
  account reset and Space/project removal. Runtime/PTY/browser IPC is stubbed;
  this does not prove live SSH, native WebContentsView behavior or the full shell.
- Both native Space fixtures pass. The focused 80-test run has 79 passing and
  one existing source-contract failure expecting the removed New Chat-specific
  remote notice. The obsolete singleton-mini-dock regex assertions were removed
  in favor of the real retained/standalone command-target test. Desktop TypeScript
  retains the same 30 existing diagnostics, with only AppLayout line shifts.
- Remaining retained-view checks include full-app Open in split from a non-chat
  route, deletion of an open chat, inactive streaming render cost, native browser
  behavior, and full-shell project/Space removal. These are not established by
  the isolated fixture and remain part of the overall completion audit.

### Validation notes for failed-refresh recovery

- `useSpaceCachedQuery` and its infinite counterpart separate presentation from
  authoritative query results. A failed replacement query stays failed and
  never receives a copied successful response, while the same account/Space/
  resource can still display its eligible saved rows. Expiry and removal are
  observed even while the failed view remains mounted. The extra cache listener
  and expiry timer run only while borrowing, not for fresh current results.
- Marketplace retains saved items after failure, keeps mutations disabled and
  offers Retry refresh. Community pages remain read-only until replacement page
  zero succeeds; pagination never resumes using the previous endpoint's cursor.
- Ten focused cache tests and both isolated Electron Space/dock fixtures pass.
  The renderer checks failed catalog/chat refresh, retry, two community pages,
  replacement page-zero recovery, mounted expiry and account boundaries. These
  still use mocked external transports, not live SSH or the full app shell.
- Full Desktop TypeScript currently reports 30 diagnostics outside the changed
  cache implementation. The earlier comparison file is no longer available;
  this run is the new baseline for subsequent sidebar work, not a clean build.

### Validation notes for retained sidebar navigation

- Project expansion no longer depends on SSH availability or discards its chat
  observer on disconnect. Saved chats remain openable, collapsible and eligible
  for split-view navigation. One connected active Space supplies its endpoint;
  old host-list state cannot grant a project live-runtime capabilities.
- Chat rows distinguish saved/offline, refreshing, failed and genuinely empty
  results. A failed read offers a local Retry action; machine connection recovery
  remains in the shared Space notice instead of adding a Connect control to every
  project. Pin, rename, archive, fork and pagination require current query success.
  An interrupted rename closes without committing and cannot resume on reconnect.
- The native Space fixture now mounts the real Sidebar, its hooks, menus and
  stores with fake IPC/HTTP transports. It reproduced expansion loss and rename
  resurrection before the corresponding fixes. It covers saved navigation,
  disabled mutation callbacks, failed-refresh retry, cold offline/load errors,
  5/10/12-row pagination, endpoint replacement, and account isolation. The rendered retry
  sidebar was inspected in a screenshot; full-app chat hydration is not included.
  The separate real ChatShell fixture below covers pane-level recovery.
- 33 focused cache/Space lifecycle tests and both native Electron fixtures pass.
  Desktop TypeScript output is byte-identical to the pre-sidebar baseline (30
  diagnostics). An extended 48-test source-contract suite reports 43 passing and
  five pre-existing source-contract mismatches listed above. Obsolete inline
  footer-status and offline-collapse assertions were removed in favor of native
  behavior coverage. The broader suite is not clean.

### Validation notes for superseded connection attempts

- Machine notices remount their transient UI on account change. Shared retry
  errors, authentication errors and pending feedback are account/Space scoped
  and only apply to the generation that started them. The verified live Space
  projection wins over a historical error from any UI entry point.
- A replacement connection invalidates pending authentication lookups/dialogs.
  A subsequent disconnect cannot appear stuck connecting just because an older
  lookup remains unresolved. A late result cannot reopen the old auth dialog.
- Both native Electron fixtures pass, including failed retry across an account
  change, recovery from an external control, a subsequent disconnect, and delayed
  authentication across another replacement. The tests reproduce the stale-error
  and stale-pending failures before their fixes. Desktop TypeScript output remains
  identical to the pre-sidebar baseline (30 diagnostics). Live SSH is unverified.
- The next Settings cache candidates were response preferences and global
  memory browsing. Both are now covered below; credential editors, health and
  runtime configuration must not be blanket-cached.

### Validation notes for retained response preferences

- Personalization remains mounted without a runtime endpoint. Its response
  preferences use the shared bounded account/Space/generation cache, remain
  copyable but read-only offline or after a failed replacement refresh, and offer
  Retry on a connected failure. A cold failure never claims saved data exists.
- Form drafts remount on account, Space or endpoint-generation changes. Saving
  cancels an older read and guards duplicate clicks. Late saves cannot overwrite
  another Space's form or recreate a cleared account cache. If the original exact
  target has been reopened, save completion refreshes that active query; otherwise
  it only marks existing data stale for the next visit.
- Both isolated Electron fixtures and 32 focused Settings/cache/Space tests pass
  at this checkpoint. The real Settings page is tested through disconnect,
  replacement failure/retry, account switches, logout during save, a late old read,
  duplicate clicks, painted save values and returning before save completes.
  The obsolete source-regex assertion for the old URL ref was replaced by these
  behavioral checks. TypeScript output is byte-identical to the previous 30-error
  baseline. These tests use mocked transports, not live SSH or hosted services.

### Validation notes for retained personal and project memory

- Memory Settings no longer disappears without an endpoint. Both memory browsers
  retain index rows and previously loaded documents through disconnect and failed
  replacement refresh, with a named Space callout and an offline-disabled Refresh
  control. Polling requires a matching connected endpoint. Cold failures are not
  presented as empty libraries or as saved content.
- Query identities include account, Space, scope, project, document path and
  endpoint generation. Personal memory follows the active Space; project panes
  use the project's owner even while another Space is selected. Changing the
  account/project resets the view, and the shared cache expiry is observed while
  a borrowed document remains mounted. No new disk persistence was introduced.
- Workspace-session lookup results must match the captured endpoint. The native
  test also reproduced two HTTP requests starting after logout during a held
  lookup; index and file requests now check cancellation after resolution as well
  as before publishing their responses.
- Both isolated Electron fixtures and all 39 focused Settings/cache/Space/routing
  tests pass. The real Memory Settings page and project MemoryBrowser cover saved
  document navigation, offline refresh gating, failed-refresh retry, account and
  project isolation, cold error/retry, mounted expiry, logout during reads and
  endpoint lookup, and mismatched lookup rejection. The offline Settings view was
  inspected in a screenshot. Runtime/session transports are fixtures: full
  WorkspaceMemoryPanel/native SSH integration remains unverified.
- TypeScript output is byte-identical to the pre-memory baseline (30 existing
  diagnostics), and `git diff --check` passes. This is not a clean full build.
- Remaining work includes restoring selected memory documents across route/Space
  navigation, hidden retained-pane polling cost, app-level local-versus-remote
  health presentation, and full running-Desktop
  acceptance checks. The overall Space goal remains open.

### Validation notes for scoped chat recovery

- Failed chat reads now retry only that chat, with synchronous duplicate-click
  protection. They do not reload Desktop, connect a machine or change Space
  selection. Cold offline panes show the shared owning-Space connection notice
  and an unloaded-chat message instead of a dead read Retry or endless skeleton.
  Connected failures name their Space and keep diagnostics behind Details.
- Loaded history is not hidden by local supervisor state or remote disconnection.
  The composer no longer displays the local startup spinner in a remote pane.
  Shared machine recovery remains in the composer accessory for loaded chats.
- Read coalescing is separate from result application. A disposed consumer cannot
  populate the chat store after logout, and an independent session generation
  prevents a new login from joining a previous login's request at the same URL.
  A changed endpoint cannot replace the current chat with an older response.
  Closing the first of two consumers leaves the shared read usable by its sibling.
- All three isolated Electron fixtures and 64 focused hydration/stream/cache/
  Space/routing tests pass. The new fixture mounts the real ChatShell, registry,
  stores, composer, providers and router; only native/Socket.IO/HTTP transports
  are replaced. It reproduces the whole-app Retry, local-health visibility,
  missing cold-offline notice, post-logout cache refill and re-login coalescing
  failures before their fixes. It also covers duplicate-pane Retry, optional
  details, offline zero-request navigation and successful replacement recovery.
- The recovery view was inspected at 440px width with no horizontal overflow.
  The fixture allows only the existing third-party VS Code logo's React maskType
  warning; unexpected renderer errors and unmodeled HTTP requests fail the test.
  The build also reports the existing Lottie eval warning. TypeScript retains
  the same 30 pre-existing diagnostics, with a hydration line-number shift.
- These checks did not establish live SSH or full-shell behavior. The subsequent
  shell-health work below addresses AppLayout loading gates and the network
  toast's local health ownership. Account transitions
  through the full shell, retained page selections, hidden-pane work, native
  browser integration and running-Desktop acceptance checks remain open.

### Validation notes for Space-scoped shell recovery

- Signed-in AppLayout retains pages and docks during local supervisor startup
  and failure. Local machine recovery is inline, so another Space can still be
  selected. Runtime-start and unrecoverable-runtime issues retain their repair
  actions; database rebuilding still requires explicit confirmation. Recovery
  action failures stay with their notice and late results cannot notify a
  Space that replaced it. Pre-login recovery and app compatibility/update
  blockers remain global.
- The local gateway toast is scoped to the ready local Space, its endpoint and
  signed-in identity. Leaving that scope cancels its display and invalidates
  pending retry feedback. Remote composers no longer inherit local gateway
  failures; retained local panes still show their own warning even while a
  remote Space is selected. During local startup the machine notice replaces
  the stale gateway warning.
- The new native fixture mounts real AppLayout, Sidebar, Space navigation,
  notification bridges, issue store and recovery controls around a representative
  draft page. It reproduced page unmounting and the full-screen local error
  overlay. Settings content itself is exercised by the separate Space fixture;
  this shell fixture does not represent a live Runtime or SSH connection.
- All four native Electron fixtures pass. Shell checks include retained drafts,
  local recovery, confirmation/cancellation, duplicate repair clicks, late action
  failure isolation, real footer switching, local-only network feedback, a late
  retry after switching, and preserved compatibility/update blockers. Chat checks
  cover remote/local composer ownership and startup notice precedence. The full
  shell fixture also bundles existing spreadsheet-worker and Lottie code, which
  emits browser-externalization/eval build warnings; renderer errors fail the test.
- The recovery notice was inspected in a 700px shell without horizontal overflow.
  Desktop TypeScript retains the same 30 baseline diagnostics (line shifts only).
  The 64-test focused run has 63 passes and one existing source-regex mismatch:
  it expects an exact `disabled={sendDisabled}` while unchanged HEAD already uses
  `disabled={sendDisabled || isCompacting}`. The obsolete global-network and
  unscoped-composer regex checks were replaced by rendered behavior coverage.
- The local footer now projects supervisor starting/updating and failed states
  in its hover/focus tooltip; the shell-health fixture verifies both. Daily
  Brief's local-ready gate and retained document boundary are addressed below.
  Remaining health work includes auditing other issue emitters for machine
  ownership. Full-shell account transitions, retained page selections, hidden
  pane work, native browser behavior and live Desktop/SSH acceptance are still
  required. The overall Space goal remains open.

### Retained Daily Brief implementation (since removed)

- The stable app provider no longer gates a remote brief on local supervisor
  readiness. Account/Space/locale identify presentation data; endpoint generation
  and model selection identify current reads. The existing bounded React Query
  cache is the only artifact owner. Generation/reconciliation state is transient
  and invalidated synchronously by a changed owner, without remounting the shell.
- Saved briefs remain readable through disconnects and failed replacement reads.
  Shared Alert/Button components name the owning Space, disable offline refresh
  and suggested actions, and allow connected retry. Cold offline views do not
  show an endless generation skeleton. The page and launcher show the artifact's
  issue date rather than presenting an old document as today's generation.
- Suggested actions validate the owning Space's project list, not global project
  focus. Remote empty Spaces never create a local default project. Local default
  project lookup is guarded against a newer Space selection and account change.
  The document body resets its local checklist state on account/Space/artifact
  changes. Generation preflight checks cancellation before each request.
- The real shell/brief renderer test reproduced the local-health gate,
  cross-Space document exposure and enabled offline controls. Its date test was
  corrected to inspect the issue headline rather than the generic page title;
  the corrected test reproduced a September 1 artifact labeled September 24.
  Forty focused brief/cache tests pass, and Desktop TypeScript matches the
  existing 30-diagnostic baseline byte-for-byte at this checkpoint.
- All five isolated Electron fixtures pass, including the new Brief fixture.
  Brief checks cover local failure while remote is healthy, cold Space switches,
  offline control gating, failed replacement refresh/retry, endpoint and account
  races, mounted cache expiry, logout during reads, old issue dates and suggested
  action routing despite another machine's focused project. The saved view was
  inspected at 1050 CSS pixels. The fixture renders the real launcher alongside
  the real page for date consistency, not as a proposed combined production
  layout. External Runtime/Socket.IO/IPC transports are fixtures; live SSH,
  hosted services and installed builds are not established by these checks.
- Remaining Brief work includes account/Space-scoped settings drafts and saves,
  event notification deduplication and native notification navigation, local
  empty-project lookup races, and rendered generation/reconciliation controls
  beyond the pure lifecycle tests. The broader Space work also still requires
  retained page selections, hidden-pane work and full live Desktop/SSH checks.
  This implementation is progress, not completion of the overall goal.

### Space-owned Daily Brief notifications (since removed)

- Brief notification requests now carry account and Space identity. Main checks
  account ownership before delivery and again when an existing OS notification
  is clicked. Native deduplication distinguishes machines with the same event
  ID; recreated windows receive the scoped one-shot route.
- Both toast actions and native navigation enter the real Brief route. It
  selects the target through the shared Space navigator, hides document content
  during the handoff and replaces the notification URL without waiting for SSH.
  Missing/invalid targets use the existing themed Alert and an explicit button
  for the current Space; they never silently substitute its document. A later
  footer selection wins over a pending notification-triggered connection.
- Notification URLs do not overwrite the outgoing Space's retained working
  view. Producer deduplication is bounded and account-session/Space/locale-scoped;
  the exact durable artifact date and generation timestamp must match the hint.
  Old-account toast callbacks are inert, and a disposed verification read cannot
  publish into a replacement account. Notification routes contain no endpoints,
  tokens, or credentials.
- Fifty-four focused notification, Brief, cache and retained-view tests pass.
  The extended Brief Electron fixture uses the actual main-message navigation
  subscriber, shared Space navigation, route, provider, notification consumer
  and toast store. It covers wrong-account/removed/missing targets, two machines
  with identical artifact timestamps, duplicate/stale/failed hints, toast clicks
  after a Space switch, late activation, and an account change during a held
  verification read followed by notification delivery for the new account.
  The existing Space renderer regression also passes. The unavailable notice
  was visually inspected; as in earlier checks, this fixture additionally
  mounts the launcher for date consistency, not as a proposed page layout.
- The pre-change native tests reproduced missing target parameters, cross-Space
  deduplication and stale-account clicks. The first renderer test reproduced the
  wrong machine's document; its socket fixture initially needed the fake remote
  transport connected before it could exercise real event callbacks. A later
  selector-quoting error was corrected before the final passing renderer run.
- Desktop TypeScript has 29 existing diagnostics, with no new diagnostics; the
  former Brief event-state mismatch is gone. An unrelated native-wiring source
  assertion still expects `pendingKinds[index]` in NewChatPage, while unchanged
  HEAD already reads `pendingDeferredByChatId[key]`. These checks do not establish
  real OS notification delivery, live SSH, hosted services, or installed builds.
  The overall goal remains open: Brief settings drafts/saves and generation
  controls, retained page selections, hidden-pane work, remaining machine-owned
  issue emitters, and full running-Desktop/SSH acceptance still need work.

### Retained Memory and Marketplace controls

- The existing account-session Space view store now owns Memory document/index
  layout choices and Marketplace search, categories, catalog source/type and
  explicit project selection. Each collection is bounded to 100 entries. Space
  removal prunes its controls; project removal clears only that project's Memory
  choice or Marketplace destination. Runtime responses remain in React Query.
- Memory restores the selected note on Space return and page reopen, including
  independently owned project panes while another machine is active. Expired or
  missing index data does not erase the selection. Once an index arrives, file
  reads use only listed paths; an invalid default or removed selection falls
  back to an actual index member.
- Marketplace retains controls across route unmount but remounts transient state
  on account/Space handoff. Pending debounce timers cannot submit another
  machine's search, and open install/details dialogs do not follow the user into
  the replacement Space. No installation payload or pending mutation is retained
  in the view store.
- The real-renderer test reproduced both the Memory reset and Marketplace search
  leakage before implementation. Its Settings reopen initially selected the
  fixture's default Personalization section, and a new MCP selector used the
  wrong label; both test actions were corrected before verification. The full
  Space renderer fixture now passes category/filter/project restoration,
  debounced search ownership, account reset, project note reopening, offline
  expiry/reconnect and removed-file fallback. Fifty-four focused tests pass.
- The retained-dock, Brief notification/navigation and shell-health Electron
  regressions also pass, for four passing native renderer fixtures in this
  increment. The shell builds still emit the existing spreadsheet-module
  browser-externalization and Lottie eval warnings; unexpected renderer errors
  fail their tests.
- Desktop TypeScript matches the prior 29-diagnostic baseline byte-for-byte.
  The saved Memory view was visually inspected in the isolated Electron fixture.
  These are fake-transport checks, not live Desktop/SSH validation. Remaining
  page preferences, hidden-pane polling/render cost, Brief settings and generation
  controls, machine-owned issue emitters and full live acceptance remain open.

### Hidden outer Space and chat work

- Memory queries now inherit outer conversation/Space visibility. A hidden
  retained browser stops its index/document polling and invalidation-triggered
  reads, retains the chosen note, and refreshes eligible data when revealed.
  The real-renderer regression reproduced two extra requests in one polling
  interval before the visibility gate. This does not yet cover a Memory
  navigator or document tab hidden inside an otherwise visible chat pane.
- The Working indicator now pauses its elapsed-time timer and Lottie instance
  when its pane is hidden. Changing Lottie's autoplay flag alone does not pause
  an existing animation, so the component explicitly pauses/resumes its own
  instance. Elapsed time is recalculated from the original turn start on return.
  The indicator also stops animating when only its empty layout space remains.
- The initial hypothesis that hidden transcript rows continued rendering was
  not borne out: the real virtualizer removes them when their viewport is
  hidden. No extra streaming subscription gate was added. The regression keeps
  a second copy visible, verifies cumulative content updates in the keyed
  store and visible bubble, and verifies current/final content on hidden-pane
  return. The test setup needed an explicit remote reconnect after its logout
  cases; assuming a hidden virtual row remained mounted was also corrected.
  An earlier same-length replacement-text probe stalled its visible assertion;
  this increment verifies normal cumulative streaming, not arbitrary content
  replacement. That separate behavior still needs investigation.
- The test measured 54 Working DOM mutations in 1.2 seconds while hidden before
  the fix and zero afterward; it also verifies animation/timer resumption. The
  newly exercised scroll button exposed React 18 dropping the upstream boolean
  `inert` attribute. The default button renderer now normalizes that attribute;
  the native test verifies the invisible control is actually inert and emits no
  new renderer warnings. The existing VS Code SVG warning stays narrowly
  allowlisted, and the build still emits its existing spreadsheet/Lottie warnings.
- The ChatShell, Space/Memory and retained-dock Electron fixtures pass, alongside
  43 focused stream-store, scroll, cache and retained-view tests. Desktop
  TypeScript is byte-identical to the pre-change 29-diagnostic baseline, and
  `git diff --check` passes. These use temporary profiles and fake external
  transports; no live SSH, hosted model or installed app was verified.
- Next: propagate nested Memory navigator/document-tab visibility, continue
  remaining page-preference and Brief settings/generation work, audit remaining
  machine-owned issue emitters, and complete running-Desktop/SSH acceptance.
  The full Space experience remains open; this increment is not its completion.

### Nested Memory visibility and reconnects

- The workbench's Memory outlet now exposes its real Dockview visibility to the
  existing navigation/query owner. A tab keeps its portal when inactive; no
  separate response cache or polling owner was added. Closing the tab releases
  its registration and visibility subscription.
- Memory navigation and document visibility are independent. A visible tree
  refreshes its index, while a visible document also refreshes the index needed
  to validate its selected path and links. Both inherit the tools shell and
  outer Space/chat visibility. Hiding either consumer stops its new reads and
  polling without discarding the selected note or cached data.
- A new regression mounts the real ConversationMiniDock, SecondarySidebar,
  WorkspaceMemoryPanel and cached queries. It reproduced a hidden document
  making an extra request before the fix. It now verifies visible-tree polling,
  hidden-document suppression, fully hidden polling/invalidation suppression,
  a document with its navigator hidden, tools-shell collapse, outer visibility,
  retained draft/outlet identity, close/reopen, and an endpoint replacement while
  hidden followed by reading the same note from the new Runtime.
- Fixture corrections were needed for the Todo tool identifier and API, and for
  Dockview detaching inactive DOM and automatically selecting Memory navigation
  on tab activation. These were test assumptions, not product fixes. The final
  Memory fixture passes with external traffic blocked and a temporary profile;
  the existing Space and retained-dock fixtures and 23 focused cache/settings
  tests also pass. TypeScript remains byte-identical to the pre-change
  29-diagnostic baseline.
- The shared ChatShell recovery/hidden-streaming and Space-health Electron
  regressions also pass, bringing this increment to five passing native
  renderer fixtures. Their parallel runs reached the 90-second deadline;
  serial reruns passed in about 50 and 53 seconds. The existing spreadsheet
  externalization and Lottie build warnings remain. These checks use fake
  external transports, not a live SSH connection or an installed app.
- This is one part of the broader Space goal. Other hidden consumers, remaining
  page preferences, Brief settings/drafts/generation controls, machine-owned
  issue emitters, and full running-Desktop/live-SSH acceptance remain open.

### Brief settings retention and startup identity

- Daily Brief settings now separate the bounded server presentation cache from
  user edits retained in the account's Space view store. Route unmounts, Space
  switches and replacement endpoints keep the draft; background reads cannot
  overwrite it. Removed Spaces and account changes discard the appropriate
  drafts, while removing the last project does not discard machine settings.
- Offline and unverified replacement endpoints leave retained fields read-only.
  Model/Skill/MCP discovery is disabled offline. Integration picker dialogs are
  transient to the exact target, so selections cannot follow a Space switch.
  Copyable prompt fields retain normal contrast, rather than inheriting the
  disabled appearance of mutation controls.
- Saves cancel older reads and coalesce pending work by account and Space,
  including across form remounts. Completion checks exact target ownership and
  only clears the submitted draft. Source-toggle automatic saves use the same
  full draft and guard as explicit saves; failed writes retain edits for retry.
  Late completion neither writes another Space's cache nor recreates cleared
  account data or shows a success toast in another Space.
- Real-renderer request assertions found a separate startup bug: before main's
  Space snapshot arrived, the fallback local Space inherited supervisor readiness
  and requested local settings/integrations. The provider now keeps that
  placeholder disconnected. A held initial IPC response verifies no provisional
  local settings, Brief or integration requests before the saved remote selection.
- The Brief-settings renderer test verifies draft and integration-prompt return,
  page reopen, offline invalidation, changed endpoint, stale reads, rapid saves,
  failed-write retry, cross-Space and logout races, dialog closure, and startup
  identity. The normal-contrast assertion reproduced 0.6 opacity offline before
  the field fix and passes afterward; the updated offline screenshot was inspected.
  The Space switcher, Brief navigation and shell-health renderer regressions also
  pass. These four fixtures use temporary profiles with fake external transports.
- Sixty-one focused Space/Brief tests pass. Two source-string discovery checks
  were replaced by real request assertions rather than changed to new strings.
  TypeScript remains byte-identical to the prior 29-diagnostic baseline, and
  `git diff --check` passes. Existing spreadsheet externalization and Lottie
  build warnings remain; no live SSH or installed-app verification is claimed.
- Next: Personalization still keeps its draft inside an exact-target form, so
  switching Spaces or reconnecting discards it. Bring that remaining settings
  page into the retained-working-view contract, continue Brief generation and
  machine-owned issue audits, and complete full Desktop/SSH acceptance. This
  increment does not complete the broader Space experience.

### Retained Personalization drafts

- Personalization now keeps only user-edited tone/instruction fields in the
  account's bounded, session-only Space view store. Switching Spaces, closing
  Settings, losing a connection, clearing server presentation data and replacing
  the endpoint no longer discard those edits. Server preferences remain in
  React Query; removed Spaces and account changes discard their view state.
- Read-only fields retain normal contrast and remain copyable. Cached data or
  a retained draft never enables mutations before the current query succeeds.
  Failed refreshes keep the draft with Retry; failed writes retain it across
  page unmount and allow a later save. Reset explicitly discards only the local
  draft, including offline, without writing to the Runtime.
- Pending saves are shared by account/Space across form remounts. Returning
  during a save shows the submitted draft and Saving state instead of allowing
  a duplicate request. Exact-target completion guards prevent stale feedback;
  reference-checked draft acknowledgement cannot clear newer user edits. A
  verified matching read acknowledges a save that finished while the form was
  closed. Existing stale-read and logout cache-isolation checks still pass.
- The renderer regression first reproduced saved server text replacing an
  unsaved draft on Space return. New checks cover tone and instruction return,
  page reopen, cache removal, failed/new-endpoint reads, failed-write retry,
  normal offline contrast and offline Reset without a request. The existing
  save-button selector needed to accept the real Saving state on return; that
  failure was a test assumption, not a product defect.
- Cache removal/replacement also exposed a React render-phase warning. A
  temporary stack trace confirmed the shared presentation-cache listener was
  notifying the outgoing form synchronously during query construction. It now
  uses React Query's batched observer-notification mechanism. Tracing was
  removed; unexpected renderer warnings remain test failures.
- All five isolated Electron fixtures pass: Space switching/Settings/catalog,
  Brief settings, Brief document/navigation, retained docks, and nested Memory.
  Sixty-six focused tests pass. TypeScript is byte-identical to the previous
  29-diagnostic baseline, and `git diff --check` passes. The offline form was
  visually inspected. These use fake external transports and temporary profiles;
  existing spreadsheet/Lottie build warnings remain, and no installed app or
  live SSH connection was verified.
- The broader goal remains open. Audit the remaining machine-owned issue
  emitters, Brief generation controls and other runtime-scoped page preferences,
  and complete full Desktop/SSH acceptance.

### Space-aware startup and inventory recovery

- A held initial Space read reproduced a disconnected-local-machine warning
  before the saved remote selection was known. The same provisional identity
  could show local projects and a local gateway outage toast. Startup now has an
  explicit inventory-ready boundary, distinct from machine connection health.
- SpaceProvider exposes readiness, loading and retry directly from the existing
  React Query inventory. It does not create another cache. Missing inventory
  cannot activate a Space, connect a machine or save its appearance. Project
  activation and startup restoration wait for a real snapshot. Navigation does
  not record the placeholder as a visited machine.
- The themed shell stays present: neutral Loading Spaces replaces provisional
  machine content, sidebar rows use existing skeletons, and machine actions are
  unavailable. Failed reads use an inline alert with a shared, deduplicated Retry;
  they never offer Restart Runtime. Settings keeps account, shortcuts and other
  app-only controls available. Connection notices and the local network toast
  wait for real machine identity.
- A known snapshot remains usable during background inventory refresh/failure.
  The actual settings input stays mounted with its unsaved draft, and verified
  Runtime capabilities remain unchanged. A newer pushed selection cancels the
  old inventory read; releasing that old response cannot switch the user back.
- Native checks reproduced both incorrect startup warnings before the fixes.
  They now cover initial loading/failure, repeated Retry, no premature project
  activation or machine requests, app settings access, sign-out confirmation
  cancellation, background refresh failure and a late snapshot after a switch.
  The error state was visually inspected at a 920px content width. Five isolated
  Electron fixtures passed: Brief settings, Brief document/navigation, retained
  docks, shell health and Space switching. A further Daily Brief cold-start
  check passes with the initial inventory deliberately held: its route and
  launcher stay unmounted and send no Brief request before the saved machine
  arrives. These use temporary profiles and
  fake external transports; installed-app/live-SSH acceptance remains open.
- The 66 focused Space/Brief tests pass. An expanded run passed 126 of 130:
  four existing source-string assertions expect old composer, GitLab picker,
  SSH terminal and file-tree implementations. Three asserted patterns are also
  absent from `origin/master`; the picker expectation still targets the earlier
  per-page connection selector. Those tests and their production targets were
  not changed in this increment. TypeScript retains the previous 29 diagnostics
  with only layout line-number shifts; `git diff --check` passes. Shared build
  warnings for spreadsheet externalization and Lottie remain.
- Next: continue the remaining machine-owned issue and page-state audits,
  replace obsolete source assertions with behavioral coverage in their owning
  flows, and complete full Desktop/SSH acceptance. This improves cold startup
  and recovery; it does not complete the broader retained-Space experience.

### Space-owned GitLab import

- The real-renderer test reproduced loss of the initial import route on the
  first Space switch. Safe Add Project route/step retention now uses the same
  navigation owner as other pages, including when the first route resolves
  before the Space inventory. Search and clone-location edits are retained per
  machine in the bounded account-session view store, never in durable storage.
- GitLab status, project lists and cloned-project badges use the shared
  account/Space/resource cache with endpoint/generation-bound queries. Disconnect
  and failed replacement-endpoint reads preserve presentation data. Import
  requires current verified data; reconnect does not treat a placeholder as
  authorization. One refresh notice replaces duplicate raw query warnings.
- The raw-token continuation checks current selection, mount, account and
  connection before dispatch. IPC carries the expected account and endpoint;
  main verifies them before sending credentials. A queued import never reconnects
  a disconnected machine. Clone requests and navigation are guarded separately:
  already-dispatched work may finish without pulling the user away from a newer
  Space or page. Shared mutation state prevents duplicate imports after a
  remount and explains the in-progress operation.
- Local clone attachment no longer calls the focus-changing initialization
  path. Registration checks its owner again before persistence; expired accounts,
  same-port local restarts during the clone, and changed SSH generations cannot
  attach a stale result. An existing clone is preserved on attachment failure.
  Successful current imports open immediately without waiting for catalogue
  refresh. Credentials never enter query caches or the view store.
- Validation: 69 focused tests and all 39 orchestrator lifecycle tests pass.
  The new isolated Electron import fixture and the existing Space navigation
  fixture pass. Import checks cover warm return, offline state, changed endpoint,
  failed refresh/retry, retained clone badges, token/clone races, new accounts,
  duplicate prevention, immediate successful navigation and a 760px-wide view.
  The narrow cached-state screenshot was inspected. All external traffic is
  blocked in these fixtures; this is not installed-app or live-SSH validation.
- Obsolete GitLab source-string assertions were replaced by those behavioral
  checks. Two unrelated existing workspace source assertions still fail (SSH
  terminal and Files tree). TypeScript retains the same 29 diagnostics as the
  preceding baseline. No commit, push or dev-app restart was performed.
- The local-generation gap noted during this increment is addressed in the
  following section. Remaining audits include exploration/folder creation
  completion ownership, background import
  outcomes after leaving the page, MR Hub and other machine-owned page state,
  issue emitters and full Desktop/SSH acceptance. The overall goal remains open.

### Local Space reconnect and cache authority

- Same-address restart tests reproduced two unsafe boundaries: main's Space
  snapshot advertised a retained recovery URL as connected, and the renderer's
  host-state overlay could re-enable imports after the Space was revoked. The
  local Space also published generation zero for every daemon incarnation.
- The orchestrator now projects its verified local connection and operation
  generation into the same Space snapshot used for remote machines. It publishes
  changes after installing/revoking renderer credentials and before the matching
  host-state patch. Unrelated state patches do not churn Space queries; no live
  endpoint or generation is added to durable Space records.
- Host state can conservatively disable local access but cannot resurrect a
  revoked Space or substitute a different URL. A same-address restart retains
  the Space's catalogue and clone-location draft, while the new generation
  fetches independently and cached success cannot enable imports.
- Main also checks the submitted local generation before sending import
  credentials. An IPC request queued against the previous daemon is rejected
  even when its URL is unchanged. Already-dispatched clones keep the existing
  guarded attachment and preserve-on-failure behavior.
- Validation: the new lifecycle and queued-import regressions failed before the
  fixes and now pass. Seventy focused tests, all forty orchestrator lifecycle
  tests, and seven isolated Electron fixtures pass (import, Space navigation,
  shell health, Brief settings/document, retained docks and nested Memory).
  TypeScript retains the same 29 diagnostics as the preceding baseline after
  normalizing line/column shifts; `git diff --check` passes. The native fixtures
  use fake external transports and temporary profiles, not installed-app or
  live-SSH validation. Existing spreadsheet/Lottie build warnings remain.
- Follow-up evidence: `MrHubPage` still remounts `MrHubSpacePage` per Space,
  keeps scope/perspective in component state, keys GitLab status/detail reads
  by URL without account/generation, and replaces the entire page with a waiting
  spinner when no endpoint exists. `MrListPanel` likewise keys list reads by URL,
  scope and search. These are remaining ownership/retention gaps, not covered by
  the local-generation fix. The following increment addresses retained MR reads
  and initial action guards; the wider action audit remains open.

### MR Hub retained discovery and review

- Regression fixtures reproduced lost search/scope preferences on a warm Space
  return, a disappearing disconnected list/review, and unreported failed
  refreshes. Discovery controls now live in the account's bounded Space view
  store. Review section, diff layout and selected path are separately keyed by
  Space, project/MR and perspective. Only user choices enter that store, not
  server responses or connection credentials.
- GitLab status, lists, details, changes, review discussions, risk hints,
  approvals, pipeline status and job logs use the shared in-memory Space query
  cache. Actual requests remain account/Space/generation-owned. A replacement
  endpoint verifies status and selected detail before child reads/actions resume.
  Offline tabs keep saved content without requests and never use cached metadata
  to enable feedback/approval actions. Saved list searches are explicitly limited
  to previously loaded rows, not complete offline GitLab results. Refresh failures
  keep the rows and expose retry; unverified review content is labeled read-only.
- Native tests also reproduced a late reply completion erasing the disconnected
  draft and an approval button using the previous account on the same URL.
  Reply/resolve completion now requires its original mounted, verified owner.
  Action-panel identity/approval reads use the same cache boundary; approval
  needs a fresh response. Comment/merge/approval completion and bot polling
  reject a departed owner, and a confirmation cannot authorize a later Space.
- Validation: the fake-transport Electron fixture passes for independent
  machine controls, actual recency/name sorting and collapse, warm tab return,
  offline feedback/job logs, replacement endpoints, failed list refresh, late
  reply completion and same-URL account replacement. The focused MR/cache/view
  suite has 133 passes and three remaining legacy source-text failures. Their
  expected composer class and single-quoted review-action patterns are also
  absent in the checked local `origin/master` at
  `e70e282503e577164be0c0556c9511c44c7ae503`. No new TypeScript diagnostics;
  fixing the MR route's trailing slash removes three existing diagnostics,
  leaving 26 elsewhere. This is not full Desktop/live SSH or deployed evidence.
- The project-aware design check reports no findings for the page, list and tab
  files, but manual review of the 1200px native fixture still shows cramped tab
  labels caused by the fixed action rail. The responsive layout increment below
  addresses that finding.
  Also open: checkout/agent-launch asynchronous ownership, token replacement
  forms, module-level MR chat/pipeline registries, full diff/editor interaction
  coverage, and remaining cached-leaf refresh/error copy. The full Space goal
  remains active; this section does not close the acceptance requirements above.

### Adaptive MR Hub work area

- The work area now measures its own available width, including width lost to
  the app sidebar. Wide content shows discovery, review and actions together;
  medium content keeps discovery beside a Review/Actions switch; narrow content
  switches between List, Review and Actions. Selecting a row opens Review.
  Header controls and unresolved-comment navigation wrap instead of squeezing
  the primary review-tab labels.
- Pane preference belongs to the bounded, account-scoped Space view store.
  Resizing and pane changes hide existing content instead of remounting it:
  the review textarea and draft survive, and a width breakpoint follows the
  currently focused pane rather than hiding an editor behind an old selection.
  Layout changes make no MR writes, do not change endpoint authority, and add no
  animation or per-pixel React state updates. Existing generation-bound action
  remounts on reconnect remain intentional.
- Native regressions first reproduced clipped labels (41px for a 55px label)
  and a resize hiding the focused reply. The isolated Electron fixture now
  checks 560/860px content inside a larger window, medium/wide windows, all pane
  access, no horizontal page overflow, mounted-draft identity, native arrow/Enter
  navigation and focus visibility, reduced motion, real Space light/dark theme
  application, and independent warm-return pane selection. Fixed-column source
  assertions were removed in favor of this
  rendered evidence. Fixture transports are fake and external requests blocked;
  this does not establish full-shell, installed-app or live-SSH acceptance.
- Validation: the focused MR/cache/view suite reports 132 passes and the same
  three previously recorded legacy source-text failures (135 tests). TypeScript
  retains the same 26 diagnostics after normalizing line/column shifts. The
  project-aware design review finds no issues in the three changed UI files;
  wide/medium dark and compact light renderer screenshots were also inspected
  manually after color transitions settled. The final native regression passes.
- Remaining: full diff/editor interaction in narrow layouts, retained drafts
  across page/Space unmounts, checkout/agent-launch completion ownership, token
  forms, module-level MR registries, and the broader Desktop/SSH acceptance
  requirements above. The overall goal remains active.

### MR checkout ownership

- A delayed GitLab-token response previously dispatched checkout even after
  leaving MR Hub and returning. Checkout now captures its mounted account,
  Space, connection generation and MR before awaiting credentials. Page exit,
  Space selection, account replacement and same-address daemon replacement
  revoke that action; returning later does not revive it. Repository probing
  also stops after its owner leaves, and late checkout/worktree/removal results
  cannot install a new destination or invalidate another owner's view.
- Checkout start and removal now carry the verified account/endpoint/generation
  through Desktop IPC. Main validates its own current authentication session and
  connection before forwarding credentials or dispatching a Runtime mutation.
  These operations no longer reconnect a retired host. Owner metadata stays in
  Desktop, not the Runtime Git request. A completed operation on a superseded
  owner is preserved on the original machine, without automatic retry/removal.
- The renderer also reproduced a short-lived enablement of agent actions using
  the previous checkout path after reconnect. Checkout destination state is now
  bound to the verified review owner during render, before discovery effects
  run. The checkout card uses the chosen Space name rather than a legacy SSH
  label. Its redundant target query and write-only destination map were removed.
- Validation: failing main-service and native renderer regressions were observed
  before the fixes. The isolated Electron fixture now passes for delayed-token
  cancellation across page/Space/account/generation changes, successful checkout
  and opaque-ID removal with exact owner payloads, preserved in-flight work,
  correct Space naming, and no transient stale-destination action enablement.
  Main checkout/import tests pass 13/13. The broader MR/cache/view/checkout/import
  run passes 145/148; the same three previously recorded legacy source-text
  failures remain. TypeScript still reports the same 26 diagnostics after
  normalizing source positions. This uses fake credentials/transports and a
  temporary Electron profile, not an installed-app or live-SSH validation.
- Still open: the agent launcher's automatic local-workspace warm-up and
  account-unscoped MR chat registry; ownership throughout agent launch/token
  synchronization; main-process ownership of the existing repository-worktree
  creation path; retained drafts and the broader acceptance requirements above.
  This increment does not establish completion of the full Space goal.

### Explicit, Space-owned MR chat launch

- A native regression reproduced viewing a local checkout calling
  `initWorkspace`, `activateWorkspace` and stream-session activation without
  a user launch action. The automatic workspace-prefetch module was removed.
  Launcher discovery now reads the active Runtime's workspace catalogue and the
  selected checkout's chats; it never initializes a project or takes focus.
- The renderer-global/sessionStorage MR chat registry was replaced by a pure
  lookup helper. Its results live in the existing bounded account/Space query
  cache, including endpoint generation. Old registry entries are ignored, not
  migrated into new authority. Cached results on a replacement connection must
  be verified before Continue is available. A lookup failure or timeout is not
  treated as proof that no chat exists; the UI offers read-only Retry instead.
- Launch uses an explicit `mrCheckoutAttach` IPC for checkout projects not yet
  attached to Desktop. Main verifies the account and connection, publishes local
  or remote navigation metadata without selecting a project, and carries an
  ownership predicate through remote registration/persistence. It never
  reconnects or falls back to another machine. Already-attached, verified
  projects avoid redundant attachment. Chat creation, hydration, pending action
  enqueueing and navigation all require the original mounted launch owner.
  Cancel invalidates the attempt rather than merely resetting its spinner.
- The launcher no longer reselects a Space, activates a runtime or transfers
  GitLab/Harness credentials between runtimes. It uses the already-connected
  Space for both lookup and chat creation. This does not change the separate
  main-process connection-time token provisioning policy, which still needs
  review as part of the wider Space ownership audit.
- Validation: the expanded isolated Electron fixture passes for passive viewing,
  ignoring a foreign legacy chat entry, route/Space/Cancel abandonment during project
  attachment, account replacement during chat creation, no late hydration/action
  enqueueing/navigation, successful local and remote launch, verified warm
  Continue without another creation, same-URL account cache separation, and
  read-only recovery from a failed chat lookup. Service/SSH tests pass 39/39;
  direct lookup tests cover workspace selection, no hidden registry hit and
  uncertain lookup timeout. The broad MR/Space/checkout/import/SSH run is
  170/173, with the same three previously documented legacy source-text failures.
  TypeScript retains the same 26 diagnostics with no new normalized errors.
  Fake credentials/transports and a temporary Electron profile were used;
  this is not installed-app, deployed or live-SSH evidence.
- The later Space-owned MR handoff pass below replaces the legacy prompt/action
  context store. Legacy chats are still
  rediscovered by their MR title convention within the verified workspace;
  durable MR association (including renamed/older chats) needs a separate
  Runtime-backed contract. The existing repository-worktree creation path,
  retained drafts and broader full-Desktop acceptance gates remain open.
  The complete Space goal remains active.

### Space-owned pipeline context

- A native regression reproduced an account switch passing the previous
  account's failing pipeline text into the new account's MR chat. The old
  project/MR-only digest map has been removed. The launcher now derives the
  digest from the exact account/Space/endpoint/generation query used by Build.
  No extra request, waiting step, or background digest-copy effect is needed.
- Failed, invalidated, refreshing and older-than-30-second data cannot enter
  a new launch context. A known MR head must match the pipeline SHA. An updated
  green or absent pipeline no longer depends on remounting Build to clear an
  old digest. Query eviction leaves no hidden pipeline-specific fallback.
- Validation: 33 focused pipeline/cache tests pass. The wider MR/cache/view
  suite passes 135/138, and including checkout/import/SSH reaches 173/176,
  with the same three known source-text failures;
  TypeScript retains the same 26 normalized diagnostics, with none added.
  The isolated Electron regression covers cross-account and cross-Space launch
  isolation, same-address Runtime replacement and reuse of verified own-Space
  data without a launch-time pipeline request. These are fake-transport checks,
  not live-provider or full-shell proof.
- That reconnect regression also reproduced a page crash when a scheduled
  checkout probe tried to capture an already-revoked owner during simultaneous
  account and connection replacement. Read-only probes now use a nullable
  capture and skip superseded work; explicit mutations retain throwing capture.
  The native test verifies discovery recovers and launch uses the current owner.
- The chat-ID/sessionStorage action-context handoff was addressed in the pass
  below, including its pending actions, retained log text, and asynchronous
  folder-rollup writes. Runtime chat create/update schemas do not
  currently accept MR association metadata; durable association needs a proper
  contract rather than another renderer bookmark registry.

### Space-owned MR chat handoffs

- A native regression reproduced a retained chat header displaying the previous
  account's MR reference after switching accounts. The global chat-ID map,
  sessionStorage context and window context-update event have been removed.
  The authenticated navigation session now owns a bounded, non-persisted handoff
  of explicit MR selections and action intents, keyed by Space/workspace/chat.
  Account replacement creates an empty handoff; removed projects are pruned.
- Only MR reference fields are retained, not fetched logs or folder rollups.
  The dispatcher derives those from verified matching query entries immediately
  before sending. The detached folder-rollup fetch and its late context writes
  are gone. Cold summary actions send immediately using the existing prompt's
  context-discovery instructions; warm actions reuse verified file context.
- The visible chat captures the current account/Space/endpoint generation.
  Pending actions also require their original Space-selection capability, expire
  after 30 seconds and are consumed atomically. Hidden panes cannot auto-send;
  leaving and returning to the Space does not revive abandoned actions. Plain
  Continue does not replay an action. Explicit follow-ups capture a fresh owner.
  The MR header, empty-state actions and follow-up chips subscribe to the owning
  handoff rather than a bare chat ID or global window event.
- Validation: failing native account-isolation and unit expiry regressions were
  observed before fixing. Four direct tests cover session/Space/project/chat
  isolation, one-shot consumption, superseded selection/connection rejection,
  bounded references, pruning and expiry. The expanded Electron MR regression
  passes for real dispatch, StrictMode, colliding chat IDs, live checkout/chip
  updates, hidden panes, abandoned actions, verified pipeline/file reuse and no
  extra context requests. The full ChatShell recovery fixture also passes with
  the same Space navigation provider used by the app. External transports are
  fake; these are not installed-app or live-SSH checks.
- The broad MR/Space/checkout/import/SSH suite is 176/179, retaining the three
  known source-text failures. Two old structural expectations were removed or
  narrowed in favor of rendered behavior checks. TypeScript remains at the same
  26 normalized diagnostics. Durable MR association across restarts, main-owned
  repository-worktree creation and the full Desktop/SSH acceptance gates remain
  open. Review drafts are addressed in the next pass below. The overall Space
  goal is not complete.

### Retained review drafts

- Native regressions reproduced losing a reply on page exit and silently
  carrying an inline draft to a different selected file. Both editors now use
  the account-session Space view store. Draft identity includes Space, project,
  MR and discussion/file; the collection retains at most 100 recently edited
  drafts and is pruned on Space removal. No review responses, credentials or
  live connection metadata are copied into the draft store.
- Replies retain their resolve choice. Inline comments retain body, line,
  anchor text, side and the commit the user reviewed. A changed displayed diff
  requires explicitly resetting the old location before posting, while keeping
  the comment text. This guards known diff changes, not a server-side
  compare-and-swap against commits arriving after the request starts.
- Offline drafts remain editable; Send is still tied to the verified current
  account/Space/endpoint generation. React Query owns pending submissions
  across remounts and prevents duplicate sends. Confirmed success clears only
  the exact submitted snapshot; newer writing and replacement accounts remain
  untouched. Errors keep text for correction/retry. Closing the editor keeps
  the draft; Discard clears it explicitly. Nothing auto-posts on reconnection.
- Another native regression showed an off-page post leaving the original
  discussion cache fresh. Confirmed completion now invalidates that exact
  scoped query without issuing a background request. The next visit verifies
  the discussion again. UI refresh/success feedback still requires the original
  mounted action owner. Retention is limited to the signed-in app session and
  intentionally does not introduce browser-storage persistence.
- Validation covers the real editors in the isolated Electron fixture with
  fake external transports: route/Space/account changes, offline editing,
  changed diff anchors, in-flight remounts, failed/current/late submissions,
  explicit discard and off-page cache invalidation. Direct store tests cover
  ownership, newer-edit protection, field allowlisting, capacity and pruning.
  The native regression passes; the wider MR/Space/checkout/import/SSH run is
  178/181 with the same three pre-existing source-text failures. TypeScript
  retains the same 26 normalized diagnostics, with none added. One stale
  Reply-file-location assertion was replaced by the rendered interaction checks.
  Full installed-app/live-SSH acceptance, durable MR/chat association and
  main-owned repository-worktree creation remain outside this completed pass.
  The overall Space goal remains active.

### Reachable retained diff selection

- Small reviews no longer clear their selected file on tab remount or a refreshed
  change list. Both small and large reviews retain the file that makes a saved
  inline draft reachable. Missing presentation data does not erase the choice;
  an available change list validates it before exposing an actionable comment
  target. Removing a file cannot silently attach its draft to a replacement.
- The installed file-tree hook destroyed its controller during React Strict
  Mode effect replay, causing the first selection to be lost. The shared tree
  surface now keeps one model across that replay, with final disposal deferred
  by one microtask and cancelled by a renewed mount generation. Normal DOM
  detachment still belongs to the library. A real unmount disposes the model
  exactly once; no new global model registry or persisted tree data was added.
- A rendered narrow-layout check reproduced an open draft collapsing the diff
  title to zero width and covering its file count. The existing Card and
  ToggleGroup now compose a wrapping toolbar: the open editor takes its own
  full-width row; the closed comment action remains in the toolbar. No shared
  component styles, themes or connection behavior changed for this fix.
- Validation: observed failing native selection/lifecycle and toolbar-overlap
  regressions before their fixes. The complete MR fixture passes with real tree
  selection, tab and endpoint changes, missing cache, removed files and a large
  review. Layout assertions require nonzero visible controls, pointer hit
  targets, unobscured title/count and viewport containment at 560, 840, 1020 and
  1440px content widths. This replaces the weaker bounds-only check that could
  accept hidden elements. The narrow rendered screenshot was inspected.
- The isolated Source Control regression also passes. The wider MR, Space,
  checkout/import, SSH lifecycle and tree-helper run is 183/186 with the same
  three known source-text failures. Desktop TypeScript has the same 26
  normalized diagnostics, none added or removed. These checks use fake external
  transports, not live GitLab comments or SSH; full Desktop/live-SSH acceptance
  and the broader outstanding Space work remain open.

### Space-owned worktree creation

- Reproduced the old sidebar race in the real renderer: completing a held remote
  worktree creation after switching to Appearance on another Space navigated back
  to the created project's New Chat. Creation now captures its account, Space
  selection and verified endpoint generation; every post-commit UI step rechecks
  that ownership, including navigation after asynchronous cache refreshes.
- Worktree IPC requires the initiating account and Runtime URL/generation. Main
  pins the Git transaction to that verified target without reconnecting. Local
  attachment no longer initializes/selects a workspace; local and SSH attachment
  carry a persistence guard. A superseded attachment never rolls back a committed
  Runtime folder and retains the recovery path in its error.
- Sidebar local/remote actions, MR worktree creation and worktree-backed New Chat
  pass the same ownership contract. New Chat uses the creation Runtime directly
  instead of activating a workspace again during allocation. Queued setup checks
  ownership before allocation, preparation and sending; a stream already admitted
  before a Space switch remains owned by its original target.
- Native Space regression passes for local/remote creation followed by a Space
  switch, connection replacement or account change, plus the current-success
  path. The MR renderer regression also passes with the shared action-owner hook.
  Focused lifecycle tests cover invalid owners, disconnected targets, same-URL
  restarts, replaced URLs/sessions and preserved committed folders. Submission
  tests cover revoked setup and the existing optimistic admission/retry behavior.
- Desktop TypeScript retains the same 26 normalized baseline diagnostics, none
  added or removed. These tests use controlled external transports, not live SSH
  or a full New Chat UI interaction. The Mac remains locked, so full running-app
  inspection is still unverified; the overall Space goal remains active.
- This pass finishes with 98 focused tests passing and both native Space/MR
  renderer suites passing. The isolated `Cairnly Dev 0437 Spaces` process was rebuilt
  and restarted with main/preload watching; renderer `localhost:5174`, Runtime
  `54327` readiness and Desktop MCP publication were verified. The existing
  Runtime and other worktree's Desktop were left running. These startup checks
  do not replace the remaining live visual and SSH acceptance gates.

### Space-owned chat and starter-pack creation

- Ordinary New Chat now captures the same account/Space/endpoint lease as
  worktree creation. It does not activate a project during allocation, publish
  a superseded response into chat state, or send after queued setup is revoked.
  A different Space/account/connection gets its own submission session and busy
  state; already-admitted streams keep their original target.
- Default/starter-pack IPC no longer boots a Runtime or changes project focus.
  It validates ownership before filesystem work, template application,
  registration and skill installation, retains category metadata and preserves
  partially written folders with a recovery path. All three callers—New Chat,
  Add Project and Daily Brief—pass the initiating owner and guard completion.
- Real-renderer tests reproduced two first-project regressions: an inventory
  publication revoked New Chat's own pending submission and Daily Brief's own
  navigation. Automatic New Chat selection now waits while submission is pending;
  the Brief action captures its project without treating registration as a new
  action owner. Explicit Space/account/endpoint changes still revoke queued work.
- The focused ownership/lifecycle/cache run passes 145 tests. Add Project's native
  renderer test covers Space switch, endpoint replacement, account change and
  current success. New Chat, Daily Brief and existing chat recovery also pass
  their complete native suites, including delayed first-project publication.
  Six older source-contract failures remain in the broader
  New Chat/workspace suite; obsolete creation-order assertions were replaced by
  executable IPC and renderer coverage, not rewritten to match source text.
  TypeScript retains the same 26 normalized diagnostics with none added.
- Remaining gates include the full running Desktop and live SSH, further
  machine-owned query coverage (including starter-pack/composer metadata), and
  late prompt-acknowledgement/account-lifetime auditing. The Mac is still locked;
  native fixtures use controlled external transports and are not live-app proof.

### Shared starter-pack cache and late prompt replies (2026-09-28)

- Add Project and New Chat now use one `useWorkspaceTemplates` query contract:
  stable account/Space presentation, endpoint-generation validation, bounded
  in-memory reuse, and no offline fallback requests. Saved choices remain visible
  through disconnect and refresh failure, but cannot start creation until the
  current Runtime verifies its catalogue. English and Chinese status copy explains
  saved, reconnecting and failed-refresh states; retry shares the same query.
- Force-refresh no longer writes an endpoint-only cache entry. It deduplicates
  rapid clicks, observes cancellation, and ignores superseded view ownership.
  The real Add Project renderer reproduced disappearing choices before the fix,
  and now passes disconnect, same-address replacement, delayed old refresh,
  warm return, account isolation, failed refresh and successful retry checks.
  Its 700px offline layout was captured and visually inspected without overflow.
- New Chat's real renderer also reproduced the disappearing-choice bug. It now
  passes the same retained-choice/account boundary and verifies that a selected
  pack cannot start setup while its replacement Runtime is still being checked.
  Separately, a rejected prompt acknowledgement previously restored a draft into
  another account. It is now guarded by account and registry session: Space-only
  switching preserves retry, while logout/relogin (including the same account)
  revokes the old write and prevents stale stream-state lookup.
- Current verification: both native renderer tests pass; 26 focused cache,
  retained-view and composer tests pass. TypeScript reports 26 diagnostics,
  normalized-identical before and after the New Chat cache wiring, with none in
  the shared hook or edited consumers. `git diff --check` passes. Native tests
  use fixture transports; this does not establish full running-Desktop or live
  SSH behavior. Composer metadata and selected-template replacement are covered
  by the subsequent passes below; the full Desktop acceptance flows listed at
  the top of this document remain open.

### Space-owned composer catalogues (2026-09-28)

- The actual model hook reproduced a retained remote pane losing its list on
  disconnect. Model, catalog MCP and composer-resolution queries now use the
  shared account/Space/resource/generation presentation contract. Existing chat
  panes pass their owning project; changing the active Space does not retarget
  a retained pane. Incognito models have their own cache identity.
- Model refresh now belongs to the shared query rather than a mutation writing
  an endpoint-only cache. It deduplicates concurrent refresh and checks the live
  machine/account plus cancellation before every follow-up request. Normal and
  forced reads cannot continue on a replaced endpoint or retired login.
- Cached model rows stay visible, explain why they are read-only, and offer
  refresh when connected. Mouse/keyboard selection and effort controls remain
  disabled until verified. The native picker test reproduced stale selection
  before that guard. New Chat/default-setting reconciliation, Brief generation
  and MR launch use verified models, never retained display data.
- The expanded native regression covers disconnect, failed replacement,
  same-address restart, changed endpoint, warm return without duplicate reads,
  incognito/account isolation, late forced refresh, same-account relogin,
  removed Space and logout. Real New Chat, Brief, Brief settings, MR and Space
  renderer suites also pass with fixture transports. The separate core run
  passes 39 tests; three older composer source-pattern assertions fail because
  their expected patterns are already absent from HEAD. TypeScript retains the
  same 26 normalized diagnostics, with none added by this work.
- These are renderer/fixture checks, not live SSH or full installed Desktop
  acceptance. Workspace-installed tool/skill inventories, selected-template
  catalogue replacement and the full running-Desktop flows remain open. The
  goal is not complete.

### Installed capability retention (2026-09-28)

- The composer regression reproduced automatic model/effort normalization from
  read-only cached models. Both effects now wait for verified model data. The
  actual-composer Electron test passes with the guard and verifies normalization
  resumes after verification.
- Installed MCP, skill and workspace-prompt queries now use the shared
  account/Space/project/generation boundary. The test first reproduced raw MCP
  credentials entering React Query; only aliases and display metadata now enter
  the installed-server cache. Marketplace uses the same safe projection.
- Tools & Skills retains its owning machine's inventory through disconnect and
  failed refresh, explains the read-only state and provides connected refresh.
  Cached data cannot toggle tools, enter slash suggestions or add Brief
  integrations. The dialog shares the composer's skills query and follows its
  project, not whichever Space happens to be active. Its content scrolls inside
  a bounded-height dialog; a 560x520 window test reproduced the previous overflow.
- The native inventory test covers credentials, owning-machine queries,
  offline/verification gating, warm project reuse, root/project isolation,
  account changes, late refresh, replacement URLs, same-address restart, failed
  refresh/retry, removed projects and logout. It also verifies disconnect-before-
  repaint action revocation, coalesced refresh and scrolling to saved skills in
  the fitted dialog. Actual composer, model picker, New Chat, Brief-settings and
  Space/Marketplace renderer regressions pass (five additional tests). These
  use fake transports and disposable Electron profiles, not live SSH.
- TypeScript retains 26 normalized-identical diagnostics. The combined core and
  composer-source run is 67/69: two older source-regex assertions still demand
  the previous rejected-draft branch and model-refresh helper call. Neither
  owning source path was changed by this inventory work; behavioral replacements
  are covered by the New Chat and composer metadata native suites rerun in this
  pass. Do not describe this broader source-contract suite as green.
- Remaining acceptance work includes selected-template catalogue replacement,
  stale preference-save completion ownership, prompt submission's cached-model
  fallback, and the full running-Desktop, live connection and narrow-shell flows
  listed at the top. The submission path still derives `llm_id` and effort from
  the displayed model list; automatic-normalization guards do not prove that
  path safe during catalogue verification. This completes the installed-inventory
  slice, not the overall Space experience goal.

### Submission intent and live shell acceptance (2026-09-28)

- The actual-composer regression reproduced Send replacing an explicit saved
  model and reasoning level with a cached fallback. Submission and the picker
  now preserve that choice while catalogue verification is pending. No new
  request or catalogue wait was added. The runtime remains responsible for
  validating it; an absent selection cannot use a cached default. A second
  failing assertion caught the picker saying “Select model” despite submitting
  the saved choice; its label now agrees with the submitted preferences.
- Live New Chat showed a second reconnect warning in Daily Brief beneath the
  Space notice. The real New Chat regression reproduced this. The launcher is
  now hidden for cold offline Spaces, but retained for saved briefs. The layout
  uses the same visibility decision, so hiding the banner also removes its
  layout offset. Reconnected/current catalogues resume normal selection.
- Verification: actual composer, model metadata/picker and expanded New Chat
  Electron tests pass. The focused Node run passes 36 tests. TypeScript reports
  the same 26 normalized diagnostics as before this pass; `git diff --check`
  passes. One intermediate New Chat build overlapped client-core's clean/build
  and failed import resolution; the complete rerun after the build passed.
- The full isolated app is now running as `Cairnly Dev 0437 Spaces`, with runtime
  `http://127.0.0.1:54327` and renderer `http://localhost:5174`. Its recreated
  manifest and logs are under `/private/tmp/cairnly-space-acceptance.RoEl0J`.
  `/health` and `/ready` passed, the approved hosted gateway/auth were reachable,
  and Desktop MCP published its connection. Native UI inspection confirmed
  signed-in New Chat, a populated local Marketplace with its project selector,
  restored Marketplace after returning from a remote Space, and retained
  Personalization settings when switching with Ctrl+Tab / Ctrl+Shift+Tab.
- The live remote Space keeps its project/page and shows one recovery notice
  with optional details; the cold Brief warning is gone after HMR. A successful
  remote connection is still unverified: bootstrap reports no locally staged
  linux-x64 runtime binary or canonical downloadable manifest. The duplicate
  explicit activation sequence observed here is addressed in the next pass.
  The local dev environment reports missing `safecmd` during automatic Brief
  tool execution, so normal live command execution is not validated here.
- The overall goal remains open: selected-template catalogue replacement,
  preference-save completion ownership, full connected-remote retention,
  narrow full-shell layout and the remaining lifecycle acceptance cases still
  require implementation or verification. This is not installed-app or
  cross-platform sign-off.

### Space-owned connection and project focus (2026-09-28)

- The running app reproduced two visible SSH sequences for one selection:
  `spaces:activate` failed, then the restored chat dispatched `activate-workspace`,
  which independently connected again. The real-renderer regression reproduced
  that extra dispatch before the change. Project focus now requires the active
  Space's connected, account/generation-owned capability and project membership.
  Recovery re-applies focus without navigating; late replies after disconnect
  cannot republish an old workspace session.
- Main project activation no longer has an SSH connector or reconnect fallback.
  Cold/disconnected projects return their session without taking focus. Retained
  relay URLs remain available for transport recovery, but session lookup marks
  known-disconnected workspaces disconnected. Tests exercise connected focus,
  cold/disconnected endpoints, stale host generations, logout, unknown projects,
  local-app Runtime isolation and superseded local registration.
- Startup restoration now connects through Space activation, not project focus,
  while immediately displaying the saved machine/page. Empty Spaces also restore
  without a folder. A second failing renderer regression caught pushed progress
  replaying empty-Space startup; restoration now uses the latest navigation
  callback without resubscribing its startup effect to each inventory snapshot.
- Verification: the expanded native Space suite passes, including retained
  catalogs/routes, keyboard status, failed activation, same-address replacement,
  stale focus replies, startup races and empty-Space progress. The focused Node
  lifecycle set passes 91/91. A wider run is 96/97: the remaining source-regex
  test in `lazy-ssh-runtime-registry.test.mts` searches for an old `addWorkspace`
  signature and misses the existing connected-registration branch; that service
  path was not changed in this pass. TypeScript remains at the same 26 normalized
  pre-change diagnostics. `git diff --check` passes.
- Restarted only this worktree's isolated Desktop; the Runtime stayed running.
  Health/readiness, app identity, renderer port 5174 and Desktop MCP publication
  were rechecked. The new `desktop-focus.log` under the dev log directory records
  one three-attempt sequence for the inspected remote selection, no subsequent
  `activate-workspace` connection, then the existing quiet background recovery.
  Native UI inspection confirmed the retained remote New Chat with one failure
  notice and return to the usable local New Chat. Missing linux-x64 runtime
  artifacts still prevent successful live remote-recovery verification.
- The wider Space-experience acceptance list remains open. In particular, this
  pass does not prove successful remote streams/pane retention, narrow layouts,
  installed builds, or all remaining template/preference ownership cases.

### New Chat selection recovery and usable narrow layouts (2026-09-28)

- The native renderer reproduced creation from a removed starter pack after a
  replacement catalogue succeeded. New Chat now checks current catalogue
  membership and cached-payload availability at selection and submission time.
  A synchronously started refresh also revokes admission before React renders.
- A removed choice retains its editable draft and shows the existing shadcn
  Alert with the pack name, machine name and a project-picker recovery action.
  Send and Enter cannot bypass verification, and same-connection refreshes now
  explain why the choice is temporarily unavailable. When the pack is restored,
  the warning clears and the retained prompt can create/send normally.
- A second reproduced defect retained the starter-pack choice across accounts.
  Its owner now includes account, Space and login-session identity; a reconnect
  keeps the choice, while a different owner is filtered before effects run.
- The narrow UI capture exposed the fixed upward translation hiding the Space
  and project selectors behind Daily Brief. The grid now respects content's
  minimum height and reserves that offset as padding within normal layout.
  Native checks cover the 620px surface, Enter recovery, Escape focus return,
  preserved editable text and successful sending after verification. The
  recovery screenshot was visually inspected; the selectors and notice remain
  visible without horizontal overflow.
- New Chat, Add Project and the ordinary composer native regressions pass. The focused
  catalogue-cache and submission-state tests pass 20/20. TypeScript retains the
  same 26 normalized diagnostics. The broader `new-chat-page.test.mts` is 4/6:
  source-shape expectations for activity subscription and Brief generation
  still fail; neither assertion covers the new behavior. The design review
  reports only the existing project-search autofocus warning. The original
  full-app, successful remote-recovery and retained-pane acceptance remains open.

### Space customization ownership and offline editing (2026-09-28)

- Space identity customization is local presentation, not a Runtime action.
  Inactive and disconnected machines can be renamed or restyled without
  activation, reconnecting or borrowing the active machine's capability.
- Save admission uses a synchronous guard; two submissions before React renders
  cannot write twice. Account changes and removal of the target Space dismiss
  its draft. Dialog lifetime guards prevent old successful or failed replies
  from closing or adding errors to a new opening. Current-save failures retain
  the editable draft and allow retry.
- The native fixture reproduced a signed-out crash when both account and draft
  were absent; the ownership check now requires a draft before reading its
  Space. It also exposed a test interaction selecting a closed Radix menu during
  its exit animation. The helper now selects the actual open menu, preserving
  the original account-isolation assertions rather than relaxing them.
- The full native Space fixture passes, including duplicate submission, account
  changes, late success/failure, signed-out rendering and inactive offline rename
  with failure/retry. TypeScript matches the 26 normalized pre-change diagnostics;
  no new diagnostics remain. Target-removal dismissal is implemented but is not
  separately exercised by this fixture. External traffic is blocked in these
  tests; they do not prove live SSH or installed-app behavior.
- A fresh screenshot of `Cairnly Dev 0437 Spaces` confirms the local New Chat shell
  and quiet footer. Native UI control still returns `noWindowsAvailable` when
  opening Settings, so interactive full-shell acceptance remains unverified.
  The app was not restarted in response to this tooling failure. The original
  Space-experience acceptance list, including successful remote recovery and
  retained live streams/panes, remains open.

### Retained-pane overlays and keyboard ownership (2026-09-28)

- The real composer reproduced three escaped-overlay defects: Tools & Skills,
  the model menu and the mode selector remained open after their owning pane
  became hidden. DOM retention alone cannot contain portalled controls.
- Conversation visibility now supplies a generic overlay-visibility scope.
  Shared Dialog, DropdownMenu and Select roots gate visibility during render
  and notify their state owner on dismissal. Both controlled model menus and
  uncontrolled attachment menus reset; returning does not reopen the old
  control. Outside the scope, the wrappers pass through the original Radix
  open/defaultOpen/onOpenChange contract unchanged. Drafts and streams are not
  disposed by overlay cleanup.
- A separate native regression reproduced Escape dismissing a sheet in a hidden
  Space. Bottom sheets now require a visible owner containing the key target,
  honor already-handled events and focus only that owner's composer. Unanswered
  sheets remain available on return; two visible split panes cannot consume
  the same Escape.
- The real-composer recovery fixture passes after these changes, including
  overlay dismissal, non-reopening and restored accessibility to the other
  visible pane. Native Space, dock-retention and sheet regressions pass; five
  existing approval/question checks also pass. TypeScript retains the same 26
  normalized diagnostics and `git diff --check` passes. Static review adds no
  finding in the new visibility scope or sheet handler; its shared-primitive
  focus/overflow flags refer to unchanged styling, not verified new defects.
- Popover, Tooltip, ContextMenu, Sheet and Drawer primitives are not covered by
  this pass. Sidebar-owned overlays outside conversation visibility also need
  a separate ownership check. Live SSH setup still requires approval to stage
  Runtime source and provision sign-in on the saved remote host; no remote
  source or authentication was copied. These local regressions do not complete
  the original live-runtime/full-shell acceptance list.

### Context previews and animation verification (2026-09-28)

- The real composer reproduced its read-only context-details popover remaining
  open after its owning pane became hidden. It now uses the existing visibility
  scope, closes without unmounting the chat, and does not reopen on return.
  This is applied to that read-only consumer, not every Popover: editable
  annotation forms need an explicit draft-retention contract before dismissal.
- The native regression now supplies actual usage data and exercises context
  tooltips, click-open details, and the transcript's compacted-summary preview.
  At that checkpoint the tooltip and summary dismissed in those tested paths,
  but the annotation work below exposed that summary dismissal depended on
  virtualized-row disposal. Assertions distinguish an open overlay from Radix's
  temporarily mounted closing animation. Sidebar-owned overlays remain outside
  this conversation-scope verification.
- The full real-chat recovery fixture passes, including retained background
  streaming, hidden-pane overlays and non-reopening. Context-indicator static
  review has no findings; TypeScript matches the same 26 normalized baseline
  diagnostics. These are isolated renderer tests, not live SSH acceptance.
- One fresh Space-fixture run failed the reduced-motion keyframe assertion.
  Two diagnostic reruns passed. The assertion now records media preference,
  committed Space identity and sampled keyframes on failure; production motion
  behavior was not changed without a reproducible cause. The intermittent
  failure remains open, as do the original full-shell/live-runtime requirements.

### Annotation drafts and retained transcript layout (2026-09-28)

- Whole-target, selected-text and saved-comment editors retain their local draft
  outside the popover portal. Hiding their owning pane immediately hides even
  the closing animation; return resumes editing. Read-only previews dismiss.
  Late preparation cannot reopen an editor after leaving. Duplicate submissions
  coalesce, failed staging leaves an inline retryable draft, and disposed owners
  cannot close or add errors to a replacement editor.
- The real ChatShell regression reproduced draft loss that the isolated editor
  could not expose: display:none caused the virtualizer to measure zero height
  and unmount its rows. Hidden layout observations now retain the last measured
  virtual window. They do not mount the entire transcript or create another
  transcript store. An 80-message rendered check verifies bounded row mounting,
  retained editor identity, draft text and reading position across hiding.
- Keeping rows mounted exposed two previous tests' dependence on row disposal.
  Hidden streaming bubbles now explicitly unsubscribe from visual deltas while
  the shared stream continues; revealing catches up. HoverCard uses the shared
  visibility contract, so summary previews close without destroying their row.
  The native test covers leaving both an open preview and a pending focus delay.
- Three native Electron suites pass: full annotation behavior, two-pane draft
  ownership, and real chat recovery/streaming/transcript behavior. The real chat
  test also verifies account replacement disposes an unfinished annotation.
  The older full annotation fixture now uses the real SpaceProvider with an
  offline IPC snapshot, fixing fixture drift without weakening its assertions.
  All external traffic is blocked; these are not live-SSH or installed-app proof.
- 34 focused annotation, stream-store and scroll tests pass. TypeScript retains
  the same 26 normalized baseline diagnostics. Static review has no findings in
  the changed annotation and chat-shell files; the HoverCard outline warning is
  unchanged primitive styling. Inline failure spacing was checked in Electron
  and a settled screenshot. No full-shell/live-runtime acceptance is claimed;
  the original completion list and intermittent reduced-motion check remain open.

### New Chat readiness and live Settings check (2026-09-28)

- Both the real running Desktop and the isolated New Chat renderer reproduced
  Send being enabled for a typed draft on a disconnected remote Space. The
  submit handler already rejected it, but the visible control was misleading.
  New Chat now passes its existing Space action capability to the composer's
  submission gate; draft editing and existing-chat queue behavior are unchanged.
- The native regression failed on the enabled offline button before the fix,
  then passed. It checks remote disconnect, local Runtime recovery, actual Enter
  input while offline, retained editable text and reconnection without automatic
  allocation or submission. Existing starter-pack and account/endpoint ownership
  assertions in the same fixture also pass. Its external traffic is blocked.
- In the running isolated app, hot reload disabled Send without losing the
  remote test draft. The healthy local Space enabled Send for its own draft.
  Both temporary drafts were cleared without sending a message. Settings opens
  correctly in this session: the disconnected remote Space shows one shared
  connection notice, does not borrow local response preferences or memory, and
  switching back restores local Personalization rather than remote Memory.
- A related 37-check composer/New Chat run has 33 passing and four existing
  source-contract failures (rejected-draft syntax, incognito catalogue wiring,
  activity subscription shape and Daily Brief startup shape). Repeating it
  with this one-line readiness fix removed produces the same four failures.
  Those checks remain open; the broad suite is not claimed green.
- Live successful remote recovery remains unverified because the development
  remote Runtime artifact is unavailable. No Runtime source or credentials were
  staged remotely. The full acceptance list above remains open.

### Retained attachment previews (2026-09-28)

- A native two-pane regression reproduced an attachment comment popover staying
  open after its pane was hidden. This read-only consumer now uses the existing
  visibility contract and immediately hides its closing portal. It dismisses on
  leaving rather than reopening on return; editable annotation drafts retain
  their separate resume-editing behavior.
- Both the two-pane regression and the full production-composer fixture pass.
  They verify retained DOM/editor identity, staged reference preservation,
  reopening the correct comment, and existing keyboard/focus/removal behavior.
  Eight annotation lifecycle/selection tests also pass. These fixtures block
  external traffic; they do not establish full-shell or live-SSH acceptance.
- Static review has no findings in the changed attachment component. Desktop
  typechecking reports 26 diagnostics outside that component; the broad check
  is not green. `git diff --check` passes.
- The running app is visible in a fresh screenshot, but native UI actions again
  return `noWindowsAvailable`, including after rebinding the app following test
  process exit. No product workaround or process restart was made for this
  automation failure. Live retained-panel checks and the original completion
  list remain open.

### Machine-owned recovery and broader renderer audit (2026-09-28)

- The sequential 15-fixture renderer audit completed with 13 passing and two
  failures: the Daily Brief first-project action and an intermittent closing
  attachment preview. This is not a clean full-suite result.
- Advanced Settings exposed a separate real ownership defect: its selected
  Runtime URL received `listLocalWorkspaces()` paths even in an SSH Space. The
  new native regression failed with `/local` sent to the remote endpoint before
  the fix. Recovery now filters saved local/remote identities to the owning
  Space's project IDs and uses the remote filesystem root and saved key.
  Saved identities remain necessary when the Runtime index itself is missing.
- Recovery copy and confirmation name the machine in English and Chinese.
  Account/Space/project/endpoint-generation changes dispose the diagnostic
  view and confirmation. Both checks and writes revalidate their owner after
  asynchronous boundaries, coalesce rapid clicks, and ignore late completion.
  Offline data cannot authorize recovery. Existing backup and preservation
  semantics remain unchanged.
- `space-recovery-settings.test.mts` passes, including folder-read revocation,
  stale results, same-URL replacement, account changes, duplicate confirmation,
  offline gating and failed-check/failed-recovery retry. The adjacent real
  Daily Brief Settings fixture also passes. These tests substitute external
  transport and do not run recovery against user data or a live SSH machine.
- The overlay audit reproduced a closing read-only attachment preview surviving
  a fast Space switch. The preview portal now unmounts while its pane is hidden,
  preventing an interrupted exit from resurfacing on return. The retained
  attachment/composer stays mounted. The two-pane test and full composer test
  pass, followed by three independent passing repeats of the two-pane test.
- Desktop typechecking still reports 26 diagnostics outside these production
  changes. The Daily Brief action fixture passed a subsequent rerun without a
  corresponding product fix; its earlier intermittent failure remains open,
  with failure-time ownership diagnostics added. Original full-app/live-machine
  acceptance also remains open; these focused fixes do not complete the objective.

### Space-owned GitLab settings and recovery (2026-09-28)

- The native Settings fixture reproduced a token draft moving from a remote
  machine into This Mac's form. GitLab settings now retain only non-secret
  status/instance details in the shared account/Space/generation cache. Unsaved
  credentials and transient save feedback do not cross account, machine or
  connection lifetimes. The Runtime status response was checked against its
  owner: it exposes metadata, not the stored token.
- Cached instance URLs remain copyable, while credentials and saves stay
  disabled until a current read succeeds. Cached status is explicitly labelled
  last checked. Cold and warm read failures offer an in-place Retry; offline
  reconnection stays in the shared Space notice. English and Chinese copy and
  an accessible retry label are included.
- Two additional failing regressions exposed admission/completion races: a
  refresh could start before React disabled Save, and a refresh during an
  already-admitted save could revoke its completion. Save admission now checks
  authoritative query state synchronously. The admitted save belongs to the
  connection lifetime; success cancels older reads before publishing its result.
  Pending saves coalesce per account/Space, and mutation variables contain no
  raw token. Late results cannot clear another form's token or show it a toast.
- `space-gitlab-settings.test.mts` passes, including connection replacement,
  account change, same-URL generation change, read/write overlap, duplicate
  clicks, retry after failed reads/writes and URL-only updates. A second passing
  run captured offline and failed-refresh states at 760 by 740 CSS pixels;
  both were visually inspected. These use fake credentials and blocked external
  traffic, not a deployed Runtime or live provider.
- The 28 focused GitLab/cache/view-state checks pass. Desktop typechecking
  reports 26 diagnostics outside the changed GitLab component; it is not green.
  `git diff --check` passes. The broad Space renderer test first failed while
  sampling pointer-animation frames, then passed with diagnostic context added
  and no product animation change. That intermittent result is not a proven fix.
- Remaining Settings work includes auditing the URL-keyed Harness status
  queries and shared token form, plus the broader live-app and lifecycle gates
  above. The full Space experience is not complete.

### Space-owned Harness settings (2026-09-28)

- Native regressions reproduced credential drafts crossing Spaces, offline
  settings disappearing, and a late save leaving the owning Space's connection
  status stale. Settings now retain only non-secret integration metadata in the
  shared cache. The shared token editor discards drafts across account, machine,
  generation and connection changes; pending saves coalesce and do not retain
  tokens in query data or mutation variables. Late completion invalidates only
  the owning Space and cannot clear another form's draft.
- Harness and remote-jobs checks remain independent. The Runtime can report a failed
  remote-jobs identity lookup inside HTTP 200; a reproduced regression now retains its
  last-checked identity and offers Retry instead of falsely claiming sign-out.
  A cold-error regression also prevented copy from claiming saved details exist.
  English and Chinese labels distinguish current, last-checked, unavailable and
  never-checked states. The app-wide tab preference remains available offline.
- The Harness Settings native test passes, with fake credentials and external
  requests blocked. Its warm failed-refresh screenshot was inspected at 760 by
  740 CSS pixels. The adjacent MR native fixture passed during the shared-editor
  work. The 65 integration/MR/cache/view-state checks pass, and local UI review
  reports no findings for the settings section and shared editor. Typechecking
  still reports the same 26 diagnostics outside these changes; it is not green.
- Harness Hub's independent sections, retained lists and action ownership are
  being migrated next. Its investigation target picker/launcher and MR account
  footer still need a full lifecycle audit; the original live-app acceptance
  requirements remain open.

### Harness Hub retained lists and page-level actions (2026-09-28)

- A native renderer regression reproduced the Harness token gate hiding the
  independently connected remote jobs section. The page now always presents the
  two sections independently. Status and rows use the shared account/Space/
  generation cache; list filters participate in cache identity and live in the
  bounded session-only Space view store. Returning to a machine restores its
  filters without borrowing another machine's rows. Runtime errors inside HTTP
  200 remain errors and cannot replace valid rows with an apparent empty list.
- Offline and unverified replacement connections retain last-loaded rows while
  disabling runtime actions and polling. One Space connection notice remains
  responsible for recovery. Page-level confirmations and transient feedback
  reset on ownership changes; late insight/MR-lookup responses cannot change the
  replacement page. Runtime row actions check current query state synchronously.
- A second regression reproduced a same-URL Runtime replacement re-enabling a
  job submission while its first write remained pending. Pending writes now
  live in React Query's mutation cache per account/Space, coalesce repeated
  confirmation and invalidate only the owning job view on completion. They
  cannot publish old-account feedback after a switch.
- The native Hub regression passes with blocked external requests and fake
  jobs. It covers the cases above, account handoff, cold read errors/retry,
  independent platform failure and a 900-pixel-wide title layout regression.
  Filters now have their own wrapping row; the final offline screenshot at
  900 by 800 CSS pixels was visually inspected. The 108 focused Harness/MR/
  cache/view-state checks pass. Typechecking has the same 26 diagnostics outside
  these production changes, not a clean broad result. Local UI review reports
  no findings for the four changed Hub files; `git diff --check` passes.
- The investigation/log migration is described below. MR account-footer
  credential actions and the original full-app/live-SSH acceptance remain open;
  passing list/page checks alone do not establish completion of those flows.

### Space-owned investigations and retained logs (2026-09-28)

- The old local/remote/notebook destination chooser is replaced by an explicit
  registered project in the active Space. Native regressions reproduced the old
  local-Runtime fallback and a log crossing accounts at a reused URL/job identity.
  Project discovery and saved logs now use the account/Space/generation boundary.
  Logs remain readable offline; their last-loaded presentation cannot authorize
  refresh or investigation. Failed reads retain the saved log with retry.
- Creating a chat, sending its prompt and navigating use the captured machine
  and project. Late creation cannot send after a Space/account/generation change
  or project removal. Late prompt acceptance cannot navigate another owner;
  rejected acceptance leaves an actionable error. Shared pending launches
  prevent duplicate creation through page remounts.
- A further regression reproduced the silent wait before the destination dialog.
  It now opens immediately, loading run context alongside projects. Cancel
  revokes that opening, duplicate preparation clicks coalesce, and inline retry
  preserves the selected project. Both Harness and remote-jobs client transport errors
  are distinct from genuinely absent/expired logs. Runtime responses carrying
  only `log_unavailable` keep their existing semantics; this is not a complete
  backend log-failure classification change.
- The expanded native Hub test passes, including preparation/cancellation/retry,
  missing logs, read-only offline logs, account replacement, same-URL replacement,
  project removal, rejected acceptance and successful remote creation/send/chat
  navigation. Loading, failed preparation, ready picker and offline log captures
  were visually inspected, including the chooser at 900 by 700 CSS pixels.
  The fixture uses synthetic data and blocks external traffic; it does not prove
  live SSH, provider execution, or a packaged app.
- Successful navigation exposed a pre-existing React warning from the bundled
  VS Code logo. Open In now uses the same VS Code icon as the Files panel. Chat
  recovery and New Chat native tests pass with their warning exemptions removed.
  The 104 focused Harness/MR/cache/view-state checks pass; local UI review reports
  no findings for four changed components. Typechecking still reports 26
  diagnostics outside this work, not a clean broad result.
- Still open: the MR account footer's URL-keyed status and credential actions,
  broader live-app acceptance, and the previously recorded intermittent suite
  results. This migration is progress toward the Space experience, not a claim
  that the entire objective is complete.

### One integration-settings flow per Space (2026-09-28)

- MR Hub's permanent GitLab/Harness account rows and two credential dialogs
  are replaced by a compact Integrations menu. It opens the selected Space's
  Settings and remains available offline; it performs no independent status
  requests. First-time GitLab setup uses the same Settings route. The redundant
  GitLab token form is removed. Review onboarding names the active Space instead
  of offering the old local/remote split, without a permanent sign-in status line.
- Settings retains token replacement and now supports credential removal.
  Confirmation names the machine, requires a verified current integration read,
  and is revoked on account/Space/Runtime replacement. Saves and removals share
  a per-service account/Space mutation lock across remounts. Duplicate clicks
  coalesce; failed removal is retryable; late replies cannot clear another
  Space's draft or publish success there. Only owning queries are invalidated.
- Hiding the Harness tab is not the same as disabling a token. An explicit
  Manage Harness connection action opens its controls without enabling the tab
  or requesting remote-jobs identity. The hidden editor belongs to its account/Space;
  token drafts still reset with the connection lifetime. The navigation
  preference stays editable while disconnected.
- Native GitLab Settings, Harness Settings and MR tests pass using synthetic
  credentials and blocked external requests. Coverage includes same-URL
  replacement during confirmation, offline admission, shared pending writes,
  late completion, retry/reconnect, hidden-tab token replacement and removal,
  account changes, and Settings navigation for both local and offline remote
  Spaces. MR navigation uses a fixture destination; Settings fields and writes
  are exercised separately in the actual Settings/AppLayout fixture.
- Rendered MR menu/onboarding, narrow Harness settings and GitLab removal
  confirmation were inspected. A screenshot-only wait on all app animations
  timed out; capture now waits for the dialog's visible opacity instead. The
  repeated GitLab test passes. The focused set excluding legacy layout regex
  checks is 83/83; the larger set is 112/114, with failures in untouched composer
  container and review-comment regex expectations. Typecheck reports 26 errors
  outside this slice; six-component local UI review and diff whitespace checks
  pass. These are not live SSH, provider or packaged-app acceptance results.
- Still open: upstream credential-change cache identity. Application account,
  Space and Runtime generation are isolated, but a new GitLab/Harness token can
  represent a different upstream user without changing those keys. The next
  pass must test clearing dependent MR/import/Harness presentation and rejecting
  late old reads after token replacement/removal, while retaining non-secret
  machine settings where appropriate. Broad live-app/SSH acceptance and the
  earlier suite gaps also remain; this goal is not complete.

### Credential-dependent Space presentation (2026-09-28)

- Native GitLab/Harness Settings regressions reproduced retained MR/import/deploy
  data after a successful token replacement. Invalidating a query was insufficient:
  its previous identity remained eligible for display through failed refreshes
  and future connection generations. `space-integration-cache.ts` now retires
  matching account/Space resources across all generations and cancels old reads.
  Mounted observers reset in place; unused entries are removed. GitLab instance
  edits and both credential removals use the same boundary. Failed writes do not
  discard the unchanged identity's data.
- Harness reset includes MR pipeline responses with eager traces and separately
  fetched job logs. It preserves GitLab review content and independent remote-jobs data.
  GitLab reset includes import discovery as well as MR resources, while preserving
  machine-local repositories, checkout discovery and chat discovery. Other Spaces
  and application accounts are never part of the reset. Only a current GitLab
  write publishes its acknowledged configuration; late replies force revalidation
  without adopting their status in a replacement connection.
- A real MR Hub test then reproduced a selected title surviving outside the query
  cache. A non-secret, session-only integration revision now resets that page's
  selected summary and mounted view state on GitLab identity changes. It is stored in
  the existing QueryClient, survives data GC and is cleared on logout; it makes no
  requests and grants no authorization. A failed first refresh after retirement
  no longer claims saved reviews are available. Ordinary disconnection still
  retains same-identity presentation.
- The focused cache/settings/view-state/auth set is 47/47. Three older assertions
  in `space-routing-wiring.test.mts` still expect obsolete source shapes: a removed
  hook, an old single-field MR page key and the old SSH starter-pack early return.
  The combined set is 47/50, not a green broad suite. Typecheck still reports 26
  diagnostics outside the changed production files. Whitespace checks pass.
- The final sequential Electron run passes all three GitLab Settings, Harness
  Settings and MR Hub tests. It covers successful replacement/removal, failed
  removal preserving cache, late writes after switching Spaces, current instance
  edits, preserved unrelated caches and the open-review failed-refresh case.
  These are production components with synthetic responses and blocked external
  traffic, not real credential rotation, live SSH or packaged-app proof.
- The chat MR action migration is recorded below. Pending Harness investigation/
  insight state and other captured MR action continuations still need a credential
  revision audit; cache reset and an MR page remount alone do not prove all old
  actions are revoked. Full-app/live-SSH acceptance and earlier broad-suite gaps
  remain open.

### Space-owned chat MR control (2026-09-28)

- New Chat and the existing chat header now share account/Space/project/generation
  MR discovery and GitLab credential retirement. Last-loaded MR navigation stays
  available offline, while Create MR is disabled until its own connection and
  discovery are verified. Failed reads offer Retry instead of silently removing
  the control. The form names its machine without adding another machine picker.
- Git identity, status, commit defaults and push use `RuntimeGitClient` against
  the captured URL. A fresh identity/branch check precedes push. Pending mutations
  are shared across remounts; synchronous admission prevents double submissions.
  Dismissal, account/Space changes, same-URL replacement, credential retirement
  and project removal revoke later steps and navigation. Already-dispatched
  push/create operations cannot be undone by this client-side boundary.
- Late defaults no longer overwrite typed titles or target branches. The short-
  window regression reproduced an offscreen primary action; the dialog now bounds
  its height and scrolls the form while retaining visible header/footer actions
  and failure feedback. Its size limit updates immediately on resize, without
  the shared dialog's implicit 200ms CSS transition interpolating the old bounds.
- Native MR tests pass for duplicate submission, dismissal, real unmount/remount,
  account/Space/credential/generation changes, project removal, branch changes,
  offline navigation, failed-read retry, preserved form inputs and successful
  creation through the captured Runtime API. The 720-by-600 dialog was visually
  inspected; bounds and visible error feedback are asserted. The New Chat and
  existing-chat recovery tests also pass after explicitly modelling non-repository
  Git identity in their shared synthetic transport. All external requests are
  blocked in these fixtures; no live push, MR creation or SSH connection was tested.
- The focused cache/view-state/placement set passes 33 tests. The old source-text
  assertion counting exactly three ghost buttons is retired in favor of the real
  component test. Typecheck reports 26 diagnostics outside this change, so the
  broad typecheck is not green. Local UI review reports zero findings and changed-
  file whitespace checks pass. This is progress, not full-app acceptance.
- The Harness investigation/analysis credential-lifetime gap found here is
  addressed in the following pass. Independent remote-jobs state must remain unaffected
  by a Harness token change.

### Integration-owned Harness work (2026-09-29)

- A native regression reproduced prepared/in-flight Harness investigations and
  analysis results surviving credential retirement. Action capture now carries
  the Harness integration revision alongside the account/Space/Runtime owner.
  The chooser closes on retirement, late logs cannot reopen it, and the source
  lifetime follows the prompt through chat creation, send and navigation.
  Dismissing one analysis also prevents its response from replacing a newer one.
- The remote-jobs integration (since removed) retained its independent preparation and analysis. Investigation project
  discovery is machine-local rather than Harness-credential data, so rotating a
  Harness token does not reset the remote-jobs project chooser or its selected project.
- Another regression reproduced navigation from a pending branch lookup after
  GitLab retirement. That action now captures both integration lifetimes and uses
  the captured Runtime URL. Lookup feedback follows the same ownership boundary.
- Already-rendered investigation errors also survived rotation. Launch failure
  feedback now expires with its source, preserving independent remote-jobs failures.
  A further failing regression found that an observed completed mutation retained
  its prompt despite zero GC time. The launcher now detaches settled mutations,
  keeping only owned UI feedback, while pending launches retain their shared lock.
  The isolated Electron check passes these cases and the existing full Harness
  recovery flow, with synthetic responses and all external traffic blocked.
- The 79 focused Harness/cache/view-state/auth checks pass. Typecheck still
  reports 26 diagnostics outside the changed Harness files; it is not a clean
  broad result. Local UI review reports no findings, and whitespace checks pass.
- The separate MR chat handoff lifetime is addressed below. Full-app/live-SSH
  acceptance and the earlier broad-suite gaps remain. This is progress toward
  the full Space experience, not completion of that goal.

### GitLab-owned MR chat handoffs (2026-09-29)

- Native MR coverage reproduced a suggested chat action sending after GitLab
  retirement in the same event turn, before React updated the UI. The handoff
  store also reproduced accepting a captured retired action. Clearing fetched
  reviews alone was insufficient because these session-only selections live
  outside the query cache.
- Handoffs now carry their originating GitLab revision. Synchronous checks reject
  stale capture, consumption and enqueue. The navigation owner removes retired
  references even for hidden/unmounted chats; the old GitLab link and suggested
  actions disappear without replacing the rest of the chat. Fresh verified MR
  launches can re-establish a reference. Other Spaces and independent Harness
  changes preserve it; normal reconnect and retained-dock semantics are unchanged.
- MR launch also checks its originating revision through project attachment,
  chat creation, hydration, queueing and navigation. The native test covers
  credential retirement during creation and proves no later hydration, prompt
  or navigation. An already-created Runtime chat is not deleted or rolled back.
- Native MR tests and the 44 focused session/cache/lookup/pipeline/auth/view-state
  checks pass. Typecheck reports 26 diagnostics outside these changes. Local UI
  review reports no findings and whitespace checks pass. The fixtures use
  synthetic services and block external traffic; these are not live GitLab,
  provider, SSH or installed-app acceptance results.
- The retained-dock and chat-recovery native regressions also pass. The full
  Space experience still needs full-app/live-SSH acceptance and reconciliation
  of the previously recorded broad-suite failures; this goal remains active.
- The retained-review-draft identity check is addressed below. A page remount
  alone does not isolate the separate authored-text store.

### Source-owned review drafts and confirmations (2026-09-29)

- Native coverage reproduced draft reuse between GitLab instances with colliding
  project/MR IDs. Draft identity now includes the canonical review URL, without
  credentials, query or fragment. Returning to the original source restores its
  text and diff anchor. A temporarily unresolved source shows the shared Alert
  and cannot borrow a draft; recovering the source restores the saved writing.
- Another native regression reproduced an old rendered Post button sending in
  the same event turn as GitLab credential retirement. The shared MR action owner
  now captures the rendered revision and checks it synchronously as well as
  through async completion. It leaves the existing IPC owner contract unchanged.
  Credential rotation does not delete authored drafts.
- A pending original-instance post also reproduced invalidation of replacement-
  instance discussions. Success now marks the original discussion cache stale
  only while its GitLab revision remains current. It can still retire exactly
  its submitted source-keyed draft after navigation; newer writing and another
  instance's draft survive. No replacement-page toast/refetch runs, and a normal
  same-identity off-page completion still refreshes discussions on return.
- The native MR test and 44 focused session/cache/view-state/auth tests pass.
  Typecheck reports 26 diagnostics outside this slice. Local UI review reports
  one existing autofocus warning: reply focus is deliberately enabled only by an
  explicit Reply click, not restored-page mounting. Whitespace checks pass.
  These fixtures use real components with synthetic services and blocked external
  traffic; live GitLab/SSH and installed-app acceptance remain unverified.
- Direct review action admission is addressed below. The broader full-app
  acceptance and recorded suite failures remain open; this is not completion of
  the Space experience.

### Direct review actions follow their Space (2026-09-29)

- A native regression reproduced an Unapprove request from an already-rendered
  control after GitLab retirement, before React redrew. Approval/unapproval,
  resolve, comments, CI and merge-check triggers now combine verified-read
  ownership with the shared synchronous Space/GitLab action guard. Merge and
  auto-merge carry the same ownership check through their confirmation dialog.
  No already-dispatched server operation is rolled back.
- A second regression reproduced a late resolve failure appearing on a
  replacement connection at the same Runtime URL. Resolve intent now captures
  its URL and lifetime in the mutation variables, so both success refresh and
  failure feedback require that original owner. Current failures still show
  beside their thread and remain retryable.
- The real-component Electron test passes stale-control and fresh-request
  cases for all eight actions: approve, unapprove, resolve, CI, merge-check,
  freeform comment, merge and auto-merge. It checks exact target URLs, methods
  and payloads with synthetic services and blocked external traffic. The held
  resolve-failure/reconnect/retry flow also passes. No actual GitLab changes
  were made by this verification.
- The focused session/cache/view-state/auth/pipeline set passes 64 tests.
  Desktop typecheck remains byte-identical to the preceding pass, with 26
  diagnostics outside these changes. Local review of both changed UI components
  reports no findings, and staged/unstaged whitespace checks pass.
- The manual Pipeline status cache is addressed below. Full-app/live-SSH
  acceptance and previously recorded suite gaps remain open.

### One retained pipeline view (2026-09-29)

- The Pipeline status action now opens Build rather than fetching and rendering
  another response in the actions rail. It uses the same Space-owned pipeline
  query as the header and chat context. Explicit navigation focuses the Build
  tab and reveals its review pane in compact layouts. Fresh cached reads do not
  trigger an extra manual request on return.
- Build has a pinned Refresh/Retry control. Failed refreshes keep saved results
  with an explicit message; normal healthy views stay quiet. Disconnect disables
  refresh without deleting presentation, and replacement tunnels keep the saved
  pipeline visible while verifying. Harness credential retirement removes its
  dependent pipeline data while preserving independent GitLab review content.
- The native real-component MR test passes navigation, keyboard focus, shared
  reads, failed refresh/retry, offline admission, reconnect and retirement cases.
  It also verifies that Retry, the saved-data message and the scrollable pipeline
  remain reachable at 560, 840 and 1200 pixels. The narrow and split screenshots
  were visually inspected. These checks use synthetic services with all external
  traffic blocked, not live GitLab writes, SSH or a packaged application.
- The focused session/cache/view-state/auth/pipeline set passes 64 tests. Desktop
  typecheck still reports 26 diagnostics outside these MR files. Local review of
  the three changed components reports no findings, and staged/unstaged whitespace
  checks pass. The footer's separate native Space regression also passed.
- Re-running the two legacy New Chat/workspace source-contract files produces
  24 passes and five failures: activity subscription shape, Daily Brief mount
  generation, Add Project action markup, SSH authentication/terminal markup and
  file-tree failed-refresh markup. These are current unresolved assertions, not
  proof of five runtime regressions; reconcile each against its owning behavior
  rather than updating text expectations merely to obtain a green run.
- Pipeline inspection retention is addressed below. Full-app/live-SSH acceptance
  and earlier broad-suite gaps remain unproven; the complete Space experience is
  not yet verified.

### Preserve pipeline inspection across Space returns (2026-09-29)

- Native regressions reproduced two interruptions: updated pipeline data reopened
  an explicitly collapsed job, and a newly reported failure closed the log that
  had opened on arrival. Tab unmounts also discarded the component-local choices.
- Expanded job identifiers now belong to the bounded account-session Space view
  store, partitioned by canonical review source and pipeline ID. No job logs or
  fetched pipeline payloads move into that store. Default opening happens once
  and cannot overwrite a newer click. A genuinely new run opens its first failure;
  returning to an earlier run restores its choices. Unresolved identities remain
  locally inspectable without borrowing a retained view.
- The isolated Electron test passes refresh, tab return, Space return, offline
  retention, replacement tunnel, new pipeline with colliding job IDs, another
  GitLab instance, credential renewal and account-change cases. It also proves a
  newly reported failure does not close the original automatically opened log.
  These are real components with synthetic services and blocked external traffic,
  not live provider/SSH or packaged-app acceptance.
- The focused set passes 65 tests, including bounded retention, removed-Space
  pruning and exclusion of response fields from the view store. Typecheck is
  byte-identical to the previous baseline: 26 diagnostics, none in these changes.
  Local UI review reports no findings and staged/unstaged whitespace checks pass.
- Next, reconcile the five freshly reproduced legacy surface-test failures
  against their actual owning behavior and running-renderer coverage. The full
  Desktop/live-SSH acceptance remains outstanding; this is not completion of the
  broader Space experience.

### Surface reconciliation and live Desktop acceptance (2026-09-29)

- The outstanding Files renderer check completed successfully: cached tree rows
  survive a failed refresh, Retry stays available, and successful recovery
  replaces the rows without an empty-state flash. The New Chat test now measures
  real React commits: activity in another project causes no commit, while owned
  activity updates the rendered list. The Daily Brief test verifies exactly one
  automatic generation request for a missing brief after readiness/model checks.
- The shared renderer fixture now returns the actual collection shape for
  `/chats/pinned`, rather than treating `pinned` as a chat ID. The native SSH
  check proves authentication keeps its session alive without sending EOF and
  later detaches the terminal. Existing Add Project coverage proves template
  requests, retained presentation, retry and machine-owned creation admission.
- Retired the obsolete subscription/generation/inline-query/EOF/ternary source
  assertions in favor of those behavioral checks. The remaining 66 focused
  New Chat/workspace, Files, Daily Brief and SSH tests pass. Node 22 MockTimers
  reproduced a cancelled interval firing again when replaced inside its own
  callback, independently of the app; Files tests now accelerate the recovery
  interval using real cancellation semantics. Production polling was unchanged.
- Native Space, Files, New Chat, Daily Brief, Add Project and chat-recovery
  checks pass. Three concurrent full-app fixture builds exceeded two 90-second
  test deadlines; both terminal timeouts passed when rerun sequentially. Existing
  Vite XLSX externalization/lottie warnings remain. These fixtures use synthetic
  services with external traffic blocked.
- Started the actual checkout as `Cairnly Dev 0437`, isolated from the other running
  worktree. Runtime `/health` and `/ready` succeeded on port 54343, the renderer
  serves port 5174, and Desktop MCP published its attachment. Hosted sign-in
  completed. The real UI showed local project/chat data, immediate saved-remote
  project restoration, an SSH authentication notice, disabled remote Marketplace
  actions, and a reachable machine's Runtime installation failure.
- That live failure exposed misleading generic network advice. A failing native
  regression now proves runtime-installation failures show their classified
  explanation without opening Details, while technical diagnostics remain
  collapsed. The shared notice reuses existing localized failure copy and avoids
  repeating it inside Details. Connecting/authentication states retain priority.
- Desktop typecheck is byte-identical to the preceding baseline (26 diagnostics,
  none in this change). Runtime-bindings and client-core builds pass. Staged and
  unstaged whitespace checks pass. The live renderer received the HMR update;
  final rendered-copy and warm-return verification remain outstanding because
  native accessibility observations did not reliably follow subsequent actions.
- Remaining acceptance: stage a matching Linux development Runtime artifact,
  complete interactive SSH authentication where required, and finish controlled
  full-app warm-return/reconnect/rapid-switch/narrow-window checks. The first
  sign-in also logged transient unknown-workspace Files/Git requests before its
  persisted project list settled; investigate that startup ordering in the next
  full-app pass. No private credentials were copied and no GitLab actions were
  submitted. The complete Space experience remains unproven and the goal active.

### Retire obsolete project endpoints (2026-09-29)

- The live startup log's unknown-workspace ID is absent from the current
  desktop registry. A regression using the real local registration/persistence
  path reproduced a matching failure mode: registering the same folder with a
  replacement Runtime ID removes the old record, but previously left its endpoint
  in the renderer's host-state projection. This is evidence of the mechanism,
  not proof that the original live sign-in timing has been fully reproduced.
- Every host patch now removes bindings for IDs outside the current registry.
  Retained Files/Git panes therefore receive no live endpoint for retired IDs;
  valid projects in inactive Spaces keep their bindings. No cache, route, folder
  or chat data is deleted, and no new loading gate delays valid project reads.
- Both new regressions failed before the fix and pass after it. All 75 focused
  lifecycle, endpoint resolution, Files recovery and retained-view tests pass,
  including preservation of SSH bindings during local recovery. Desktop
  typecheck is byte-identical to the preceding baseline (26 diagnostics).
- The Runtime and Electron dev process were confirmed live. The later restart
  below includes this main-process change; the exact first-sign-in ordering has
  not been replayed. Successful SSH warm returns remain outstanding.

### One machine-owned failure surface and live prerequisites (2026-09-29)

- The live app exposed a shared recovery notice plus two duplicate error toasts,
  one containing raw IPC text. SSH network/Runtime issue producers now declare
  Space ownership. Their diagnostics remain in Issues, but the global toast and
  blocker policies leave recovery to the owning Space. The selector suppresses
  its generic toast only when a fresh snapshot confirms that the currently
  selected machine has failed; unexpected selection errors still notify.
- The existing native Space regression passes classified network/Runtime
  failures, unexpected selection errors and authentication behavior. Additional
  full-renderer health coverage exercises the real issue store, notification
  bridge and Sonner renderer: known machine issues retain one recovery notice,
  do not cover retained work or emit duplicate toasts, and an unrelated issue
  still emits its toast. The health regression passes.
- Notification policy tests report 33 passes and one remaining legacy composer
  source assertion: it expects `disabled={sendDisabled}` while the current
  control also gates compaction. This is not evidence of a composer runtime
  failure; reconcile against rendered behavior rather than loosening its regex.
  Desktop typecheck is byte-identical to the preceding 26-diagnostic baseline.
  Staged and unstaged whitespace checks pass.
- Restarted only `Cairnly Dev 0437`; Runtime health/readiness on 54343, renderer on
  5174, isolated app identity and Desktop MCP publication all verified. The built
  main bundle includes both Space-owned issue producers. Raising this exact
  Electron window before using Ctrl+Tab made live Space switching observable;
  accessibility clicks alone had been unreliable. Switching restored the saved
  remote project immediately, showed one machine notice and disabled unavailable
  actions. SSH authentication opened its scoped terminal; the user was asked to
  complete prompts there without sharing credentials in chat.
- Built the current checkout's Runtime wheel, including its vendored SDK and
  isolated `Cairnly Dev 0437` embedded variant, then a native offline macOS launcher.
  Build output is `/private/tmp/cairnly-space-runtime-0437.RoCU6U/native`. The version
  matches the client, the manifest checksum matches the binary, and local
  `codesign --verify --strict` succeeds. Running `--version` with PyApp extraction
  and Runtime data confined to the temporary build directory also succeeds and
  reports `26.703.0-beta.626060526`; it does not start a server or use saved auth.
  Copied only the generated manifest and
  `darwin-arm64/cairnly-local-runtime-dev-0437` into this worktree's previously empty,
  ignored `runtime-bindings/runtime-bin` slot. The actual binary resolver finds
  it. No release metadata was changed and nothing was published.
- Remaining: complete SSH authentication and use the staged macOS artifact for
  real connected warm-return/reconnect/rapid-switch checks; build a matching
  Linux artifact for the second machine, and finish narrow full-app verification.
  A built launcher is not proof of remote execution or of the complete Space
  experience. The goal remains active.

### Runtime artifacts and authentication dismissal acceptance (2026-09-29)

- Both development Runtime artifacts are now staged in the ignored binary slot.
  The Linux cross-build succeeded using the already-installed Rustup toolchain;
  the earlier failure came from selecting Homebrew Rust, which did not own the
  installed cross target. No toolchain installation or release publication was
  needed. Linux output is ELF x86-64; the existing macOS artifact was preserved.
  Both manifest entries report `26.703.0-beta.626060526`, and freshly computed
  checksums and sizes match. Linux remote execution is still unverified.
- The legacy missing-model source assertion has been retired in favor of real
  composer coverage: inline accessible guidance beside the picker, retained
  draft, no global error toast, exact submitted whitespace, and preserved saved
  model/effort until catalog verification. That native composer test passed in
  the preceding artifact work; the notification suite was rerun here and passes
  all 33 checks. This is not a claim that the full Desktop typecheck is green.
- The native Space test now dismisses the real SSH authentication dialog using
  Escape from its terminal, in both normal and reduced-motion modes. It checks
  that pointer blocking and accessibility hiding are removed, the footer wins
  hit testing, and an actual mouse click can open Add Space afterward. The full
  Space fixture passes. No production overlay change was made because this
  suspected failure did not reproduce in the isolated renderer. Its services
  remain synthetic and all external network traffic is blocked.
- Revalidated the existing live processes without restarting: Runtime health
  and readiness both return 200 on 54343, and the exact worktree's Electron
  process remains alive on debug port 9437. The live automation target exposes
  only the native window/menu tree, coordinate input reports `noWindowsAvailable`,
  and keyboard dismissal removed the dialog content without a subsequently
  verifiable Space switch. Resetting the automation session did not restore
  reliable interaction. These observations do not establish an app overlay bug
  or a successful connection. Requested a direct user switch to `orinci20`,
  with no credential entry through chat or automation.
- Still required: successful full-app remote activation, retained warm returns,
  reconnect/rapid-switch and narrow-window checks, and the exact startup sign-in
  replay recorded above. All five original acceptance requirements remain in
  scope. The broader goal remains active.

### Responding Runtime failures and packaged dev configuration (2026-09-29)

- The existing Electron session was confirmed live and continued reporting the
  Linux machine as unreachable. Scoped read-only SSH diagnostics instead prove
  the Runtime answered: `/api/auth/whoami?force=true` failed while discovering
  the then-current sign-in service through `localhost:8001`. SSH and remote launcher execution are
  therefore verified; successful authenticated Space activation is not.
- Packaged development settings now honor explicitly embedded service URLs,
  without adding hosted defaults to source development or to missing fields in
  a partial dev configuration. Environment overrides still win, including the
  public login endpoint. The regression reproduced the ignored embedded URLs;
  all 40 settings tests and focused Ruff checks pass.
- All three remote validation paths now classify structured Runtime HTTP errors
  before endpoint publication. A responding server failure has a distinct
  `runtime_validation` kind, retains its request ID and original API diagnostic,
  and does not request SSH credentials. Transient failures retain bounded retry;
  rejected auth and explicit incompatibility remain terminal. A generic HTTP
  409 is not mistaken for a version mismatch. Unverified transport credentials
  are retired and projects cannot register against the failed endpoint.
- The 38 focused lifecycle/copy checks pass after reproducing the old
  `unreachable` result. English and Chinese recovery copy identify a Runtime
  connection-check failure rather than claiming the machine or process is down.
  The real-renderer health fixture passes: one notice, collapsed request-ID
  diagnostics, Retry, no duplicate machine toast and retained work left usable.
  The wider SSH/Space/cache/view-state suite passes 177 checks with 8 live-host
  checks skipped. Its first sandbox run could not bind loopback ports; the
  permitted rerun passes. Desktop typecheck reports 26 diagnostics outside this
  change's production paths; it is not globally green. Whitespace checks pass.
- Read only configuration-presence booleans: the source checkout has a development
  signing credential, but the staged wheel does not. The Runtime's normal
  session-validation client requires this credential for signed service calls.
  Requested explicit approval before embedding it in an artifact sent to
  `orinci20`; its value was not printed, copied or newly transmitted. Existing
  remote binaries and daemons have not been replaced. Full live verification
  still requires a corrected artifact and the normal scoped daemon lifecycle;
  a same-version install alone must not be assumed to replace the serving code.

### Local finalization review (2026-09-30)

Scope: the complete local Spaces work, including staged and unstaged changes,
with emphasis on account/endpoint ownership, retained renderer state, action
authorization, SSH recovery and project attachment. Existing unrelated work and
index state were preserved. No commit, push, rebase, deployment, saved-machine
force stop or credential packaging was performed during this review.

#### Findings

All findings below are fixed and have targeted regression coverage.

| ID | Severity | Location | Title |
| --- | --- | --- | --- |
| CR-004 | blocker (fixed) | `apps/desktop/src/main/services/git/import-gitlab-project.ts`: SSH attachment | Post-clone attachment omitted the original owner guard |
| CR-002 | blocker (fixed) | `apps/desktop/src/main/spaces/space-manager.ts`: connect / `services/remote-token-provisioning.ts` | Pending connections and token mirroring outlived their account |
| CR-001 | blocker (fixed) | `apps/desktop/src/renderer/src/features/spaces/use-space-action-owner.ts`: tryCapture | An old action lease survived an authoritative account change before React committed |
| CR-003 | major (fixed) | `apps/desktop/src/renderer/src/features/chat/hooks/use-llm-registry.ts`: refreshLlms | Unstable callbacks repainted memoized composer controls |

[CR-004] blocker: Post-clone attachment omitted the original owner guard

- Location: `apps/desktop/src/main/services/git/import-gitlab-project.ts`, `create()` SSH attachment.
- Dimension: asynchronous ownership and persistence.
- Issue: ownership was checked around `addWorkspace()`, but not at its asynchronous persistence boundary.
- Impact: an account or connection change during attachment could persist a cloned folder into the wrong Desktop lifetime.
- Remediation: pass `shouldPersist: isCurrent` into the existing attachment boundary; retain the clone and report an attachment failure if ownership retires. The new interrupted-attachment regression fails before and passes after the fix.

[CR-002] blocker: Pending connections and token mirroring outlived their account

- Location: `apps/desktop/src/main/spaces/space-manager.ts`, `connect()` / `connectRuntime()`; `services/remote-token-provisioning.ts`, `provisionRemoteRuntimeTokens()`.
- Dimension: credential lifecycle and concurrent cleanup.
- Issue: connection coalescing did not include the authenticated account lifetime, and token reads could finish after their destination was retired.
- Impact: old connection cleanup could interfere with a newer account's retry, or a late token read could be sent to a superseded Runtime.
- Remediation: capture the existing main-process account lifetime, retire old pending entries, guard cleanup by promise identity, and check account/local/remote endpoint ownership before forwarding each token. Already-dispatched requests cannot be recalled. Coalescing and token-boundary regressions fail before and pass after the fix.

[CR-001] blocker: An old action lease survived an authoritative account change

- Location: `apps/desktop/src/renderer/src/features/spaces/use-space-action-owner.ts`, `tryCapture()`.
- Dimension: mutation authorization.
- Issue: the hook relied on rendered account identity until React committed a pushed account change.
- Impact: a stale control could capture or retain mutation authority during that scheduling window.
- Remediation: compare the synchronous host-state account on every lease check. The real renderer regression changes authoritative state without notifying React and confirms that both an old lease and a new capture are rejected.

[CR-003] major: Unstable callbacks repainted memoized composer controls

- Location: `apps/desktop/src/renderer/src/features/chat/hooks/use-llm-registry.ts`, `refreshLlms()`; `features/spaces/use-space-query-target.ts`, query guards.
- Dimension: rendering isolation and performance.
- Issue: otherwise unchanged query guards/options recreated the model-refresh callback on unrelated parent renders.
- Impact: memoized composer controls redrew even when their machine and model state were unchanged.
- Remediation: stabilize guards, fetch callbacks and query options while retaining all ownership dependencies and asynchronous checks. The native composer regression observes the extra render before the fix and no extra render afterward; no end-to-end latency claim is made.

#### Recommendation

approve

All confirmed review findings are fixed, regression tests pass, and the final
build succeeds. The remaining broad-suite failure names and TypeScript
diagnostics also occur on the clean branch-base checkout. This recommendation
covers the reviewed local source, not live deployment acceptance or globally
green CI.

#### Verification

- Runtime ownership/legacy identity/daemon control/upgrade/settings: 256 tests pass.
- Desktop Space/SSH/token/lifecycle/cache/view-state focused run: 170 tests pass.
- Desktop HTTP-request audit and Space query cache: 17 tests pass.
- Project import, starter-pack ownership and MR attachment focused run: 18 tests pass.
- Native Electron Space/renderer fixtures: 19 of 21 passed in the full run; the two fixture API omissions were corrected and both focused reruns pass. All 21 are now passing across those runs, using temporary profiles and blocked external network access.
- Final Desktop broad run: 1,734 pass, 21 fail, 15 skip (1,770 total). Clean branch-base run: 1,607 pass, 28 fail, 15 skip (1,650 total). Every remaining failure name occurs in the baseline; the full suite is not green.
- Final Desktop typecheck: 26 diagnostics versus 30 on the clean branch base; no new primary file/code/message diagnostics. The full typecheck is not green.
- Final Electron production build and renderer theme verification pass. Focused Ruff and staged/unstaged whitespace checks pass.

Legacy structural assertions were updated to follow current owning components
and guards where rendered tests cover the replacement behavior. Transport or
mutation guards were not relaxed to satisfy those assertions.

#### Test gaps

- Successful authenticated full-app remote activation, warm return, reconnect and rapid switching with the corrected packaged Runtime remain unverified.
- Real external force-stop behavior, Windows/reload-supervisor recovery, and installed/signed app builds were not exercised by this local review.
- Full-app narrow-window and initial sign-in replay acceptance remain open; isolated native fixtures do not establish them.
- Current-head GitLab CI has not been run. The branch is seven commits behind the fetched `origin/master` and has not been rebased in this review.

#### Risk / scope

The principal remaining risk is integration across machine/account lifetimes
in an installed app, especially remote authentication and recovery. Before broad
rollout, use the corrected, normally verified Runtime artifact for a canary:
exercise account changes, empty-machine activation, warm switching and reconnect,
then verify that project bindings and recovery notices stay with their owning
Space. Confirm force-stop only against the exact verified owned process and
that saved projects/chats survive; do not log transport tokens or user secrets.
