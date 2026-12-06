# Desktop embedded browser improvements

Proposal based on `origin/master` at `dc02e1c4aacb49f79f9e2670074a0b8a7d488575`,
reviewed on 2026-09-30. Working branch: `feat/browser-improvements`.

The recommendation is to keep Electron's `WebContentsView` and improve the
navigation, presentation, and interaction contracts around it. Start with the
ordinary browsing failures, establish native regression coverage, then improve
agent reliability and browser management in separate slices.

The findings below describe the reviewed baseline. The first implementation
slice is recorded separately below; real sign-in providers and other operating
systems have not been exercised.

The [VS Code source comparison](desktop-browser-vscode-comparison.md) identifies
specific upstream contracts to adapt, with pinned source references and the
limits of what its Google sign-in test plan establishes.

## First slice implemented

- Shared address resolution fixes scheme-less localhost, loopback IPv4/IPv6,
  host ports, paths, queries and fragments. Explicit HTTP/HTTPS stays intact;
  native navigation retains existing absolute URLs such as `about:blank`.
- Only main-frame in-page navigation changes the tab's address.
- New find text recomputes matches; Next, Previous and Enter advance the current
  search using Electron 33's actual option semantics.
- Each embedded WebContents receives its own native context-menu handler for
  selection, editing, Select All, links and images. Closing the page disposes the handler.
  Inspect Element remains a development-only item; download management is a
  later slice.
- Failed loads hide the native view and show an accessible error pane with
  Retry. A successful retry restores the page.

Validation uses the real BrowserPanel, NativeSurfaceAnchor and BrowserViewManager
in an isolated macOS Electron **33.4.11** fixture with a temporary profile and
loopback-only requests. It covers address entry, direct native navigation,
iframe/main-frame history, find progression, and failed-load retry/visibility.
Context menus are checked at Electron's `context-menu` event boundary using
real WebContents and native Menu objects; OS right-click delivery, popup display
and clipboard actions are not verified by this host. Select All is exercised
against the real native page. The menu check fails when the per-view handler is
removed.

Run `npm run test:browser` in `apps/desktop` with an installed Electron
binary. `CAIRNLY_ELECTRON_EXECUTABLE` can select an alternate matching binary.
Verification before the history batching follow-up on 2026-10-04 used
`origin/master` at
`399e59f1e349c218963ab119406c788c2ba357bd`. All 64 browser checks passed: 41 unit
checks, 22 native journeys and their parent test. The native fixture exercises
the production browser/library and import IPC handlers, including new-tab
shortcuts from native content and browser chrome. It uses platform-specific
synthetic profile roots and a Windows junction for its dependency directory.
Orderly Electron shutdown and navigation-completion observation replace the
fixture's forced-exit and request-start races; cancellation stops native child
processes instead of continuing a timed-out suite.

The Desktop build passes, including both Pierre theme bundles. Broad Desktop
tests were run independently because the CJS phase stops the default `npm test`
command on failure. In the same restricted environment, CJS reports 327 passes
and 13 failures; MTS reports 1,709 passes, 46 failures and 15 skips. Both failure
sets exactly match clean `origin/master` with the same dependencies and generated
route tree. A second CJS run with normal desktop permissions reports 328 passes,
9 failures and 3 cancellations, again with identical failing/cancelled tests on
clean master. Full TypeScript reports 24 diagnostics, byte-identical to that clean
baseline. This does not claim an entirely green broad suite.

Import tests use synthetic profiles and exports, and inject the native file
picker's selected path; they do not import personal browsing data.
This is fixture evidence, not installed-app, native Windows/Linux, live-provider
or CI proof. The physical OS file picker and real personal profile import remain
manual verification steps.

### History batching review follow-up

Automatic navigation, title and favicon events now update a pending map without
cloning the full library, publishing IPC snapshots or writing the desktop store.
A timer saves and publishes the combined batch after one second; later events do
not postpone it. The pending map and resulting history are each capped at 5,000
URLs. Snapshots include live pending visits, which are not durable until a save
succeeds. Explicit edits and imports synchronously save those pending visits in
the same transaction before acknowledging success. Removing or clearing pending
history cannot resurrect it after the timer fires.

