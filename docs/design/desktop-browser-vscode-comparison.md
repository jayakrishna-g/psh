# VS Code integrated browser comparison

Reviewed on 2026-09-30 against Microsoft VS Code `main` at
[`da647e9a7f0af77053549589a8e8927d6a07f153`](https://github.com/microsoft/vscode/tree/da647e9a7f0af77053549589a8e8927d6a07f153).
This is a source comparison, not a claim that every feature is in the current
stable release. Cairnly findings refer to the baseline in the
[browser improvement proposal](desktop-browser-improvements.md).

## Recommendation

Keep Cairnly's `WebContentsView`, dock integration and panel/agent leases. Borrow
VS Code's explicit contracts for native presentation, navigation, sessions,
site permissions, focused keyboard routing and agent target access. Adapt the
contracts to Cairnly's IPC and React components rather than importing VS Code's
workbench framework.

Start with the directly matching defects: URL classification, top-level
navigation, find progression, embedded context menus and native error visibility.
Follow with viewport-preserving hiding and focus coordination. Session isolation
and explicit sharing are worthwhile, but they change Cairnly's accepted product
boundary and need a separate migration design.

## What VS Code actually implements

The current integrated browser creates an Electron `WebContentsView` with
`nodeIntegration: false`, `contextIsolation: true`, `sandbox: true` and
`webviewTag: false`. This is the same core primitive and isolation approach
already used by Cairnly. The older Simple Browser used an iframe in a webview;
switching Cairnly to that older implementation would lose capability.
[Native view construction](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-main/browserView.ts#L142-L184).

The main process owns the native view, live page state and session policy.
Renderer models mirror events and issue commands through IPC. The service
installs event forwarding before starting the initial navigation. Playwright
runs outside the main process and connects through a CDP proxy to an authorized
subset of the existing native tabs.
[Creation/event forwarding](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-main/browserViewMainService.ts#L457-L499),
[Playwright connection](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/node/playwrightService.ts#L114-L167).

## Patterns to borrow

| Area | Verified VS Code behavior | Cairnly adaptation |
| --- | --- | --- |
| Native presentation | Native visibility requires an active editor, a loaded URL, no overlapping overlay and no page error. Hiding preserves bounds. Screenshot results carry a sequence check. | Give `NativeSurfaceAnchor` an explicit error/overlay/attachment visibility contract; stop zeroing the page viewport on temporary hide; reject stale captures and bounds. |
| Navigation | Only main-frame in-page navigation changes the omnibox. Load failures and renderer crashes produce explicit state. Navigation records update history, with later title/favicon updates modifying the entry. | Main-frame guard first; separate address draft, requested URL and committed URL; classify aborted navigation separately from failure. |
| Omnibox | A pure classifier distinguishes URL, query and ambiguous input. It disambiguates `localhost:3000` from a scheme and handles IP literals, ports, queries and fragments. | Extract a shared resolver used by renderer and agent entry points. Keep Cairnly's own allowed scheme policy and deliberate loopback HTTP defaults. |
| Find | API calls say `recompute: true` for a new search and `false` for next/previous; main translates this to Electron's confusing `findNext` name. | Use this clearer internal name and correct the current reversed initial/continuation behavior. |
| Context menu and keyboard | Native web contents explicitly install a context menu. Isolated preload routing preserves OS editing shortcuts and forwards appropriate trusted key events to focused workbench commands. | Wire the embedded web contents directly; add focused Cmd/Ctrl+L/F/R routing while preserving page editing. Use the smallest bridge needed, with no privileged app API exposed to pages. |
| Storage | Global, workspace and ephemeral sessions are distinct identities. Agent-created pages have an in-memory agent storage scope. | Add an intentional profile policy later; distinguish session ID from tab ID and chat ID. Preserve existing saved logins during migration. |
| Agent access | Main-process audience membership controls which CDP targets a client sees. Unsharing removes the target and its descendants from the group. | Enforce permitted browser IDs in main/tool routing, add Share/Stop Sharing controls if adopting the new boundary, and settle queued/running actions explicitly on revocation. |
| Site permissions | A session-owned per-origin store drives both permission request and check handlers, prompts the owning view, and persists decisions for persistent sessions. | Replace silent blanket denial with visible policy and an explicit allow/deny flow for supported capabilities. Default undecided capabilities to denied while awaiting a decision. |
| UI structure | Navigation, find, errors, sharing, storage, permissions and native rendering are separate editor contributions with scoped lifetimes. | Extract focused React components and main services as each behavior is corrected; retain Dockview rather than adopting VS Code's editor registry. |
| Native testing | Smoke journeys cover navigation, find/keyboard, permissions, overlays/chat attachments, sharing revocation and page lifecycle across tab changes/popups/restart. | Add a real Electron fixture journey around the existing manager and panel, beyond pure helper/fake tests. |

Source anchors for the table:

- [Visibility and screenshot generations](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/workbench/contrib/browserView/electron-browser/webContentsViewHost.ts#L151-L231)
  and [bounds-preserving visibility](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-main/browserView.ts#L681-L740).
- [Navigation/error handling](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-main/browserView.ts#L343-L450).
- [Omnibox classifier](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/workbench/contrib/browserView/common/browserSearch.ts#L270-L420)
  and [parser cases](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/workbench/contrib/browserView/test/common/browserSearch.test.ts).
- [Find UI contract](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/workbench/contrib/browserView/electron-browser/features/browserEditorFindFeature.ts#L136-L155)
  and [Electron translation](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-main/browserView.ts#L971-L980).
- [Native context menu](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-main/browserViewMainService.ts#L555-L700)
  and [trusted keyboard routing](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-browser/preload-browserView.ts#L44-L136).
- [Storage identity](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-main/browserSession.ts#L134-L220),
  [share/revoke model](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/workbench/contrib/browserView/common/browserView.ts#L955-L1034)
  and [dynamic CDP membership](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-main/browserViewGroup.ts#L109-L218).
- [Session-owned permissions](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-main/browserSessionPermissions.ts)
  and [permission UI lifecycle](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/workbench/contrib/browserView/electron-browser/features/browserPermissionsFeature.ts#L67-L96).
- [Feature contributions](https://github.com/microsoft/vscode/tree/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/workbench/contrib/browserView/electron-browser/features)
  and [native smoke scenarios](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/test/smoke/src/areas/browserView/browserView.test.ts#L106-L369).

## Important adaptation details

The overlay strategy is directly applicable, but copy its contract rather than
its DOM selectors. VS Code checks actual overlap and DOM hit-testing, including
shadow-root overlays. Its host constructs an overlay manager per host; it does
not demonstrate a single shared observer for all tabs. Cairnly can investigate
shared observation if profiling justifies it. Similarly, VS Code refreshes
placeholder screenshots roughly once a second; Cairnly should measure cost before
adopting that cadence across multiple visible tabs.
[Overlay hit-testing](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/workbench/contrib/browserView/electron-browser/overlayManager.ts#L258-L326),
[host ownership](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/workbench/contrib/browserView/electron-browser/webContentsViewHost.ts#L44-L64).

Session isolation and agent visibility solve different problems. A group limits
which targets a CDP client sees; a session controls shared cookies and storage.
Sharing one authenticated page can still expose the authority of its session.
VS Code's share confirmation explicitly mentions access to saved data including
cookies, and network filtering can require opening a new shareable tab in a
different session. Cairnly should preserve its narrower enumerated browser tools;
adopting this pattern does not require adding raw CDP, cookie access or arbitrary
Playwright code to the model-facing API.
[Sharing confirmation and session change](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/workbench/contrib/browserView/common/browserView.ts#L971-L1034),
[main storage-policy enforcement](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-main/browserViewMainService.ts#L192-L207).

For dialogs, borrow the pending-dialog state model rather than today's Cairnly shim
that predetermines future `confirm`/`prompt` results. VS Code's action wrapper
reports an interrupt when a dialog appears, then handles the actual dialog.
Its source explicitly notes that interrupting the result does not cancel the
underlying action. Cairnly still needs its own deadline, cancellation and action
ordering guarantees.
[Dialog/action contract](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/node/playwrightTab.ts#L77-L106),
[interrupted action semantics](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/node/playwrightTab.ts#L156-L202).

VS Code lets Electron complete allowed `window.open()` calls by returning the
child view's actual web contents from `createWindow`, preserving the browser
opener relationship. It deliberately permits normal child tabs to outlive their
opener. Adapt this for Cairnly's normal tabs; transient authentication popups need
an explicit ownership policy rather than treating all children identically.
[Popup construction](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/src/vs/platform/browserView/electron-main/browserView.ts#L187-L234).

The reviewed VS Code revision targets Electron **43.7.3**, whereas Cairnly's lockfile
selects **33.4.11**. This shows an engine-maintenance gap, but the exact upstream
version is not an automatic upgrade recommendation: VS Code also carries its
own build configuration. Select a maintained upstream Electron version and
validate Cairnly's app, native dependencies and packaging together.
[VS Code build target](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/.npmrc).

## Google sign-in: what this comparison establishes

VS Code's January 2026 [core browsing test plan](https://github.com/microsoft/vscode/issues/290591)
includes Google sign-in. That is a compatibility target, not evidence that this
review completed a successful sign-in or that Google grants VS Code an exemption.
The reviewed native view/session code contains no dedicated Google trust
handshake; it remains an application-controlled Chromium view with inspection
and automation capabilities.

Avoid the absolute claim that every manual Google login in any embedded browser
must fail. Equally, do not equate a successful manual login with Google approval
of Cairnly-owned embedded OAuth. Google's [OAuth policy](https://developers.google.com/identity/protocols/oauth2/policies#use-secure-browsers)
still prohibits authorization requests in an app-controlled embedded user-agent.
For Cairnly-owned Google integrations, keep external authorization with a callback.

A useful next diagnostic is to reproduce the same entry URL and flow in current
VS Code and an isolated Cairnly instance, with manual input and no agent attachment.
Record engine version, user agent, popup/opener behavior and the visible failure
without collecting credentials or cookies. Compare Cairnly with diagnostics disabled
and normal dialog semantics. This can identify compatibility differences; it
cannot infer the exact server-side rejection rule from the screenshot alone.

## Reuse and verification scope

VS Code's repository is [MIT licensed](https://github.com/microsoft/vscode/blob/da647e9a7f0af77053549589a8e8927d6a07f153/LICENSE.txt).
Small independent helpers can be adapted with the required attribution when
source is copied. Most browser files depend heavily on VS Code's service,
editor, context-key and disposable infrastructure, so wholesale transplantation
would introduce unnecessary coupling.

This comparison inspected source, documentation and upstream test definitions.
It did not run VS Code's tests, launch either native application, attempt Google
sign-in or modify Cairnly's browser implementation. The proposal's earlier 83 passing
focused Cairnly checks remain baseline evidence only.
