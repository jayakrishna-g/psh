---
name: electron-ui-debug
description: Inspect and QA the running Cairnly desktop UI by attaching Playwright to the Electron renderer over CDP — screenshots, DOM snapshots, console errors, network failures, storage, and interaction. Use when asked to debug or QA the desktop UI, verify a UI change actually renders, reproduce a visual bug (clipping/overlap/wrapping), capture screenshot evidence for an issue or MR, or read renderer console/network state that the logs do not show.
---

# Debugging / QA'ing the Cairnly desktop UI over CDP

Attaches a real Playwright browser to the **running** Electron renderer, so you can
see what the UI actually renders instead of inferring it from source. Report-only
by default: this inspects and captures evidence; it does not edit app source.

Complements the browser tools already in a session (which drive a normal browser
page) — those cannot reach the Electron renderer, because the desktop app is a
separate process.

## 1. Start the app with CDP exposed

**Use the dev-stack's `debug` subcommand — do not run `electron-vite dev` by hand.**
A bare `electron-vite dev` bypasses the skill's environment isolation and boots the
app with the **live install's identity** (observed: `appId: com.cairnly.desktop`,
userData `~/Library/Application Support/Cairnly`), contending with the app you are
actually using.

```bash
./.cairnly/skills/desktop-dev-stack/scripts/dev-stack.sh debug        # CDP on 9222
./.cairnly/skills/desktop-dev-stack/scripts/dev-stack.sh debug 9444   # or a chosen port
```

That is `up` plus `--remoteDebuggingPort` (electron-vite's own flag, forwarded
through `pnpm --filter cairnly-desktop-client run dev -- …`), so the per-worktree variant,
hosted URLs and in-repo state all still apply. It records the port, waits for CDP,
and prints the ready-to-run attach command.

Confirm (and get the port later) via `status`, which shows a `cdp:` line:

```bash
./.cairnly/skills/desktop-dev-stack/scripts/dev-stack.sh status
```

Give each running app its own CDP port — parallel checkouts must not share one;
`debug` refuses a busy port. The **renderer dev-server** port is separate and
drifts (5173 or the next free) — read it from `status`.

## 2. Attach

`@playwright/cli` is the current package (the older `playwright-cli` npm name is
deprecated and only re-exports a message). It drives Playwright MCP commands from
a shell. **Attach needs an explicit target** — a bare `attach` fails with
"no target specified":

```bash
npx -y @playwright/cli -s=cairnly attach --cdp http://127.0.0.1:9222
```

That returns the attached page, its title, and a console-error count. Use
`-s=<session>` on every subsequent call so commands share the session:

```bash
npx -y @playwright/cli -s=cairnly snapshot
```

Attaching does **not** own the Electron process, so quit the app yourself when
done. (`detach` after the app exits reports "not attached" — harmless.)

## 3. Look at the UI

```bash
npx -y @playwright/cli -s=cairnly snapshot              # accessibility tree + element refs
npx -y @playwright/cli -s=cairnly find "Send"           # locate elements by text
npx -y @playwright/cli -s=cairnly screenshot              # full page
npx -y @playwright/cli -s=cairnly screenshot "<target>"   # one element (ref from snapshot)
npx -y @playwright/cli -s=cairnly console                 # console messages
npx -y @playwright/cli -s=cairnly console error           # errors only — start here
npx -y @playwright/cli -s=cairnly requests                # network requests, numbered
npx -y @playwright/cli -s=cairnly request <index>         # one request: headers, body, response
npx -y @playwright/cli -s=cairnly run-code "…"            # arbitrary Playwright snippet
```

Also available: `click`/`fill`/`type`/`press`/`hover`/`select`/`drag`,
`cookie-list`, `localstorage-list`, `sessionstorage-list`, `state-save`,
`resize <w> <h>`, `pdf`, `route` (mock a request), `network-state-set offline`.

## 4. Verify a change, don't assume it

The workflow that catches real bugs: `snapshot` → act → `snapshot` again, and
diff what actually changed. For a layout complaint, capture element screenshots
before/after and inspect the box — clipping and overlap are visible in a
screenshot but invisible in source.

Reproduce at the **renderer's real size** (`resize`), and check both themes when
a change touches colour.

## Known limits (state these instead of overclaiming)

- **Renderer only.** This drives the Chromium renderer via CDP. Main-process
  state, `BrowserWindow` inventory, and native menus/tray are not reachable —
  the community skill that popularised this technique reports ~95% coverage for
  exactly this reason. For main-process behaviour read the desktop log.
- **You are driving the real page, with the real session.** `attach --cdp`
  connects to the existing browser and operates on its **existing** context and
  page (Playwright's `connectOverCDP` exposes the default context; it does not
  create an isolated profile). Observed directly: the attached page showed the
  app's signed-in state (the real user name in the sidebar). So
  storage, cookies and the preload-exposed surface are the app's own — do not
  treat `state-load`/`cookie-set` as a sandbox, because **writes here can change
  the actual app's state**. Prefer read-only inspection.
- **IPC-backed behaviour still needs the real window.** Layout and interaction are
  faithful, but a flow whose result depends on the main process returning data
  should be confirmed against the visible window, not only the attached page.
- **Official support is Google Chrome / Chrome for Testing** for Chromium-family
  tooling (Electron is Chromium-based and works, but is not a supported target).
- The cairnly app's own CDP port must not collide with another checkout's — one port
  per running app.

## Reporting findings

For each issue: the exact steps, a screenshot path, the console line or network
response that proves it, and severity. Link a GitHub issue (`gh issue view <number>`)
when one exists; this skill gathers evidence, it does not file on its own.