A failed automatic save retains the latest pending records and retries after
five seconds. Coordinated quit flushes before resource shutdown, and `will-quit`
attempts a final drain and cancels the timer. Forced termination may lose the
pending batch; a final disk failure remains best effort. The coalesced flush
still uses synchronous Electron-store I/O, so this removes repeated event-level
writes rather than all main-process disk work.

The follow-up passes all 49 browser unit checks, including eight new batching,
retry, explicit-write, snapshot-isolation and bounded-queue regressions. The new
macOS native quit journey passed and failed when its drain was disabled. The
full native run is not green: the keyboard journey completed its assertions but
crashed during teardown, and later children timed out during startup. A control
using the unchanged pre-follow-up library and fixture also reproduced the startup
timeout. These results do not establish a new complete native pass.

The Electron build passes. Broad CJS still reports 327 passes and 13 failures;
MTS reports 1,717 passes, 46 failures and 15 skips. The failure sets and all 24
TypeScript diagnostics match the earlier clean-master controls exactly.

A synthetic Node benchmark with the actual Electron-store/Conf implementation,
5,000 history pages and 1,000 bookmarks coalesced 20 navigation/title/favicon
sequences from 60 saves into one save and one notification. The combined flush
took about 21 ms for a 1.24 MB config. This is a storage microbenchmark, not an
installed-app UI latency measurement or cross-platform native proof.

### Platform coverage

The shared navigation, library, importer and presentation code targets macOS,
Windows and Linux through Electron and Node APIs. Shortcut handling uses Cmd on
macOS and Ctrl on Windows/Linux. Profile discovery uses each platform's standard
directories; Windows and Linux discovery branches are exercised with synthetic
directories on this macOS host. Native browser journeys have passed on macOS
arm64 only. Native Windows/Linux rendering, focus, menus, file-picker behavior
and profile locking still require verification on those systems.
The existing Chrome-cookie import is a separate capability: it is enabled on
macOS/Linux and unsupported on Windows. This bookmark/history importer does not
change that restriction.

## Presentation and browser library implemented

A tab's lifetime is independent of permission to present its native view:

- A renderer mount has an identity and increasing bounds sequence. Main rejects
  geometry from detached mounts, old mounts, and older sequence numbers.
- Re-registering waits for fresh measured bounds. Hiding preserves the page's
  viewport and scroll state; closing the last lifetime lease still destroys it.
- Queued layout work reads current visibility. Inactive tabs cannot briefly
  reappear during settle retries. Overlay style changes trigger immediate hiding.
- Screenshot results are accepted only for their current page generation. The
  browser remains a native view: a screenshot is the app-overlay fallback, not
  live DOM compositing.
- Browser shortcuts are shared between native content and chrome. A focus
  request requires the current renderer mount and a visible native view. The
  fixture cannot consistently foreground its window, so physical OS focus
  delivery still requires manual verification.

The local new-tab page uses `about:blank` as its internal address and displays
search, saved bookmarks, and recent visits without a remote start page. New tabs
create distinct native pages and preserve the previous tab. The omnibar offers
keyboard-selectable bookmark/history matches, direct navigation and search.
Google, DuckDuckGo and Bing selection is persisted with the bookmark-bar setting.

`BrowserLibraryService` owns bookmarks, browsing history and preferences in the
main-process desktop store. Renderer views cache IPC snapshots in React Query.
Native top-level navigation records visits, including hidden tabs; title/favicon
updates do not increment visit counts. Legacy renderer history migrates once.
History is capped at 5,000 unique URLs. Bookmark save/edit/remove and individual
or confirmed bulk history removal persist independently of site sessions.
Automatic history storage failures are logged without interrupting navigation;
explicit user writes show an error and can be retried.

### Bookmark and history import

