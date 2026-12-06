# Embedded Browser: Agent Trust Boundary

This note records a **knowingly accepted risk** in the desktop embedded browser:
the agent can drive pages in a browser session that holds the user's logged-in
sessions, and there is no consent step between "this browser has my sessions"
and "the agent may act on them."

Read this before adding a browser tool, widening the browser session, or
reviewing the browser feature for a release. It exists so the next person meets
a decision rather than a surprise.

## The Risk

One persistent session — `persist:cairnly-browser` — backs every browser tab in
every chat. Authenticated sessions accumulate in it two ways:

- the user signs into a site inside the embedded browser, and the `persist:`
  partition keeps that session, or
- the user runs the Chrome cookie import, which copies real Chrome cookies in.

Any agent, in any chat, can then open a tab and drive those authenticated
pages: navigate, read, click, type. The page content it reads is untrusted, so a
malicious page can carry text aimed at the agent — the injection path is the
feature working as designed, not a defect in it.

VS Code and T3 Code both gate this per page: the user marks a page as
agent-shared before the agent may touch it. We do not.

## Bounds

The risk is real but it is not unbounded. What is *not* exposed matters as much
as what is:

| Property | State |
| --- | --- |
| Page → app reach | None. `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and no preload — the page cannot reach Node, the filesystem, or app internals |
| Arbitrary JS in the page | Not exposed. There is no `execute_js` tool; the agent supplies a text string or a CSS selector to JS we author (see `browser_find` / `browser_query`) |
| Reading cookies / storage | Not exposed. No tool returns `document.cookie`, `localStorage`, or `sessionStorage` |
| Originating requests | Not exposed. No tool issues `fetch`; the agent can only interact with what is rendered |
| Request/response bodies | Not captured. `browser_network_requests` returns metadata only — method, URL, status, MIME type, timing. **Request URLs are visible**, so a token carried in a query string is visible; headers, cookies and bodies are not |
| Console output | `browser_console_messages` returns whatever the page logged. A page that logs a secret exposes it — but only to the same degree as opening devtools |
| Device permissions | Only `fullscreen` and `clipboard-sanitized-write`. Camera, microphone, geolocation, notifications and the rest are denied |
| Chrome cookie import | User-initiated and separately confirmed; offered only on macOS and Linux (`isChromeCookieImportSupported`) |
| Navigation allowlist | **None.** `browser_navigate` accepts any syntactically valid URL, including `file://` |

So the honest description of the exposure is: *everything a logged-in browser
tab can do through its own UI, driven by an agent that reads untrusted page
content.* Not credential theft, not arbitrary code execution, not app access.

## Why It Is Accepted

Driving authenticated pages **is** the feature. An embedded browser the agent
cannot use on a signed-in site does not do the job it exists for, and the
enumerated-tool design above already removes the paths that turn "operate a UI"
into "read secrets and transmit them" — which was the sharpest edge.

The residual risk is accepted for the current release stage.

## Revisit If Any Of These Change

Each of these breaks an assumption above, and any one of them should reopen the
consent question:

- **A tool gains arbitrary page execution** — `execute_js`, `evaluate`, injected
  user scripts, or a query tool whose selector/expression is not fully authored
  by us. This is the single most important trigger.
- **A tool can read cookies or web storage**, or can originate network requests
  (`fetch`, `sendBeacon`, XHR) from an authenticated origin.
- **Network capture starts returning bodies or headers.** Metadata-only is what
  keeps `browser_network_requests` on the safe side of the line above; response
  bodies from an authenticated origin would cross it.
- **The browser reaches untrusted pages without the user asking** — background
  agent browsing, autonomous crawling, or following links from page content
  without a user-initiated navigation.
- **The audience widens** beyond the current one, or the app ships to users who
  would not reasonably expect an agent to act on their logged-in sessions.
- **Session scope changes** — if per-workspace or per-chat sessions are
  introduced, the blast radius shrinks and this note needs rewriting rather than
  re-accepting.

## If It Needs Fixing Later

In rough order of value per unit of work:

1. **Per-page agent consent.** The user marks a page as agent-shared; tools
   refuse pages that are not. Both reference implementations do this, and it is
   the boundary this note is about.
2. **Session isolation per workspace or chat**, so one chat's agent cannot reach
   another's logins.
3. **A navigation allowlist**, at minimum blocking `file://` and non-http(s)
   schemes.
4. **Audit visibility** — surface which tab the agent touched and what it did,
   so a user can notice. `agentBusy` already exists on the surface as a starting
   point.

## Where This Lives In Code

- `BrowserViewManager.configureBrowserSession` — the shared session and its
  permission handlers
- `BROWSER_PARTITION` in `chrome-cookie-importer.ts` — the partition name
- `DesktopMcpToolRouter` — the agent-facing tool surface
- `process/index.ts` — the tool schemas the model sees
- `isChromeCookieImportSupported` in `shared/profile-types.ts` — import gating
- `browser-diagnostics.ts` — what console and network capture retains, and for
  how long (bounded per tab, reset on navigation)
