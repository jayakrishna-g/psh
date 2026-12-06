# T3 Code Files Side Panel Comparison and Cairnly Parity Plan

> **Status:** Research complete / editing and multi-file panel slices implemented
>
> **Audience:** Desktop product, design, and engineering
>
> **Last updated:** 2026-08-03

## 1. Executive summary

Cairnly already has a capable filesystem foundation and, in several areas, a richer
preview surface than T3 Code. The main gap is not the tree component or syntax
renderer: both products use `@pierre/trees` and `@pierre/diffs`. The gap is the
product model wrapped around those primitives.

T3 Code treats files as first-class workbench surfaces. Every opened file gets
its own persisted tab beside browser, terminal, diff, and plan surfaces. The
tree, file picker, project-wide content search, markdown links, and changed-file
views all converge on that same `openFile(path, line?)` action. Inside the file
surface, users can edit, see unsaved state, select line ranges, add review
comments to the chat composer, toggle the explorer, and reopen a precise line.

At the audited baseline, Cairnly treats Files as one read-only tool panel. Opening another file
replaces `selectedPath` inside that panel. Cairnly does already provide capabilities
that should be preserved:

- local and direct OpenSSH filesystem providers behind one contract;
- workspace containment and symlink checks for streamed bytes;
- Git status decoration in the workspace tree;
- a hidden-file toggle and explicit file count/truncation state;
- editor launch and Finder/Explorer reveal actions;
- rendered Markdown plus image, PDF, HTML, audio, video, and PowerPoint previews;
- `@path` composer suggestions, markdown file-link routing, and PowerPoint slide
  capture into the active composer.

The recommended direction is therefore **selective parity**:

1. Make each file a persisted Dockview surface while retaining a standalone
   explorer surface.
2. Add one canonical `openFileSurface(paneId, path, line?)` route used by the
   tree, chat links, Git/diff views, Go to File, and content search.
3. Add dedicated Go to File and project-content search experiences.
4. Add tree-to-composer context actions and drag/drop mentions.
5. Add line reveal, text editing, dirty state, and review comments with
   conflict-safe local and SSH writes.
6. Preserve Cairnly's richer media viewers, Git decoration, translations, and
   provider abstraction rather than replacing them with T3 Code's narrower
   text/image implementation.

This reaches experiential parity without importing T3 Code's separate right
panel store or weakening Cairnly's existing state-ownership rules.

Implementation update (2026-08-03): this worktree now includes the first focused
slice—editable text and Markdown source using `@pierre/diffs/edit`, 500 ms
coalesced saves, revision-aware local and OpenSSH writes, atomic replacement,
visible save/conflict/error states, reload/overwrite/retry recovery, and
behavioral coverage for local, fake-SSH, and concurrent-save paths. The
comparison below continues to describe the pinned baseline when assessing the
remaining workbench gaps.

The Files surface now also implements the first workbench-model slice. The
singleton `tool-files` surface remains an explorer, while each normalized path
opens as a deterministic, persisted `tool-file` Dockview panel. Reopening a
path activates the existing panel, closing all file panels leaves the explorer,
and each file panel keeps the explorer available on the right. The prior dock
and Files toolbar styling remains unchanged; filename filtering remains
separate from the deferred project-content search work.

The workbench explorer now reads the filesystem lazily with `fsListChildren`:
the workspace root loads first and each directory loads only when expanded.
This deliberately includes dot-prefixed and Git-ignored entries without paying
the cost of eagerly flattening generated trees such as `node_modules`. The
Git-aware 25K workspace index remains available to bounded consumers such as
composer path suggestions; it is no longer the source of truth for explorer
visibility.

## 2. Scope and evidence

This comparison covers the filesystem-related side panel and the paths that
feed it: panel tabs, file tree, preview/editing, file and content search, chat
links, composer mentions, filesystem contracts, caching, remote behavior, and
tests. It does not compare the global workspace/thread sidebar.

Source snapshots:

- **Cairnly:** commit `90b63b0af3fd2d1a0e9d6c60f88419e341ee786e`
  (`2026-07-31`, detached checkout in this worktree).
