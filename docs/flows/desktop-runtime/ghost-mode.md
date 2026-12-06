# Pet (formerly Ghost Mode)

Pet is a compact, translucent Desktop surface for asking Cairnly quick questions
without leaving the current app. Opening Pet does not capture the foreground
window; screen context is attached explicitly through the shared AppShot
picker. It is not a second chat implementation: Electron main creates an ordinary runtime workspace and
chat, and `PetChatPanel` mounts the standard `ChatShell` without the main
app's title bar or empty-state suggestion grid.

The public UI, settings and new chat titles now use **Pet**. Its conversations
appear directly under **No project**, not inside a project folder.
Internal `ghost-mode` IPC, `/ghost`, preference keys and `ghost-workspace` stay
unchanged to preserve shortcuts, bounds and existing conversations.

## Mascot and compact input

- The mascot, full chat, Notifications and Catch up share one native window
  owned by `DesktopPetWindowController`. With Show Cairnling enabled, the full
  panel is laid out below the mascot. Moving either moves the same host;
  resizing clamps it to the display. Switching panels does not transfer native
  focus. After its first opening, the conversation stays mounted while hidden
  to preserve drafts, attachments and streaming state.
  Compact input and Notifications also stay mounted after their first opening,
  retaining selection and scroll state while restoring keyboard focus on each
  activation. Compact draft edits are isolated from the mascot and persistent
  conversation; stable callbacks and memoized boundaries prevent unrelated
  redraws. Catch up remains mounted only while selected, so hiding it does not
  keep its summarization UI active. Native panel-size changes still resize the
  shared host.
- Clicking the mascot does not open a chat; it remains draggable and keyboard
  movable. The shortcut opens the selected chat. Its new-chat icon opens only
  a compact input beneath the still-visible actions toolbar. Notifications and
  Catch up remain accessible; returning to new chat restores its draft and
  attachments. Opening or cancelling that input creates no chat. Submission
  creates a chat through main and stages a one-shot initial submission in the
  standard composer, after a concrete model becomes available. The native
  claim is sender/account validated. The editable draft survives failed
  admission; reopening cannot silently resend an already-claimed prompt.
  The compact input reuses the shared attachment menu and App Shot picker.
  Up to ten files (20 MiB total) cross a validated IPC handoff, then use normal
  Scratchpad staging. Attachment-only prompts are supported. Automatic send
  waits for every file to stage, and changes to the draft during handoff cancel
  it. Failed uploads stay editable in the full composer for explicit recovery.
- The bell displays a custom, keyboard-accessible panel using the sidebar's
  existing unread, approval, elicitation and plan-review state. Rows show only
  the task title and a second-line project name (or No project). Waiting for
  input and Unread tasks keep their section headings without counts; status
  descriptions and timestamps are omitted. The bell retains its unread badge.
  Clicking a row opens its existing Desktop chat. It adds no polling or separate
  task store. Pet consumes completions even when Main is closed, and the shared
  account-scoped read cursors synchronize across both renderers without losing
  concurrent writes. Only a visible, focused conversation marks its matching
  workspace/chat read; hidden mounted chat panels do not. Saved cursors populate
  the bell at startup before the first Pet chat invocation. The existing tray
  channel carries a validated, revision-ordered projection, so Main cleanup or
  an older renderer update cannot erase unread tasks or revive cleared badges.
- Cairnling distinguishes **working** (focused laptop typing, advancing dots and
  cursor) from **waiting for input** (raised paw, tilted head and question
  bubble). Waiting reuses the sidebar's approval, elicitation and plan-review
  projection and takes priority when another task is still working. Main's
  activity bridge includes running chats across workspaces, not just the
  focused project. The Pet renderer also reads its own existing chat streams,
  so chats opened only in Pet can drive the pose and appear in the bell without
  a second connection. Its separate stream-activity IPC accepts only the Pet's
  current top-level renderer and native invocation/account/workspace scope;
  it cannot replace global Desktop activity. Fresh observed Pet chats clear
  stale waiting/running indicators and deduplicate by workspace/chat identity.
  Waiting never roams or naps; dragging temporarily takes over, then restores
  the current task pose. Hover and other-task completions cannot obscure it.
  Reduced motion and Animate Pet off show distinct static working/waiting
  silhouettes generated from the same vector rig; hidden windows pause loops.
- While typing in the compact input or full composer, the built-in Cairnling's
  eyes glance down and follow the caret, settling back after a short pause or
  when focus leaves the input. This moves only the eye fills, preserving Lottie
  blinking, the task pose and the mounted conversation. Input events update SVG
  transforms locally without React state or a continuous animation loop.
  Reduced motion, Animate Pet off and a hidden mascot disable it. Imported
  sprite pets keep their supplied animations; their eyes are not separately
  rigged.