Open **Browser menu → Import browsing data**, or use Import in the bookmarks or
history manager. Choose an installed profile or an export file, select bookmarks,
history or both, review the unique page counts, then confirm Import. The result
reports additions, updated history pages, duplicates, skipped records and pages
omitted by the history limit. Opening or cancelling a preview leaves the library
unchanged.

Supported sources include:

- Chrome, Chromium, Edge and Brave profiles in their standard macOS, Windows and
  Linux locations, using their Bookmarks JSON and History SQLite files.
- Registered Firefox profiles, including custom profile paths, using
  `places.sqlite` for bookmarks and history.
- Netscape bookmark HTML, Chrome bookmark JSON and uncompressed Firefox bookmark
  backup JSON. Bookmark folders are flattened into the current bookmark list.
- Google Takeout browser history, history JSON, Cairnly library JSON, history CSV and
  Chrome/Firefox SQLite databases. CSV accepts URL and visit-date columns, with
  optional title and visit count; ISO dates, Unix timestamps and known browser
  timestamp fields are interpreted by their format.

The merge preserves existing bookmark names and newer local history. Takeout
visit events are consolidated per URL, with the latest title and date. Existing
history uses the greater visit count, so repeating an import does not inflate
counts. A failed durable write preserves the existing library and the preview
for retry. History retains the newest 5,000 unique pages. Text exports are limited
to 20 MiB and 100,000 selected records; database snapshots are limited to 256 MiB.

`BrowserImportService` owns source paths and parsed records in main. The renderer
receives opaque profile IDs and preview counts; file paths come from the native
picker. IPC accepts only the app window's main frame. Preview tokens belong to
that window, expire after ten minutes, and are released on cancellation, success
or window destruction, including when a read finishes after the window closes.
Import does not add an agent-tool endpoint.

