# Runtime Spaces review follow-up (!739)

Scope: the reviews of `6f707fce1` and `e1f337942`, rebased on
`origin/master` at `399e59f1e349c218963ab119406c788c2ba357bd`. Keep the account,
Space, endpoint-generation, and process-identity fences. Do not remove data,
auto-post actions, or borrow a different machine's runtime to make a disconnected
page appear available. This document records the branch's follow-up fixes.

## Completion checklist

- [x] 1. Chat deep links select the chat's owning Space (including Pet).
- [x] 2. Connecting/reconnecting never overwrites a Space's integration tokens.
- [x] 3. Disconnect and remove saved SSH Spaces without deleting runtime data.
- [x] 4. Normal local stop/migration retains retryable failure behavior.
- [x] 5. Force stop verifies the expected process is gone, even without a record.
- [x] 6. Daily Brief URL normalization does not cancel its connection attempt
  (Daily Brief has since been removed from Desktop).
- [x] 7. Auxiliary/Pet windows receive current Space snapshots.
- [x] 8. MR refresh failures preserve verified data and unsent comment drafts.
- [x] 9. Existing customized accent migrates to the local Space.
- [x] 10. Logout/re-login replaces the Space query observer/cache owner.
- [x] 11. Runtime restarts do not replay startup Space restoration.
- [x] 12. Selecting the already-active Space does not revoke action ownership.
- [x] 13. MR chat discovery supports slow runtimes without duplicate launches.
- [x] 14. Harness polling does not disable verified actions.
- [x] 15. Hidden conversations pause model-catalog polling, not their streams.
- [x] 16. Projectless New Chat can use the active machine's global capabilities.
- [x] 17. Skill installation updates the correct scoped inventory cache.
- [x] 18. Space cycling is not blocked by automatic connection progress dialogs.
- [x] 19. Keyboard Space switching restores focus in the visible destination.
- [x] 20. Startup keeps the persisted accent until an authoritative snapshot.

Each code change needs a failing regression test first and a fresh passing result
afterward. Local verification requires the focused integration suites, build,
and baseline-relative typecheck. Publishing is a separate authorized step that
requires remote SHA parity and an updated MR. Native tests
with controlled IPC/HTTP do not prove live SSH, production services,
Windows/Linux, or packaged-app behavior; keep those limitations explicit.

## Regression evidence

The regression coverage exercises owning code, replacing only external IPC,
HTTP, process, or time boundaries as appropriate. In particular, account changes
in the Space fixture now perform the same query-cache clear as the app. Returning
offline to an account cannot resurrect cleared preferences or memory; reconnect
must establish that account's own data again.

| Review items | Evidence |
| --- | --- |
| 1, 3, 10–12, 18–20 | `tests/e2e/spaces.test.mts`: external chat ownership, fresh-login footer and actions, restore-once, same-Space selection lease, warm/cold progress, keyboard focus, startup accent, disconnect and active removal. |
| 2–3, 9 | `tests/space-manager.test.mts` and `space-store.test.mts`: no local PAT access on connect, retired sessions/generations, late project registration, data-preserving removal, one-time accent migration. |
| 4–5 | Runtime stop/upgrade/rebuild/control/legacy-identity tests: slow local exit remains retryable, rebuild returns structured failure, undiscoverable live target is refused, an exited expected process can succeed. |
| 6 | `tests/e2e/space-brief.test.mts`: native notification route normalization followed by failed activation exposes Retry instead of a permanent spinner. |
| 7 | `tests/orchestrator-runtime-lifecycle.test.cjs`: main and live auxiliary windows receive snapshots after credentials; dead windows and shutdown are excluded. |
| 8, 10 | `tests/e2e/space-mr.test.mts`: same-generation 503 preserves the actual comment draft and action rail; account and credential changes still revoke stale authority. |
| 13 | `tests/mr-chat-lookup.test.mts`: discovery survives a three-second response and uncertain/expired lookup never authorizes duplicate creation; the default budget is 30 seconds. |
| 14 | `tests/e2e/space-harness-hub.test.mts`: held routine polling does not disable an already-verified job action; ownership replacement still revokes it. |
| 15–17 | `tests/e2e/space-installed-capabilities.test.mts` and `installed-skill-cache.test.mts`: hidden catalog polling stops, projectless global choices work, acknowledged installs appear before a held refetch and never update another owner. |
| Shared ownership | Native New Chat, retained docks, composer metadata/capabilities, GitLab/Harness Settings, and recovery Settings suites retain their Space/account/generation boundaries. |

## Second review and rebase integration

The `e1f337942` feedback contains 18 findings: 13 source-confirmed defects,
two qualified findings, and three claims not established on that reviewed
commit. Re-registration occurs on project activation, not necessarily every OS
focus. Permission-denied recovery is a dead end, but the blanket legacy-process
claim is too broad. Pending `ssh_*` registrations are explicitly filtered, a
routine Catch up refetch retains successful query data, and the reported cold
keyboard-dialog dismissal needed native reproduction. This classification is
about the reviewed commit, not a claim that the local fixes remain broken.