- A small task-count badge stays visible on the mascot while chats are running,
  without requiring hover. It merges existing Desktop and Pet live streams by
  workspace/chat identity, excludes tasks awaiting user input, and disappears
  when no tasks are running. The count remains visible with animations disabled
  and during another task's waiting pose. Counts above 99 display `99+`, with
  the full, localized count available to screen readers. It reuses the existing
  Badge component and adds no polling or persisted task state.
- Electron's existing five-second Runtime activity poll also supplies Pet with
  running/input-needed tasks when the main renderer is closed or never opened
  during login startup. The same authenticated observation feeds tray and power
  policy: Pet adds no timer, stream join or Runtime connection. The reader
  rejects stale polls after account changes (including A→B→A), connection
  changes, a newer poll, shutdown or disposal. Fresh renderer observations
  override slower Runtime rows for chats they actually observe. Background
  input requests use stored local/remote workspace labels, with explicit No
  project for Pet chats. A stopped task does not fabricate an unread completion.
  Unreachable/malformed Runtime activity is unknown, not zero: Pet hides the
  exact task-count badge and shows Agent activity unavailable in its bell panel,
  while still allowing known live-stream input requests to open their chats.
- The opt-in pulse opens a separate panel beneath the mascot, like notifications,
  without opening a chat. It reuses the existing Catch up content and reply flow;
  the main Desktop's drawer remains unchanged. Disabling Catch up removes the
  pulse and closes its panel. The pet never enables summarization automatically.
- Disabling Show Cairnling hides and pauses the mascot but leaves an open full
  chat visible in the same host. The standalone panel and global shortcut
  remain available. Opening a different panel cancels pending opening work
  without stopping a running Runtime turn.
- **Settings → Pet → Display** offers **Always show Pet** (the default) or
  **Show on shortcut**. Shortcut-only keeps the host hidden at startup and
  reveals mascot and chat together when invoked. Dismissing a panel hides the
  host again; in Always show mode it collapses back to the mascot. Switching
  display mode does not discard an open panel or its draft. The renderer-owned
  preference is normalized for old records and synced to main over validated
  IPC; it does not duplicate an Electron-store record. Reapplying Always show
  restores a hidden idle mascot.

## Ownership and invocation

- Electron main owns the persisted global accelerator and registers it only
  after `app.ready`. The default is `CommandOrControl+Shift+Space`;
  **Settings → Pet → Keyboard shortcut** can replace it, with the same control
  also available in Keyboard shortcuts. Registration conflicts and save failures
  are shown inline without discarding the last working shortcut. Escape, Tab or
  leaving the shortcut control cancels editing.
- The global shortcut toggles the panel: closed/collapsed opens the current chat;
  a focused visible panel is dismissed, while an unfocused visible panel is
  brought forward in place without another chat bootstrap. An
  in-flight opening is still cancelled. This
  preserves the chat, its draft and any runtime turn. Always show mode leaves the mascot
  visible; shortcut-only and mascot-off modes hide the host. Explicit open/retry
  requests remain open actions, not toggles.
- `GhostModeController` owns chat selection and invocation state,
  not a second BrowserWindow. The `/pet` renderer queries the current native
  panel on mount as well as subscribing to panel changes, so a cold load or
  renderer reload cannot miss an opening event. `/ghost` remains a compatible
  route for the same chat component.
- **Settings → Pet** groups mascot visibility, display mode, shortcut, animation
  and position reset. The detached mascot does not roam, so its settings omit
  that legacy embedded-pet control and redundant introductory/helper text.
  The chat panel uses a fixed `#101014` dark-glass appearance at the 4%
  transparency setting, retaining the existing gradient and opaque text.
  Color and transparency controls, appearance persistence and appearance IPC
  are removed. Old saved appearance records are ignored, not deleted; they
  cannot override the fixed appearance or affect other Pet preferences.
- Explicit open requests are coalesced while an opening is already in flight.
  Each invocation reuses the selected Ghost chat, or restores the latest
  persistent Ghost chat after a Desktop restart. If no Ghost chat has ever
  existed, the bootstrap invocation creates one. After bootstrap, a new chat is
  created only through the explicit **New chat** action.
- Automatic foreground-window capture was removed together with its
  `@zerob13/nativekit` dependency: the native module loaded at startup, and its
  Linux prebuilds need glibc 2.32, so the app could not start on Ubuntu 20.04.
- Every invocation revalidates its authenticated workspace and runtime endpoint.
  History selection is retained across shortcuts. Logout or account switching
  cancels pending work, clears the main-process snapshot, and destroys
  the Ghost renderer so transcripts, drafts, and streams cannot cross accounts.
  The renderer also checks the snapshot owner against the live authenticated
  user and shares session-cache cleanup with the main Desktop renderer.