Database reads copy the source and any WAL into a private temporary directory,
check that the source generation stayed stable, validate WAL allocation bounds
and apply committed frames in memory. Source files are never written, and
temporary snapshots are removed after reading. The reader follows the
[Chromium history schema](https://raw.githubusercontent.com/chromium/chromium/main/components/history/core/browser/url_database.cc),
[Firefox Places schema](https://raw.githubusercontent.com/mozilla-firefox/firefox/main/toolkit/components/places/nsPlacesTables.h),
[SQLite WAL format](https://www.sqlite.org/fileformat2.html#walformat) and
[Google's Chrome export schema](https://developers.google.com/data-portability/schema-reference/chrome).

Regression coverage exercises synthetic exports, real SQLite databases with
committed WAL frames, unchanged source bytes, category selection, owner/token
validation, expiry, deduplication, durable writes and retry. Native journeys use
the production import service and IPC with the real BrowserPanel, checking
preview-before-write, picker cancellation, profile capabilities, another window's
denied request, cleanup after window closure, Chinese copy and narrow layouts.
The import dialog explicitly hides the native browser view and restores it when
closed.

### UI review

| Before | After | Why |
| --- | --- | --- |
| Address input with limited suggestions | Accessible combobox with history/bookmark results and keyboard selection | Makes saved and recently visited pages reachable without another panel |
| Remote search homepage | Local new-tab page with search, bookmarks and recent visits | Starts quickly and gives new tabs a clear home |
| Renderer-only autocomplete history | Main-process library with searchable managers and durable editing/removal | Makes browsing data consistent across tabs and restarts |
| Fixed toolbar crowds narrow panes | Secondary actions move into the menu below 540px; New tab also moves below 360px | Preserves the address field in small dock splits |
| App overlays can be covered by the native page | Current visibility and mount/sequence guards, with a screenshot fallback | Prevents stale layout work from resurfacing hidden content |

Existing Button, Dialog and DropdownMenu primitives, Lucide icons, semantic
colors, font-size tokens and the app's light/dark themes are reused. New copy is
localized in English and Chinese. Fixtures inspect wide, 390px and 320px layouts,
empty states, library editing, preference write failures/retry and light mode.
The omnibar uses master's shared menu surface and selected/hover tokens; the
native fixture follows master's mode and appearance initialization APIs.

## Existing implementation

| Layer | Current responsibility | Owning code |
| --- | --- | --- |
| Dock integration | One dock panel per tab; restore each tab's URL, title, favicon and loading indicator; report visibility; remove tabs | `apps/desktop/src/renderer/src/features/browser/lib/register-browser-surface.tsx`, `chat-dock/dock-actions.ts` |
| React browser chrome | Address/search input, history suggestions, back/forward, reload/stop, zoom, find, cookie-import banner, open externally, agent indicator | `features/browser/components/BrowserPanel.tsx` |
| Native presentation | Measure DOM slot, report bounds, detect overlays, capture a placeholder before hiding | `features/browser/components/NativeSurfaceAnchor.tsx`, `features/browser/lib/surface-occlusion.ts` |
| Main-process service | Open/focus/close panels through SurfaceDisplayService; maintain agent-visible tab records; await native registration | `apps/desktop/src/main/services/browser/ChatBrowserService.ts` |
| Native browser | Create sandboxed views, own navigation, placement, leases, popups, dialog shim, diagnostics and CDP actions | `apps/desktop/src/main/services/browser/BrowserViewManager.ts` |
| Agent interface | Browser tool schemas, routing, activity indicator and cancellation for text waits | `main/services/desktop-mcp/DesktopMcpToolRouter.ts`, `main/services/desktop-mcp/process/index.ts` |
| Session | Shared persistent `persist:cairnly-browser` partition, Chrome cookie import, device-permission policy | `main/services/browser/chrome-cookie-importer.ts`, `BrowserViewManager.configureBrowserSession` |

Shortened renderer paths above are relative to
`apps/desktop/src/renderer/src/`; shortened main paths are relative to
`apps/desktop/src/`.

Several useful behaviors already exist: multiple tabs, background tab requests,
per-tab URL restoration, zoom, find, stop, external opening, page title/favicon
updates, bounded console/network buffers, and an agent activity indicator.
Views have named panel/agent leases, stale-detach protection, and pane/dock
reconciliation. Those should remain covered as the feature changes.

The browser is a native child view, outside the React DOM. CSS stacking cannot
place an app dropdown over it. The current solution hides the whole native page
when an overlay intersects it, using a screenshot as a placeholder. That
constraint explains several presentation problems; toolbar styling alone cannot
resolve them.

## Findings and proposed behavior

“Reproduced” below means the existing URL functions were executed with the
listed inputs. “Source finding” means the owning code establishes the behavior
or missing wiring. “Native verification” identifies effects that still need an
Electron reproduction.

| Priority | Finding and evidence | Proposed behavior |
| --- | --- | --- |
| First | **Local development URLs fail normalization.** Reproduced: `localhost:3000` stays `localhost:3000`, because the scheme regex treats `localhost:` as a scheme. `127.0.0.1:3000` becomes `https://127.0.0.1:3000`. `BrowserPanel.tsx:69–95`. | A shared address resolver recognizes loopback hosts, IPv4/IPv6, ports, paths, queries and fragments. Loopback addresses without a scheme use HTTP; explicit schemes remain explicit. |
| First | **URLs with queries become searches.** Reproduced: `example.com/path?tab=preview` becomes a Google search. Query characters exclude scheme-less URLs. `BrowserPanel.tsx:75`. | A valid host/path/query is navigated intact. Actual search text remains a search. UI resolution and main-process URL policy use the same tested contract. |
| First | **Page errors are placed underneath the native view.** Source finding: the error banner overlaps the anchor, the anchor stays visible on error, and the banner is neither portalled nor registered as an inline overlay. Its dismiss button only clears `localError`, while main-process `browserState.error` remains. `BrowserPanel.tsx:808–829`, `surface-occlusion.ts:52–64`. Actual occlusion requires native verification. | Keep recoverable warnings in reserved chrome outside the page rectangle. Fatal failure/crash replaces the page slot with a visible Retry/Open externally state and hides native content. Error dismissal has explicit semantics. |
| First | **Embedded views lack the app's context menu.** Source finding: `main/index.ts:91` calls `electron-context-menu` globally. The installed helper enumerates BrowserWindows and subscribes to `browser-window-created`; native browser view creation never attaches it explicitly. | Attach a native menu to each browser webContents. Offer copy/paste/select all, copy link, open link in foreground/background tab, open externally, and save image where relevant. Dispose the menu with the view. |
| First | **Find-next is wired with the wrong session flag for the locked Electron version.** The UI sends `findNext: false` for initial searches and `true` for continuation; the manager passes it through. Electron 33.4.11 maps this field directly to Chromium `new_session`. | Use an app-level `start`/`next`/`previous` contract, translate the Electron option in one adapter, and retain the request ID so old results cannot update a new query or steal focus. Verify advancement in a real repeated-text page. |
| First | **A subframe can replace the tab URL.** Source finding: `did-navigate-in-page` ignores `isMainFrame`, although Electron emits it for any frame. `BrowserViewManager.ts:1518–1520`. | Update the omnibox, restored URL, history and agent tab metadata only from top-level navigation. Refresh back/forward availability on same-document navigation too. |
| Next | **Navigation intent and committed page state are conflated.** Source finding: `navigate` overwrites the tab URL before loading; React immediately calls URL persistence and records history on URL/title changes without checking a successful commit. `BrowserViewManager.ts:328–363`, `BrowserPanel.tsx:349–368`. | Track requested URL separately from committed URL, with a navigation generation. Record successful visits once, update titles without adding a visit, and prevent superseded loads from overwriting newer state. |
| Next | **Bounds lack the stale-instance protection already used for detach.** Bounds carry only browser ID and rectangle; detach carries renderer instance ID. Hidden views are also resized to zero. `browser-surface-types.ts:277–280`, `BrowserViewManager.updateBounds`, `hideRecord`. Race and viewport consequences need native verification. | Add renderer attachment generation and monotonically increasing bounds revision. Reject stale updates. Separate “not presented” from page viewport size so hiding for a menu does not collapse the page's layout. |
| Next | **Every page's JavaScript dialogs are silently answered.** Source finding: all views disable dialogs; the injected shim ignores alerts and defaults confirms/prompts to Cancel. The agent tool changes a future policy rather than answering a pending dialog. `BrowserViewManager.ts:82–114`, `1403–1498`. | Introduce a tab-scoped pending dialog with visible user controls. A page may pause while awaiting an answer, while the app remains responsive. Agent handling must address a specific pending dialog or a one-action policy that expires, with cancellation and a deadline. Prototype actual CDP dialog handling before replacing the shim. |
| Next | **Popup handling depends heavily on Chromium disposition.** Source finding: HTTP(S) foreground/background dispositions become dock tabs; other HTTP(S) dispositions become windows; every non-HTTP(S) URL is sent to the OS, including empty/about:blank requests. `window-open-policy.ts`, `BrowserViewManager.handleWindowOpen`. Actual provider compatibility is unverified. | One explicit policy for links, OAuth child windows, blank-then-navigate popups, and external protocols. Preserve session and opener semantics where sign-in needs them. Tie each popup to its originating tab and close/reconcile it when that owner closes. |
| Next | **Downloads have no browser-owned UI or lifecycle.** Source search found no main-process `will-download` registration. Chromium may still provide a default save flow; a broken download has not been demonstrated. | Use the existing browser session's DownloadItem flow. Show destination, progress, cancel, failure and completion, with Open/Reveal. Keep authenticated downloads in that session. Exercise PDF viewing and native file upload alongside downloads. |
| Next | **Keyboard routing is incomplete and split-pane find can target several panels.** Native-page handling forwards close/new-panel/find only. Every visible BrowserPanel listens on `window` for Cmd/Ctrl+F, so more than one split can respond. `BrowserPanel.tsx:273–286`, `BrowserViewManager.ts:1564–1581`. | Route browser commands to the focused surface: Cmd/Ctrl+L, reload/hard reload, Escape, history, find and zoom. Give toolbar/omnibox explicit accessibility labels and combobox relationships. Keep the external-opening action reachable when find is open and at narrow widths. |
| Later | **Native actions have limited readiness, timeout and recovery contracts.** `openVisible` returns a placeholder after five seconds; CDP send has no deadline or detach recovery; cancellation wraps text waits, not most actions. Accessibility refs are raw document node IDs. `ChatBrowserService.ts:113–118`, `BrowserCdpBridge.ts:36–47`, `DesktopMcpToolRouter.call`, `accessibility-snapshot.ts`. | Report opening/ready/failed separately; make actions await usable native readiness; serialize mutating actions per tab; bound/cancel commands; tag refs with document generation; handle detach/crash with an actionable result. Re-enable required CDP domains after reattachment. |
| Later | **Agent target actions trust the supplied browser ID.** List/open use chat context, while existing-tab handlers are passed the ID without checking its workspace/chat owner. This is separate from the intentional shared-login policy. `DesktopMcpToolRouter.ts:35–85`, `114–118`, `176–185`. | Check target ownership against trusted connection context before every read or action, and cancel queued actions when the user takes control or closes the tab. Retain the current session-sharing decision until a separate product change is made. |
| Later | **State publication does unnecessary dock work.** Every native state event runs URL/title/favicon callbacks; URL and favicon update dock parameters without checking for changes. Every anchor also observes the entire DOM subtree for presence. `BrowserPanel.applyBrowserState`, `register-browser-surface.tsx:103–127`, `NativeSurfaceAnchor.tsx:221–253`. Performance impact needs measurement. | Publish meaningful state changes, subscribe by browser ID, update dock params only when changed, coalesce persistence, and share anchor-presence observation. Measure with several tabs and a streaming chat before optimizing further. |

## Proposed user experience

Keep the browser as a chat side-panel tool, with the same dock tabs as today.
Give it a compact toolbar: back/forward, reload/stop, an address field, a small
agent-status chip, and an overflow menu. Find gets a second chrome row when
needed so it does not squeeze the address field or remove external opening.
Zoom, downloads, browser data and page tools live in the menu.

A fresh tab should show a small local start page with a focused address/search
field and recent pages. This avoids an automatic Google navigation on every
new tab. Search-provider and default-page preferences can follow after the URL
contract is fixed. Preserve actual challenge/error URLs rather than rewriting
Google `/sorry/index` to the homepage on restore.

Errors should describe an action the user can take: Retry, open externally, or
close the tab. A slow page retains Stop; an unresponsive page gets a visible
status instead of only a log line. Add a clear zoom/viewport reset, especially
after an agent uses `browser_resize`: `clearViewportOverride` currently has no
caller outside its definition.

The agent indicator should remain compact and leave the address readable.
“Take control” must stop that tab's queued automation, rather than merely
allowing the user and agent to send input concurrently.

### Google sign-in compatibility boundary

The user supplied a Google sign-in rejection reading “This browser or app may
not be secure.” In this embedded-browser context, the likely explanation is
Google's documented restriction on embedded and software-controlled browsers.
[Google Account Help](https://support.google.com/accounts/answer/7675428?hl=en)
lists both, and Google's [OAuth policy](https://developers.google.com/identity/protocols/oauth2/policies)
prohibits authorization requests in an app-controlled embedded user-agent.
The screenshot does not establish the exact server-side rejection signal.

Cairnly creates an Electron WebContentsView and already supplies a Chrome-style
user agent. Changing that string or improving popup handling does not establish
supported Google sign-in. For integrations Cairnly owns, use an external browser
authorization flow with an app callback. For arbitrary sites visited in the
embedded browser, offer external opening with a clear explanation: Chrome and
Cairnly use separate cookie stores, so signing in externally does not automatically
sign in the embedded tab. Do not promise that an OAuth callback transfers a
third-party website's browser session. Keep local OAuth-fixture success and
actual provider acceptance as separate checks.

## Implementation approach

### Browser foundation

Treat engine maintenance as a separate app-wide workstream. At review time the
lockfile pinned Electron 33.4.11; select and validate a maintained stable Electron release,
which also updates the bundled Chromium engine. (Update 2026-10-19: Electron
44.9.0 lands as its own change, `feat/electron-44`. Its `findInPage` still maps
`findNext` to Chromium's `new_session`.) Electron supports its
[latest three stable major versions](https://www.electronjs.org/docs/latest/tutorial/electron-timelines#version-support-policy).
Validate native modules, renderer behavior and packaging alongside the browser;
the engine upgrade should not be hidden inside a toolbar change. A newer engine
does not override a provider's embedded-browser authorization policy.

Ordinary browsing should preserve website semantics. The current implementation
installs dialog overrides and console/network CDP capture on every tab at
creation. Give dialog handling its own tab-scoped contract and make diagnostic
capture an explicit, bounded capability, with a stated start time so callers
know whether initial-load events were captured. Automation remains an adapter
over the same live tab, with explicit control, cancellation and ownership;
disabling that adapter is not a promise that Google will accept embedded login.

Separate a tab's page lifetime from its presentation. A background tab remains
a usable page with a stable viewport; temporary overlay hiding changes
presentation only. Recover a crashed page while retaining its dock tab and
committed URL, and expose a clear Reload action. Keep the normal hide-and-
placeholder approach initially, then measure flicker and interaction loss
before deciding whether a dedicated native overlay view is justified.

Keep native views and their leases. Introduce focused modules as each behavior
is corrected; extracting the 2,191-line manager first would create a large
review without establishing better browser behavior.

| Module | Contract |
| --- | --- |
| Browser navigation | Input resolution, URL policy, requested/committed URL, document generation, top-level history, classified failures |
| Native surface coordination | Attachment generation, bounds revision, focused surface, overlay reasons, preserved viewport, screenshot fallback |
| Browser interactions | Context menus, keyboard commands, pending dialogs and popup ownership |
| Browser downloads | Session-owned download lifecycle and renderer subscriptions |
| Browser automation | Readiness, target ownership, per-tab action queue, cancellation, deadlines, document-scoped refs and CDP recovery |
| Renderer browser UI | Toolbar, omnibox, find and error components with browser-ID subscriptions |

Respect [Desktop state ownership](../architecture/desktop-state-ownership.md):
main process owns live native tab state and session policy; the renderer owns
dock layout, address drafts and restore preferences. Use React Query for
IPC-fetched records such as cookie-import status and browser-data settings,
with typed subscriptions/invalidation for live updates. Do not persist live
CDP handles, readiness, errors or agent activity in the layout store.

Use the existing shared persistent session for the initial reliability slices.
Profile isolation or a per-page agent-sharing control changes a documented
product decision and should have its own design/migration. The accepted
boundary is described in
[Embedded browser agent trust](../architecture/embedded-browser-agent-trust.md).
Site permissions should show the current policy and explain denied requests;
new grants need explicit user controls. Browser-data clearing should state its
scope and give history and site sessions separate actions.

## Delivery order and acceptance

| Slice | Work | Acceptance evidence |
| --- | --- | --- |
| 1. Basic browsing | Shared URL resolver; top-level navigation; correct find progression; embedded context menu; visible failure/retry state | Loopback and query URLs navigate correctly. Find cycles forward/backward. Iframe hash changes cannot alter the omnibox. Native error recovery and copy/paste/link menus work. |
| 2. Native presentation and focus | Attachment/bounds generations; preserve viewport while hidden; focused shortcut routing; reduce redundant dock updates | Rapid tab/chat/split switches, pane moves, renderer reloads, modal/dropdown open/close and app zoom leave exactly the intended view visible. Cmd/Ctrl+L/F acts on one focused browser. Screenshot coordinates match on mixed-DPI displays. |
| 3. Web interaction compatibility | Pending dialogs; bounded popup ownership; downloads/PDF/upload behavior; clear viewport override | Confirm/prompt values reach the site. OAuth fixture keeps its opener callback. Closing the owning tab reaps its popup. An authenticated file download reports progress/cancel/completion. Upload and PDF checks pass. |
| 4. Agent reliability | Native readiness; contextual ownership; per-tab action ordering; cancellation/deadlines; ref generations; CDP detach recovery; Take control | Open then act succeeds deterministically. A stale ref or wrong-context target fails clearly. Closing/taking control cancels queued writes and settles running operations. A debugger detach does not silently disable diagnostics or dialog handling. |
| 5. Browser management | Local start page, recent/history controls, clear site data, per-site permission status, compact toolbar/accessibility polish | Restored tabs keep their own committed URLs. A new tab starts locally. Clearing history leaves site sessions intact; clearing site sessions has an explicit scope. Toolbar remains usable in narrow splits and by keyboard. |

The first implementation change should be slice 1 with a native regression
fixture. Surface/focus work follows, before adding more browser features.

Create an isolated Electron test harness using the real BrowserViewManager and
BrowserPanel, a disposable user-data directory, and local fixture servers. A
second origin covers iframe and opener behavior. Fixtures should include SPA
history, repeated-text find, delayed/failed navigation, alert/confirm/prompt,
foreground/background links, blank OAuth popups, file upload, authenticated
downloads and a PDF. Verify both IPC state and the visible native result.

Keep pure tests for URL resolution and policy, and service fakes for routing and
leases. Add meaningful native checks for behaviors mocks cannot prove. Run the
native matrix on macOS, Windows and Linux before claiming cross-platform
compatibility; real sign-in providers remain a separate manual check.

## Validation performed for this review

The following existing focused checks passed: **83 tests, 0 failures** using
Node 22.18.0. No browser implementation changes were made for this review.

```bash
cd apps/desktop
node --import tsx --test \
  tests/browser-cdp-bridge.test.mts \
  tests/browser-diagnostics.test.mts \
  tests/browser-snapshot-filter.test.mts \
  tests/browser-view-leases.test.mts \
  tests/browser-window-open-policy.test.mts \
  tests/chat-browser-pane-teardown.test.mts \
  tests/surface-occlusion.test.mts \
  tests/desktop-mcp-service.test.mts \
  tests/surface-display-service.test.mts
```

The URL reproductions executed the existing `looksLikeUrl`, `normalizeUrl` and
`resolveQuery` bodies extracted from BrowserPanel, without modifying them.
Other findings were traced through renderer, preload, IPC, main service and
agent routing. This is source and focused-test evidence, not native application,
installed-package, live-provider or current-head CI proof.

## Electron references checked

The lockfile selects Electron **33.4.11**. Version-specific behavior was checked
against the corresponding upstream source/docs where relevant:

- [Electron 33.4.11 find implementation](https://github.com/electron/electron/blob/v33.4.11/shell/browser/api/electron_api_web_contents.cc#L3061-L3078)
  maps `findNext` to `new_session`; the
  [versioned webContents documentation](https://github.com/electron/electron/blob/v33.4.11/docs/api/web-contents.md#contentsfindinpagetext-options)
  describes the same polarity and identifies subframe in-page events.
- [Electron debugger detach contract](https://github.com/electron/electron/blob/v33.4.11/docs/api/debugger.md#event-detach)
  covers debugger termination when DevTools opens. A browser inspection feature
  needs coordinated recovery rather than assuming a permanent CDP attachment.
- [WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view)
  is the native view API already used by this implementation.
- [Session download events](https://www.electronjs.org/docs/latest/api/session#event-will-download)
  provide a session-owned download hook. Use the Electron 33 signature for the
  first implementation; newer documentation includes later additions.
