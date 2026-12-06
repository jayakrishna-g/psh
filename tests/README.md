# Reconnect and stuck-application regressions

Run from `desktop` after installing the Node workspaces and syncing
Runtime's locked Python environment (including its development dependencies):

```sh
npm run build --workspace=runtime-bindings
npm run test:reconnect
```

The tests use `runtime/.venv/bin/python` (`Scripts/python.exe` on Windows).
Set `CAIRNLY_TEST_PYTHON` to use another interpreter with Runtime's locked
`python-socketio`, `python-engineio`, `uvicorn`, and `fastapi` dependencies.
Real Runtime tests also require its development test dependencies. Electron
tests use the Desktop workspace's Electron and frontend dependencies. Missing
dependencies fail the tests; they do not silently skip coverage. Set
`CAIRNLY_E2E_NODE_MODULES` only when supplying an isolated dependency overlay for
a partially synced worktree; it is unnecessary after a full locked install.

All processes, profiles, databases, and fault proxies are test-owned. No
installed Cairnly profile, VPN setting, real credentials, MCP service, or hosted
model is used. External renderer network requests are blocked.

| Command | Boundary and coverage |
| --- | --- |
| `test:chat-reconnect` | Both managers and actual Python/JS Socket.IO: concurrent connect/send, repeated idle/active reconnect, shared multi-chat recovery, lost commit ACK, duplicate CONNECT defence, auth rejection, explicit shutdown during handshake, cancel/clear during a held ACK, another drop during resume, one stuck room, admission timeout and late ACK. |
| `test:runtime-reconnect` | Both managers through a TCP fault proxy into the real Runtime server, SessionManager, ChatAgent, Pydantic AI, SQLite stream snapshots and message files: durable commit while offline, late commit and deduplicated retry, auth/version rejection and credential repair, completion while offline, crash/restart, cancellation, upstream error, server-initiated namespace disconnect, silent traffic blackhole, offline Stop, and subsequent prompts. Tests exercise both the actual 35-second upstream read deadline and the production Socket.IO heartbeat settings (25-second ping interval plus 20-second timeout). |
| `test:desktop-reconnect` | Separate Electron profile rendering the production ChatInputComposer, Lexical editor, DesktopStreamRegistry, coalescer and Zustand state against real Runtime: streaming reconnect, admission timeout/cancellation, server-initiated disconnect, silent traffic blackhole, and offline Stop. Drives the actual send/stop buttons; checks editable state, retained/cleared drafts, Working state, model invocation count and a subsequent prompt without reload. Only unrelated native shell/workspace discovery is stubbed. |
| `test:handoff` | Two real Runtime daemons with separate data roots behind Electron main's `HandoffService`: a linked Git worktree handed to a managed copy and back home with only the new commit, a plain folder round trip that backs up local edits it replaces and re-hands to the same copy, reuse of the original project registration on hand-back, and refusal of a Chat awaiting input. Only Space and SSH transport are stubbed by the Runtimes' loopback URLs. |

This seam matters: Manager `reconnect` fires before the namespace `connect`.
Calling `socket.connect()` again in that window sends a duplicate CONNECT.
Python Socket.IO rejects it, and socket.io-client can retain `connected=true`
after removing its Manager subscriptions. Socket-only tests without a stream
manager callback did not exercise the trigger. The fixture leaves handshake
handling to the actual Python library, not a mocked error event.

The wider fault tests found additional lifecycle defects: stale resume results
could erase a newer connection or resurrect a cleared chat; cancellation did
not interrupt admission; sequential recovery let one room block all others;
and terminal namespace rejection left accepted turns in Thinking. Runtime
also passed its structured rejection as Socket.IO's message argument, losing
the error data Desktop needs for sign-in/update recovery. The fixtures retain
real library behavior so those failures are exercised at their owning seams.

A server-initiated namespace disconnect also stops Socket.IO's native retries,
without emitting `connect_error`. That path must explicitly reject pending
joins and release Thinking with an error while retaining accepted stream IDs.
The next foreground connection can restore them; no custom retry loop is added
and the client does not automatically retry a server-rejected session.

The suite is not proof of every possible outage or of installed/signed app
behavior, the operating system VPN implementation, native Windows, or a real
hosted model. It makes the listed failure paths reproducible without changing
the developer's network. Some tests shorten admission/reconnect/heartbeat timers;
the upstream inactivity test intentionally keeps the 35-second limit, and the
Desktop-manager blackhole test uses the production Socket.IO heartbeat deadline.