- **T3 Code:** commit
  [`30c96228067bcd3a49e432ec898e52d4acb04297`](https://github.com/pingdotgg/t3code/tree/30c96228067bcd3a49e432ec898e52d4acb04297)
  (`2026-08-02`). T3 Code is MIT licensed, but copied source still needs the
  license notice required by that license.

The findings are source- and test-backed. Eleven focused Cairnly wiring tests for
the chat dock, HTML/PPTX viewers, composer attachment bridge, and `cairnly-file://`
protocol passed during this review. T3 Code was inspected at the pinned commit;
its app was not installed or launched, so interaction descriptions are derived
from its implementation and focused tests rather than a live UI session.

## 3. Product model: the decisive difference

### T3 Code

T3 Code persists an ordered, thread-scoped list of `RightPanelSurface`
descriptors. `files` is a singleton explorer, but each opened path becomes a
distinct `file:<relativePath>` surface with optional line-reveal state. Opening
a file replaces the standalone explorer surface with one or more peer file
tabs, and reopening the same path activates its existing tab.

Evidence:

- [right-panel surface schema and persistence](https://github.com/pingdotgg/t3code/blob/30c96228067bcd3a49e432ec898e52d4acb04297/apps/web/src/rightPanelStore.ts#L1-L76)
- [file-surface upsert behavior](https://github.com/pingdotgg/t3code/blob/30c96228067bcd3a49e432ec898e52d4acb04297/apps/web/src/rightPanelStore.ts#L262-L290)
- [scrollable tabs, dirty markers, close actions, and surface menu](https://github.com/pingdotgg/t3code/blob/30c96228067bcd3a49e432ec898e52d4acb04297/apps/web/src/components/RightPanelTabs.tsx#L272-L498)

### Cairnly

Cairnly already has the more general layout engine: every chat owns a nested
Dockview with terminal, Git, browser, plan, todo, memory, subagent, background,
files, and MCP app tools. Browser and terminal can have multiple panels, while
Files is hard-coded to the singleton `tool-files` panel. Its last path is stored
as `ChatSidePanelState.filePath`, and `openFileInFilesPane` activates Files then
replaces the live panel's selected path through an imperative controller.

Evidence:

- [mini-dock component and Files renderer](../../apps/desktop/src/renderer/src/chat-dock/ConversationMiniDock.tsx)
- [singleton Files controller and open action](../../apps/desktop/src/renderer/src/chat-dock/dock-actions.ts)
- [chat-scoped mini-dock and last-file persistence](../../apps/desktop/src/renderer/src/chat-dock/chat-ui-store.ts)

### Consequence

T3 Code feels like a small IDE because files participate in the same tab model
as every other work surface. Cairnly feels like a feature-rich previewer because
file navigation remains state inside one tool tab. The highest-leverage change
is to promote a file path from internal component state to a Dockview panel
descriptor.

## 4. Capability comparison

| Area | T3 Code at the pinned commit | Cairnly today | Assessment |
| --- | --- | --- | --- |
| Workbench surfaces | Ordered, persisted browser/terminal/diff/plan/files/file surfaces per thread; one tab per file; close, close others, close right, close all; middle-click close; empty-surface launcher | Persisted per-chat Dockview with more tool kinds and flexible splits, but one singleton Files panel and one remembered path | **T3 leads for file multitasking. Cairnly has the better host layout to build on.** |
| Explorer layout | Explorer is full-width when no file is selected and a collapsible right-side aside when a file is open | Explorer is a collapsible left-side column; file preview occupies the remainder | Different, not inherently a gap. Preserve left-side placement unless design testing favors T3's right-side explorer. |
| Tree behavior | Compact `@pierre/trees`, empty-directory flattening, built-in hide-non-matches search, initial expansion, external selection reveal with ancestor expansion, refresh | Same tree library, lazy directory loading, Git status/decorations, and all filesystem entries visible by default | **Near parity.** T3 has stronger selection/reveal polish; Cairnly has stronger repository context and avoids eager whole-workspace enumeration. |
| Tree actions | Right-click: Copy mention and Add to chat; multi-selection drag creates composer mentions | Three-dot menu: Preview, Open in editor, Reveal, Copy relative path | **Complementary.** Cairnly should add mention actions and drag/drop without losing its OS/editor actions. |
| File tabs | Every file has a filename/icon tab and persistent active state | Selected file replaces the current file inside Files | **High-priority T3 advantage.** |
| Go to File | Dedicated `mod+p`, server-backed bounded fuzzy/frecency picker, filename/path highlights | `@path` composer picker uses client FZF over the shared 25K index; no standalone Go to File command | **High-priority T3 advantage.** Most Cairnly primitives already exist. |
| Content search | Dedicated `mod+shift+f`; server-backed file-content search with case, whole-word, regex, grouped results, line numbers, result counts, bounded incremental rendering | No filesystem content-search contract or UI | **Largest navigation gap.** |
| File links | Markdown links call `openFile(path, line?)`; repeated opens update and re-run line reveal | Markdown links activate Files and open a relative path, but do not carry a line target into the viewer | **T3 leads.** Add canonical line-aware routing. |
| Text preview | Virtualized `@pierre/diffs` viewer; syntax highlighting; 1 MB partial preview warning; word-wrap preference | `@pierre/diffs` viewer; syntax highlighting; 256 KB files become an unavailable large-file state; per-preview wrap toggle | **T3 leads for large text and virtualization behavior.** |
| Editing | Text files are content-editable; 500 ms debounced optimistic saves; tab shows pending/dirty state | Read-only; no write contract in the provider interface | **Major T3 advantage.** Cairnly should add conflict detection rather than copy blind last-write-wins behavior. |
| Markdown | Source/rendered toggle; rendered task checkboxes write back; preference persists | Source/rendered toggle; rendered Markdown is read-only; source/wrap preferences are component-local | **T3 leads for editing and preference continuity.** |
| Review comments | Line/range selection opens annotations; submitted comments become structured review context in the composer | No line selection, annotation, or review-comment bridge from Files | **Major T3 advantage.** |
| Media | Text, Markdown, images, and supported browser-preview files | Text, Markdown, images, PDF, sandboxed HTML, audio, video, PPT/PPTX; byte streaming and local range support | **Cairnly leads materially. Preserve this.** |
| External open | Open-in picker for configured editors on the primary environment; selected browser-previewable files can open in the browser surface | Detect preferred editor, open local or SSH target in VS Code/Cursor/Zed/Sublime, reveal local file in OS file manager | **Cairnly leads for direct SSH editor targets and reveal.** |
| Git context | Changed files appear as rich cards in the transcript and open the diff surface; file tree is sourced from a Git-aware index | Workspace tree decorates changed paths with Git status; separate Git panel supports stage/unstage/discard and diffs | **Different strengths.** Route all Cairnly Git file clicks through the new file-surface action where preview is intended. |
| Composer integration | Tree context action, copy mention, single/multi-row drag/drop, file review comments | `@path` typeahead with directory drill-down; markdown file links; PPT slide image attachment | **Complementary.** Combine both sets. |
| Remote behavior | Filesystem operations are typed environment RPCs over the same WebSocket used by web/desktop remote clients | One Electron-main provider interface selects local or OpenSSH implementations; media streams over `cairnly-file://` | **Both are remote-capable.** Cairnly must implement every new search/write method in both local and OpenSSH providers. |
| Freshness | Manual tree refresh; index refresh after writes; query atoms and optimistic file cache | 15 s React Query freshness and main-process index cache; `@` invalidates index; manual refresh; no watcher | **Near parity.** Writes will require explicit cache and Git invalidation. |
| Error states | Structured RPC failures, stale-search guards, invalid-regex state, save pending state, partial-preview banner | Loading skeletons, missing/directory/binary/large/media states, provider errors, notifications for open/reveal failures | **Complementary.** Cairnly needs structured search/write errors and dirty-save failures. |
| Test posture | Focused tests for surface persistence, save coordination, optimistic revision state, line reveal, file-tree drag mentions, file picker matching, query state, server indexing/search/read/write, and containment | Strong provider/protocol/media tests; many UI wiring checks are source-regex tests; no behavior test for Files selection, search, context menu, or multi-file state | **T3 leads for interaction logic coverage.** |

## 5. What makes T3 Code feel richer

### 5.1 One action opens a durable file surface

The tree, Go to File picker, project content search, and markdown renderer all
ultimately invoke the right-panel store's line-aware `openFile`. This removes
surface-specific navigation behavior and makes each entry point predictable.

Cairnly has two useful but separate paths today:

- `openFileInFilesPane` for rendered chat links; and
- `useWorkspacePathIndex` / `derivePathSuggestions` for `@path` composer input.

The parity design should make both consumers share a normalized file identity
and an `openFileSurface` action.

### 5.2 Search is treated as a product surface

T3 Code provides two distinct search tasks:

- **Go to File:** bounded, file-only, fuzzy/frecency-ranked results. An empty
  query intentionally shows recent files.
- **Search project contents:** case, whole-word, and regex controls; results
  grouped by file with highlighted source lines and precise line navigation.

The server owns a 25,000-entry path index and a separately configured on-demand
content index so content-search CPU/memory is not paid by ordinary tree and
picker consumers.

Evidence:

- [file picker](https://github.com/pingdotgg/t3code/blob/30c96228067bcd3a49e432ec898e52d4acb04297/apps/web/src/components/files/ProjectFilePicker.tsx#L71-L162)
- [content-search UI](https://github.com/pingdotgg/t3code/blob/30c96228067bcd3a49e432ec898e52d4acb04297/apps/web/src/components/search/ProjectContentSearchDialog.tsx#L94-L315)
- [bounded search-index implementation](https://github.com/pingdotgg/t3code/blob/30c96228067bcd3a49e432ec898e52d4acb04297/apps/server/src/workspace/WorkspaceSearchIndex.ts#L27-L33)
- [default shortcuts and command-palette entries](https://github.com/pingdotgg/t3code/blob/30c96228067bcd3a49e432ec898e52d4acb04297/apps/web/src/components/CommandPalette.tsx#L1396-L1420)

### 5.3 Files participate directly in the conversation

T3 Code's tree is not only navigation. Right-clicking can copy a structured
mention or insert it into the composer. Dragging one or several selected paths
to the composer creates mention payloads. Selecting a range in an editable file
can create a review comment with file path, line range, text, and content
context.

Evidence:

- [tree context actions, selection synchronization, and drag setup](https://github.com/pingdotgg/t3code/blob/30c96228067bcd3a49e432ec898e52d4acb04297/apps/web/src/components/files/FileBrowserPanel.tsx#L136-L249)
- [drag-to-mention controller](https://github.com/pingdotgg/t3code/blob/30c96228067bcd3a49e432ec898e52d4acb04297/apps/web/src/components/files/fileTreeDragMention.ts#L41-L95)
- [editable surface and line annotations](https://github.com/pingdotgg/t3code/blob/30c96228067bcd3a49e432ec898e52d4acb04297/apps/web/src/components/files/FilePreviewPanel.tsx#L374-L690)

### 5.4 Small continuity details compound

T3 Code persists right-panel tabs, active surface, explorer visibility, and the
Markdown rendering preference. It reveals the selected file in the tree without
destroying an active search, scrolls active tabs into view, exposes tab-close
variants, shows a dirty dot, renders a breadcrumb, and centers line-deep-links
in a virtualized file.

No one detail creates the perceived richness. The experience comes from every
entry point landing in the same persistent, stateful model.

## 6. Cairnly advantages to preserve

Parity should not regress the parts where Cairnly is already ahead.

### 6.1 Provider-neutral local and SSH support

[`FilesystemService`](../../apps/desktop/src/main/services/filesystem.ts)
selects a provider by filesystem scope, while
[`LocalFileSystemProvider`](../../apps/desktop/src/main/services/filesystem/local.ts)
and
[`OpenSshFileSystemProvider`](../../apps/desktop/src/main/services/filesystem/openssh.ts)
implement the same list, index, preview, resolve, and stream operations. New
search and write capabilities should extend this interface rather than bypass it
from the renderer.

### 6.2 Stronger media support

[`WorkspaceFilesPanel`](../../apps/desktop/src/renderer/src/features/files/components/WorkspaceFilesPanel.tsx)
routes files to dedicated Markdown, image, PDF, sandboxed HTML, video, audio,
and PowerPoint viewers. The
[`cairnly-file://` protocol](../../apps/desktop/src/main/app/protocol.ts)
streams local or SSH bytes, with range support for local files. This should
remain a first-class part of the new file surface.

### 6.3 Repository-aware explorer

Cairnly overlays Git status on the workspace tree while lazy directory reads keep
dot-prefixed and Git-ignored entries visible. T3 Code's tree has better mention
and selection interaction, but those features do not require removing Cairnly's
repository decorations or filesystem-complete visibility.

### 6.4 Existing composer primitives

Cairnly already has a 25,000-path shared index, FZF matching, directory drill-down,
and a typed Lexical path chip. The new tree and Go to File interactions should
reuse the same mention serialization and query key instead of inventing a
second file-reference format.

## 7. Recommended target experience

The per-chat mini-dock remains the owner of layout. Its tool group can contain:

```text
[Terminal] [Git] [Files] [src/app.tsx ●] [README.md] [Browser] [+]
                         └ active file surface ───────────────┘

File surface subheader:
project / src / app.tsx     Open in…   Markdown/source   Explorer

Main content:
editable or rich preview                         collapsible file tree
```

Expected behaviors:

1. **Files** opens the standalone explorer. Selecting a file opens or focuses a
   `tool-file` tab rather than replacing the explorer's internal selection.
2. File tabs are unique by normalized workspace-relative path and persist per
   chat through the existing Dockview serialization.
3. Reopening an already-open path activates it. A supplied line number updates
   a monotonic reveal request and centers/highlights that line.
4. File tabs show file-type icons, a dirty indicator, middle-click close, and
   close/close-others/close-right/close-all actions.
5. The active file can show/hide the explorer. That preference is renderer UI
   state; filesystem results remain in React Query.
6. Tree context actions include Preview/Open, Add to chat, Copy mention, Open in
   editor, Reveal, and Copy relative path. Drag/drop is an accelerator for Add
   to chat, not the only route.
7. `mod+p` opens Go to File. `mod+shift+f` opens content search. Both open file
   tabs through the same action.
8. Text and Markdown can be edited. Saves are visibly pending, closing a dirty
   tab is guarded, and concurrent agent/external changes cannot be silently
   overwritten.
9. Line selection can create a review comment in the active chat composer.
10. Existing media types continue using their specialized viewers and stay
    read-only unless a format-specific editor is deliberately added later.

## 8. Architecture that fits Cairnly

```mermaid
flowchart LR
  A["Tree, chat links, Git, Go to File, content search"] --> B["openFileSurface(paneId, path, line)"]
  B --> C["Per-chat Dockview tool-file panel"]
  C --> D["React Query file/index/search data"]
  D --> E["Preload IPC contracts"]
  E --> F["FilesystemService"]
  F --> G["Local provider"]
  F --> H["OpenSSH provider"]
  C --> I["Composer mention and review bridge"]
```

### State ownership

Follow [Desktop state ownership](../architecture/desktop-state-ownership.md):

- **Dockview/Zustand:** open file-surface descriptors, active tab, layout,
  explorer visibility, wrap/render preferences, and other renderer-only UI.
- **React Query:** file indexes, previews/contents, search results, revisions,
  pending mutations, errors, and invalidation.
- **Electron main:** provider selection, path containment, indexing, reads,
  writes, content search, streams, and editor/reveal targets.
- **Do not** mirror indexes or file contents into Zustand merely to make them
  available to tabs.

### Prefer extending existing seams

| Existing seam | Recommended evolution |
| --- | --- |
| `PaneToolId`, `TOOL_PANEL_IDS`, `TOOL_COMPONENTS` | Add a restorable `tool-file` component and allow path-derived file panel IDs; keep `tool-files` as the explorer singleton. |
| `openFileInFilesPane` | Replace with canonical `openFileSurface(paneId, relativePath, line?)`; retain a compatibility wrapper while call sites migrate. |
| `ChatSidePanelState.filePath` | Keep only as a migration/recent-file fallback; the serialized Dockview panels and params become the open-file source of truth. |
| `WorkspaceFilesPanel` | Split into a reusable `WorkspaceFileExplorer` and `WorkspaceFileSurface`; share query data and actions. |
| `TreeSurface` | Add right-click positioning, selected-file ancestor reveal/scroll, optional multi-selection, and drag hooks while preserving Git decoration. |
| `CodeFileViewer` | Add virtualizer, line reveal/highlight, optional editable mode, and annotation hooks; continue sharing the diff worker pool. |
| `FilesystemService` / `FileSystemProvider` | Add provider-neutral path search, content search, revisioned text read, and conflict-safe write methods for local and SSH. |
| `useWorkspacePathIndex` | Reuse for the first Go to File slice; later route large/remote queries to bounded provider-side search without changing the picker contract. |
| composer handler registries | Add a pane-scoped file-mention/review insertion bridge alongside the existing image-attachment bridge. |

## 9. Staged implementation plan

### Stage 1 — File surfaces and navigation spine

**Outcome:** multiple files can stay open and every current file entry point uses
one path-aware action.

- Add `tool-file` panels with normalized path and optional `line` /
  `revealRequestId` params.
- Give file tabs file-type icons and safe display names; derive the panel ID from
  a stable encoded or hashed relative path rather than placing arbitrary path
  characters directly in an ID.
- Make the explorer open/focus file panels.
- Route markdown file links and intended Git/diff preview actions through
  `openFileSurface`.
- Restore file tabs through the current mini-dock serializer, validate panel
  params on hydration, and remove file panels when their workspace/chat is
  deleted.
- Add selected-path reveal with ancestor expansion and scroll-to-center without
  stealing focus from a search started in the tree.
- Preserve the existing read-only viewers and external editor/reveal actions.

**Gate:** opening A, B, then A yields two tabs and reactivates A; layout and
active tab survive reload/chat switching; a missing file has a recoverable tab
state; existing media previews still work locally and over SSH.

### Stage 2 — Tree-to-chat interaction and Go to File

**Outcome:** navigation and composer context feel immediate before write support
is introduced.

- Add right-click **Add to chat** and **Copy mention** actions using the existing
  composer path format.
- Add single- and multi-file drag mention payloads plus a keyboard/context-menu
  equivalent.
- Add a dedicated Go to File command and shortcut, initially backed by the
  existing shared index/FZF implementation.
- Show filename, containing directory, type icon, and highlighted matches.
- Make an empty query show a useful browse/recent list. If frecency is added,
  persist only path-use metadata, not filesystem data.
- Add command-palette discovery text such as “Go to file”, “Quick open”, and
  “Find file”.

**Gate:** tree click, tree context action, tree drag, chat link, and Go to File
all resolve the same normalized path and activate the same tab; no duplicate
index fetch occurs for the composer and picker.

### Stage 3 — Provider-side path and content search

**Outcome:** large and remote workspaces gain T3-level project navigation.

- Add structured contracts such as:
  - `fs:searchPaths({ workspaceId, query, kind, limit })`
  - `fs:searchContents({ workspaceId, query, caseSensitive, wholeWord,
    useRegex, limit })`
- Return normalized relative paths, truncation state, and for content results
  line number, line text, and match ranges.
- Implement both providers. Local search may use bounded `rg --json` where
  available with an in-process fallback. SSH search must execute remotely or
  use a bounded remote fallback so results do not require transferring every
  file to the desktop.
- Respect Git ignores and the existing baseline ignore set by default. Make
  hidden/ignored policy explicit in the request rather than changing it
  accidentally between providers.
- Add cancellation, a wall-clock budget, per-file result caps, overall limits,
  stale-query generation guards, structured errors, and invalid-regex results.
- Add the project-content search dialog with case, word, and regex controls;
  group results by file and open the exact line.

**Gate:** equivalent fixtures produce equivalent local and SSH results; ignored
and out-of-root files never appear; stale responses cannot replace newer search
results; 25K-path and 500-match cases remain interactive.

### Stage 4 — Conflict-safe text editing and Markdown write-back

**Outcome:** files become useful working surfaces without risking silent loss of
agent or external edits.

- Add `readTextFile` results with a revision token based on stable metadata and
  content hash, plus bounded partial-read metadata.
- Add `writeTextFile({ path, contents, expectedRevision })`. Reject a stale
  revision instead of overwriting a file changed by the agent, terminal, editor,
  or another Cairnly pane.
- Use containment and realpath checks on writes as rigorously as on reads.
  Local writes should be atomic where practical; SSH writes should use a
  sandbox-checked temporary path and rename when the remote platform supports
  it.
- Add editable `@pierre/diffs` mode for non-truncated text files.
- Keep the canonical query result plus an optimistic edit overlay in React
  Query; debounce saves, serialize writes per file, and never let an older
  completion clear a newer dirty state.
- Show pending/dirty/error indicators in tabs. Flush on safe unmount and guard
  tab/chat/app close when unsaved data remains.
- Provide an explicit conflict surface with Reload, Compare, and Save As/Force
  choices; do not auto-force.
- Persist wrap and Markdown render preferences as renderer preferences.
- Let rendered Markdown task toggles use the same revisioned save path.
- Keep binary and specialized media viewers read-only.

**Gate:** edits survive ordinary tab switches; fast edits serialize correctly;
failed saves remain dirty; concurrent external modification produces a conflict
instead of data loss; local and SSH behavior match.

### Stage 5 — Review comments, continuity, and polish

**Outcome:** Files becomes a conversation-aware review surface and meets the
last-mile quality bar.

- Add line/range selection and comment annotations.
- Insert structured review context containing normalized path, start/end line,
  user comment, and a source revision/hash into the active composer.
- Remap or mark comments stale when the file changes; never silently attach a
  comment to the wrong lines.
- Add breadcrumbs, per-file explorer toggle, partial-preview banner, tab close
  variants, active-tab auto-scroll, and accessible labels/tooltips.
- Batch filesystem/Git invalidations after successful writes. Add lightweight
  local watch invalidation only if measurements show manual/explicit refresh is
  insufficient; use bounded polling or runtime events for SSH rather than a
  permanent noisy command.
- Add an optional recent-files ordering shared by Go to File and explorer
  restore.

**Gate:** line links and content-search results center the right line; review
comments land in the correct chat and carry revision context; dirty close and
conflict flows are keyboard-accessible; no continuous animation or large
rerender loop appears in performance profiling.

## 10. Priorities

### P0 — parity-defining

- per-file persisted tabs;
- canonical line-aware open action;
- Go to File;
- project-content search;
- Add/Copy/drag file mentions;
- conflict-safe editing and dirty state;
- line review comments.

### P1 — continuity and polish

- breadcrumbs and persisted explorer/Markdown/wrap preferences;
- tab context actions and middle-click close;
- partial large-text preview rather than a hard stop;
- precise selected-file reveal without search/focus loss;
- recent-file/frecency ordering.

### Preserve throughout

- local and SSH parity;
- Git status decoration;
- filesystem-complete visibility with bounded lazy directory reads;
- external editor/reveal behavior;
- PDF/HTML/audio/video/PPTX viewers and `cairnly-file://` safety;
- i18n and current theme behavior.

## 11. Risks and mitigations

| Risk | Why it matters | Mitigation |
| --- | --- | --- |
| Agent/editor write races | The coding agent and Files editor can mutate the same path concurrently | Revisioned writes, conflict UI, serialized saves, never unconditional autosave over a stale base |
| SSH latency and bandwidth | Client-side content search would transfer too much data and feel frozen | Provider-side bounded search, cancellation, time budgets, progressive status, equivalent remote tests |
| Path-derived panel identity | Raw paths contain separators, Unicode, case differences, and platform-specific forms | One normalization function, workspace case policy, encoded/hashed panel IDs, path retained in validated params |
| Dock restoration drift | Old layouts or missing workspaces can resurrect invalid panels | Schema guards, migration tests, workspace/chat cleanup, recoverable missing-file state |
| Too many mounted editors | Dockview may retain inactive panel components, increasing memory/worker work | Lazy content loading, shared worker pool/query cache, suspend inactive editor rendering, measure a 20-file scenario |
| Save on unmount | A debounce can be lost when closing a tab or switching chats | Explicit coordinator flush/dispose contract and close guard; integration test app/window shutdown |
| Symlink/path escape on write | Write capability raises the security impact beyond current preview | Reuse lexical and realpath containment, validate parent and final target, atomic temp kept inside root |
| Search policy mismatch | Local, Git, non-Git, and SSH ignore rules can produce confusingly different trees/results | Put hidden/ignored policy in contracts and test the same fixture against each provider |
| Drag-only discoverability/accessibility | Drag/drop excludes keyboard and touch-style interaction | Keep Add to chat in context menu/command palette; drag is only an accelerator |
| UI regression to rich media | Refactoring the monolithic Files panel could accidentally narrow preview support | Extract existing viewers first and keep focused protocol/media tests in every stage |

## 12. Verification strategy

Source assertions and a clean build are not sufficient for this feature. Each
stage should add behavior-level proof.

### Unit and contract tests

- path normalization, case policy, file-panel ID stability, and line parsing;
- Dockview panel-param guards and persisted layout migration;
- fuzzy picker ranking, content-search range mapping, stale-query suppression;
- save coordinator ordering, dirty transitions, flush, failure, and conflicts;
- comment range normalization/remapping and mention serialization;
- local and OpenSSH path containment, symlinks, ignored files, limits, binary,
  partial reads, revision checks, and atomic-write failures.

### Renderer behavior tests

- opening/focusing/closing multiple file tabs and restoring them per chat;
- explorer selection and external reveal during and outside active search;
- context menu and multi-select drag to the correct pane's composer;
- Go to File and content search keyboard flows;
- line reveal in virtualized wrapped and unwrapped files;
- dirty indicators, close guard, save failure, and conflict resolution;
- preservation of Markdown, image, PDF, HTML, audio, video, and PPTX viewers.

### Integrated desktop passes

- local Git workspace with tracked, untracked, hidden, ignored, renamed, and
  deleted files;
- non-Git local folder large enough to hit index truncation;
- OpenSSH workspace with search, preview, edit, external editor target, and
  reconnect/failure cases;
- chat markdown link and content-search result that both open the same file and
  line;
- agent modifies an open dirty file before autosave: verify conflict, no data
  loss, and accurate Git refresh;
- reload, chat switch, workspace deletion, and app close with clean and dirty
  tabs.

### Performance gates

- 25,000 indexed paths: tree search and Go to File stay responsive;
- 1 MB text preview: scrolling and line reveal avoid full-list DOM mounting;
- 20 open file surfaces: inactive surfaces do not continuously render or retain
  unnecessary editor work;
- remote content search: cancellation reaches the provider and stale results do
  not flash;
- no per-keystroke localStorage writes, full index refetch, or unbounded query
  result retention.

## 13. Suggested delivery slices

The safest issue breakdown is vertical rather than one large “filesystem
parity” branch:

1. **Multi-file Dockview surfaces** — read-only, all existing viewers retained.
2. **Unified file-open routing and line deep-links** — chat/tree/Git paths.
3. **Tree mention actions and drag/drop** — composer integration.
4. **Go to File** — shared index, command, shortcut, behavior tests.
5. **Provider search contracts and local implementation.**
6. **OpenSSH search parity and content-search UI.**
7. **Revisioned local/SSH read-write contracts.**
8. **Editable text/Markdown surface, dirty state, and conflict UI.**
9. **Line review comments and final continuity polish.**

Each slice should leave the product usable and preserve the existing media and
remote paths. Do not start with inline editing: the multi-surface identity,
canonical navigation action, and revisioned write contract are prerequisites
for an editor that will not lose user work.

## 14. Bottom line

Cairnly does not need a new tree library or a wholesale T3 Code panel rewrite. It
needs to elevate files into the workbench model it already uses for terminals
and browsers, then connect navigation, search, editing, and chat context to one
canonical file-surface action.

If only one phase is funded, implement Stage 1 plus Go to File: persistent
multi-file tabs will change the perceived richness immediately and establish
the architecture needed by every later feature. Full T3-level parity requires
content search and editable/reviewable files, but those should land only with
provider-neutral SSH support and revision-safe writes. That route preserves
Cairnly's existing advantages while closing the interaction gaps users notice most.