- Escape, Close, blur, and **Continue in Cairnly** cancel the current
  invocation. Late workspace or chat responses cannot reopen or focus a dismissed
  window. A later shortcut can start independently of the cancelled work.
- A visible Ghost surface holds the same power-save lease as the main window.
  Coordinated quit disposes Ghost and cancels pending chat work before
  Runtime shutdown begins; callbacks cannot recreate it after disposal.
- The transparent, frameless window is always on top. Blur or Escape
  collapses full chat back to the mascot, or hides the host in shortcut-only
  mode or when the mascot is disabled. On macOS it is an Electron `panel`, whose native
  `CanJoinAllSpaces` and `FullScreenAuxiliary` behavior places Ghost above
  another application's fullscreen Space without transforming or activating
  the whole Cairnly process. Main also explicitly enables visibility on fullscreen
  Spaces with `skipTransformProcessType`, avoiding the process transformation
  that can hide Cairnly's other windows. The panel must set `fullscreenable: false`:
  Electron otherwise adds fullscreen-primary behavior as well as the panel's
  auxiliary behavior. On macOS 26, revealing the borderless panel above Cairnly's
  own fullscreen window can then crash AppKit in
  `_surrenderToolbarViewForFullScreenWindow`, leaving Electron unresponsive.
  Disabling primary fullscreen keeps Ghost floating in the existing Space;
  it does not disable visibility above fullscreen apps. The host accepts the
  first mouse click even when another app is active. Its icon-only
  toolbar contains History, screen-permission recovery when needed, Continue
  in Cairnly and Close. It has no Pin or New chat actions. Its initial 760x500 chat surface uses a
  scoped dark-glass theme
  so chat content stays readable over both light and dark foreground windows.
  A top drag region moves it; a visible corner grip resizes it through
  sender-validated IPC because Electron does not support native edge-resizing
  for transparent windows. Electron main persists the final valid bounds after
  native move/resize events and restores them on the next launch, independently
  of the mascot anchor. Invalid/disconnected-display bounds are discarded and
  the host is clamped to an available display. It is an auxiliary Orchestrator
  renderer, so it receives host/runtime state but never receives main-window
  navigation commands.
- On Windows, showing the mascot or explicitly opening a Pet panel reasserts the
  window's topmost state with the `pop-up-menu` level and raises it without
  focusing the idle mascot. Electron's `floating` level inserts behind the
  taskbar, which can be non-topmost during fullscreen and demote Pet too. The
  reveal path replaces that placement even if Electron already reports topmost.
  This keeps the companion above ordinary windows after a visibility transition;
  it cannot override Windows secure surfaces or exclusive fullscreen apps.
- Settings and preload calls are narrow Ghost-specific IPC operations. The
  renderer cannot register global shortcuts, write Electron preferences, or
  create workspaces directly.

## Workspace and chat persistence

Electron creates `~/.cairnly/ghost-workspace` and registers it through
`WorkspaceManager.activateLocalWorkspace`. This registration is deliberately
background-only: it updates the runtime workspace map without changing the
main window's active or last-restored workspace.

This folder is internal backing storage, not a user project. A persisted
`isProjectless` marker is exposed as `is_projectless` in Desktop workspace
summaries. Startup upgrades only the exact historical folder in the current
Runtime home, leaving its ID, chat history, other folders and active workspace
unchanged. The sidebar renders its chats directly under No project; chat headers
omit project breadcrumbs and Open in editor. New Chat's **Work in no project**
option selects the same backing storage without creating a chat. No runtime
schema, chat ID or stored conversation is rewritten.

Unconfigured Pet chats inherit the user's default model and permission mode
(including Auto). Existing explicit chat preferences are preserved. The normal
composer still resolves model availability and persists submitted preferences.

Catch up validates its global model preference against the consuming Runtime's
verified model catalog. Pet can fall back to an available local model when the
saved choice exists only on an SSH Space, without rewriting that preference.
Until the catalog is verified, raw messages remain available but AI ranking does
not start. An explicit Runtime URL resolves its owning Space independently of
the main window's active selection, retaining account and generation checks.

Chats use the runtime's standard create/list APIs and SQLite persistence. Each
newly created chat receives a timestamped title. History is hidden by default
behind a small toggle; its on-demand drawer lists earlier Ghost chats with
pagination. **New chat** stays in the outer Pet actions toolbar, opening the
compact input; neither the full chat toolbar nor its history drawer duplicates it.
**Continue in Cairnly** hides Ghost, focuses the main Desktop window, and routes it
to the selected persistent Ghost chat.