- New Chat applies a route's project only when the route intent changes; routine
  inventory refresh and failed sends retain the chosen project, prompt and files.
- Marketplace install targeting and chat-list fetching have browser-independent
  transport modules, so Node contract tests no longer load Electron providers.
- Machine-specific model catalogs cannot erase the app's global default model.
- MR head changes settle bot polling and explain expired merge confirmations;
  reconnect retains Create MR drafts while changed credentials still revoke them.
- A refused SSH activation publishes the selected machine and its recoverable
  failure instead of restoring its URL under This Mac's authority.
- Cancelling macOS quit preserves local endpoint generation and in-flight work.
- Harness tolerates unavailable logs in a successful run-detail response, retains
  expired login guidance, and keeps verified actions usable during polling.
- Same-Space and rejected navigation intents do not revoke action leases. Folder
  registration is reused within its owning endpoint/account lifetime.
- Force stop is not offered when the OS has already denied permission. The
  unused integration-token provisioner and its exclusive test were removed;
  vacuous teardown assertions were replaced by owning lifecycle coverage.
- Shortcuts migrate both version-2 histories through version 3. Each Space owns
  a shell/main-area pairing; the local pairing migrates once and explicit Auto
  remains explicit. App-wide grain/intensity settings and Pet/Ghost theme sync
  remain on master's theme pipeline.
- SSH project creation reuses master's shared name/icon/color finish
  step. Project appearance is saved before navigation without creating a Space
  or making its connection depend on a folder. Worktree settings tests exercise
  the real owned-host transport and await its best-effort settings request.
- Recycling uses the current local endpoint and explicitly explains its local-only
  scope on SSH. Deferred menu selection opens customization after menu teardown,
  avoiding a permanently pointer-blocked app after cancelling its dialog.
- Retained chats pause Working animation, timer, phase updates and display
  subscriptions while hidden; shared streams continue. Tooltip portals disappear
  immediately with their owner, and ordinary unscoped tooltips keep exit animation.
  Virtual range renders are batched outside scroll-anchoring layout commits while
  streamed-row measurement retains TanStack's direct-DOM update path.
- MR review tabs adapt to their content width rather than clipping four fixed
  columns. Space controls use the shared hover tokens.

## Current local validation (2026-10-04)

The **248 focused Desktop tests** and all **345 Runtime CLI/settings tests** pass.
Runtime logs and native profiles are isolated in temporary directories. The full
Desktop unit run has **2,202 passes, 25 failures and 15 skips** out of 2,242 tests.
Every failing test also fails in a complete archive of current master using the
same installed dependencies and permissions (master: 2,044 passes, 31 failures,
15 skips out of 2,090). There are no new failure names; this does not make the
broad suite green. The final native rerun passes all **23 scenarios**, including
`chat-recovery` and `spaces`, using the final local source and controlled IPC/HTTP.

The Desktop production build and theme-bundle verification pass. Typechecking
is not clean: the branch has **20 primary diagnostics**, all also present among
**24** on current master `399e59f1e`. Comparison ignores shifted line numbers but
retains file, error code, and primary message. No new primary diagnostic was
found. This is baseline-relative evidence, not a successful full typecheck or
current-head CI proof. These results were recorded against the working tree
based on rebased head `c3270b68e`, before publishing the follow-up fixes.

## Rebase validation (2026-10-05)

Rebased the current MR branch onto `origin/master` at
`ce90494ea72651d3267898f9a7d73676706c7900`, preserving all six feature commits
and master's chat-sharing and embedded-browser changes. Startup wiring keeps
both browser-library and Space initialization. Coordinated quit keeps the
browser history flush and the confirmed-quit Runtime/MCP cleanup.

The quit regression fixture now uses the real browser library with isolated
persistence: cancelled/background quit leaves history and Runtime authority
untouched, while confirmed quit persists pending visits and drains services once.
Post-rebase focused checks report **408 passes, zero failures and 15 opt-in skips**.
The Desktop production build and Pierre theme-bundle verification pass. Node
typechecking retains the four existing `electron.vite.config.ts` diagnostics;
the config and Node tsconfig are unchanged from master. This is not fresh live
SSH, packaged-app, cross-platform or current-head CI proof.

## Deliberate behavior

- Each machine keeps its own GitLab/Harness credentials. Reconnecting no longer
  copies This Mac's credentials or undoes that machine's explicit Disconnect.
- Disconnect closes this Desktop's SSH transport and retries, not the remote
  daemon. Remove forgets Desktop registrations, not remote files or chat data.
- Warm switches show no connection dialog. Cold progress is non-modal; SSH
  authentication and force-stop confirmation remain modal.
- Transient same-generation MR reads retain verified actions; authorization
  failures, invalidated Harness data, changed credentials, and replacement
  generations still fail closed.

Live SSH, a real Pet click, production APIs, packaged installers, and other
OSes still need their normal smoke/canary checks. Do not merge without the required
GitLab checks and review; this follow-up does not perform the merge.