Because Ghost is an ordinary local workspace, runtime composition applies the
same global MCP pool and global skill roots (`~/.cairnly/skills` and
`~/.agents/skills`) used by every local workspace. Workspace-specific files may
also be added to the Ghost folder through the normal workspace contracts.

## Explicit Pet screenshot selection

Pet's compact input and expanded conversation use the shared AppShot dialog
and attachment pipeline on every platform. macOS, Windows and X11 use the
existing app-window picker; Wayland retains its compositor source chooser.
macOS keeps AppShot's Screen Recording permission check and Settings recovery
action.
The new macOS native area/window selector is deferred and has no active
service, IPC, preload or Pet-window visibility lease in this feature.

Shared AppShot requests still require an authenticated, owned top-level
renderer. Late results are discarded after account changes, renderer
navigation/destruction or shutdown. Closing the dialog also invalidates its
pending attachment, preserving the unsent draft. An existing Wayland chooser
cannot be closed programmatically; its late result is ignored. Captures are
staged as normal PNG attachments, never automatically submitted.

## Verification

- `apps/desktop/tests/ghost-mode-wiring.test.mts` covers shortcut
  and window-bounds persistence, display validation, background
  workspace, fresh-chat, renderer, and package contracts.
- `apps/desktop/tests/app-shot-service.test.mts` covers the picker,
  capture, permission and Wayland behavior.
- `apps/desktop/tests/app-shot-ipc.test.cjs` covers the shared picker
  operations, caller/account ownership and discarded late results. Browser
  capture tests exercise that dialog with a substituted Electron bridge,
  including draft preservation, rerenders and discarded late captures. They
  do not prove native capture or packaged-app permission behavior.
- `apps/desktop/tests/ghost-mode-controller.test.cjs` runs the real
  chat and shared-window controllers against a mocked Electron boundary to
  cover single-window reuse, chat selection, panel-switch cancellation,
  mascot-off visibility, dismissal, account changes and endpoint refresh.
  `desktop-pet-window.test.cjs` covers native window
  options, activity and sender validation. The Pet browser suite covers panel
  transitions and preservation of mounted conversation state.
- `desktop-pet-ipc.test.cjs` verifies native invocation scoping and top-level
  sender checks. `runtime-task-activity.test.mts` exercises the real shared
  reader/projection against a substituted network boundary, including account
  and endpoint races, unavailable data, overlapping reads and disposal. The
  controller tests cover main-window-closed counts, waiting-row navigation,
  workspace labels and rejection of late account observations; browser tests
  cover the unavailable state and Pet-only input request panel.
- `apps/desktop/tests/pet-chat-panel.test.cjs` renders the production
  panel to cover its fixed 4% dark-glass appearance and compact toolbar.
- `apps/desktop/tests/e2e/pet-unread-native.test.mts` runs real hidden
  Electron windows, the production preload and unread/native IPC against an
  isolated synthetic profile. It verifies cross-window completions and reads,
  rejection of foreign/stale updates, notification navigation with Main closed,
  account isolation, and cold restoration after an actual process restart.
  Run from `apps/desktop` with
  `node --import tsx --test tests/e2e/pet-unread-native.test.mts`.
  Auth and workspace-registry inputs are synthetic; this does not prove live
  Runtime/LLM submission, visible native z-order, fullscreen Spaces, Screen
  Recording permissions, or the OS screenshot selector.
- Native macOS smoke test (mocked Electron tests cannot reproduce AppKit):
  enter native fullscreen in Cairnly before the first Ghost invocation, invoke the
  shortcut, type in the Ghost composer, dismiss with Escape, and reopen several
  times. Repeat after opening Ghost once before entering fullscreen and over
  another application's fullscreen Space. Ghost must remain a small interactive
  panel and the underlying app must stay in its original fullscreen Space.
- Shared AppShot smoke test: from compact input and full Pet chat, select an
  app window, dismiss before capture completes, and switch accounts. Confirm
  the unsent draft survives and no stale image appears. Repeat with denied
  Screen Recording access/recovery and the Wayland compositor chooser.
- Native Windows smoke test (mocked Electron tests cannot prove OS z-order):
  launch in the background, left-click the tray to show the main window and
  right-click for its menu before Runtime becomes ready. Show Pet above a
  normal and then maximized app, switch focus repeatedly, hide/reopen Pet with
  the shortcut, and verify the mascot never steals focus when idle.
  Repeat with the main window fullscreen and the taskbar hidden. Leave
  Notifications or compact chat open, focus the main window, and press the
  shortcut: the same panel and draft must return to the foreground. A second
  press while Pet is focused must close it. The shared AppShot window picker
  remains in the same Pet host.
- Runtime global MCP/skill inheritance is covered by
  `apps/runtime/tests/integration/test_global_mcp_pool.py` and the
  focused skills tests.
