# Desktop and runtime HTTP egress

Ordinary application HTTP calls use shared clients. Ky is the TypeScript API;
Electron Chromium and Node fetch are the underlying transports. Python runtime
calls use HTTPX with the process transport in `local_runtime/network/http.py`.
These layers do not replace WebSockets, SSH, or subprocess networking.

## Desktop and shared bindings

`desktop/src/main/index.ts` installs the desktop transport before application
startup. `runtime-bindings/src/core/http.ts` stores that transport in the existing
per-JavaScript-realm process context. Already-created Ky clients resolve it per
request. The renderer and standalone CLI/extension realms retain native fetch;
Electron's renderer fetch already uses Chromium.

| Callers | HTTP path |
| --- | --- |
| Public updater secrets | `desktopHttp`, including their default constructor dependencies |
| Profile, developer probes, remote token provisioning, desktop MCP publication | `desktopHttp` |
| Onboarding manifest/extension downloads; SSH health; runtime health | `desktopHttp` |
| Main-process template operations, agent catalogs, runtime controllers | Runtime API Ky client → configured `runtimeFetch` |
| Binary/manifest downloads, SSH local download fallback, toolchain downloads, bootstrap installer | Shared raw Ky client → configured transport; public artifacts receive no runtime auth |
| Runtime supervision, health/readiness, runtime-bindings helpers, Node image uploads | Shared raw Ky client; endpoint-specific headers and deadlines remain with callers |
| Renderer JSON/streaming runtime APIs | Runtime API Ky clients with scoped auth/error handling |

Remote main-process requests use Electron `net.fetch` once Electron is ready.
Loopback requests use Node fetch to bypass system PAC/proxy routing. A remote
request before Electron is ready falls back to Node with a one-time warning.
The updater's own downloads already use Electron networking.

Chromium requests carrying Authorization, cookies, common API/PAT headers or
explicit session credentials reject redirects. Callers must supply canonical API
URLs; this prevents Chromium from forwarding credentials or replaying a sensitive
body at another destination. Anonymous artifact redirects remain supported.
Machine requests omit browser-session cookies unless a caller explicitly selects
`credentials: include`. Runtime binaries and managed prerequisite manifests and
archives use `Cairnly-Runtime-Downloader/1` so JFrog returns artifact bytes, not its UI.

The raw Ky policy has no automatic retries, no extra timeout and no automatic
status exception; existing download retries, deadlines and error handling remain
in charge. Runtime API clients retain their authentication and error hooks.
Injected fetch functions remain explicit test/embedder seams; production callers
inherit the registered default rather than each remembering to inject it.

## Python runtime

| Callers | HTTP path |
| --- | --- |
| Gateway probes/proxy, model discovery, GitLab/MR Hub, skills/templates, chat auth operations | `make_http_client` |
| GitLab/MR Hub when `CAIRNLY_MR_HUB_TRANSPORT=glab` | Not HTTP at all: `glab api` as a child process, outside this policy. See [mr-hub-glab-transport.md](mr-hub-glab-transport.md) |
| Provider LLM calls and marketplace SDK | Shared `runtime_transport`, underneath their existing wrappers |
| Session SDK start/exchange/validate/revoke; registry discovery SDK | Injected `make_http_client` factory; hosted SDK defaults stay compatible |
| Custom global/workspace MCP HTTP and SSE servers | Runtime adapter owns an outer client for each connection; reconnect creates a new client on the shared transport |
| Runtime-default MCP servers | Existing runtime HTTP client factory, retaining per-user auth |
| Desktop MCP retargeting and cancellation | Shared transport, retaining dynamic endpoint/token and chat context |
| AIF archives | Explicit transport adapter defaults to `runtime_transport`; mock transports remain injectable |
| Remote synchronous MCP registration probe | Short-lived `make_sync_http_client`, sharing TLS trust/proxy policy; no async pool sharing |
| CLI health/readiness/shutdown/auth reload; auth staging to another local daemon | Central local client factories with `trust_env=False`; these fixed loopback calls must bypass proxies |
| Agent web-fetch tool | Runtime safe-download adapter using central TLS/proxy policy and Pydantic AI URL validation, IP pinning, SNI, metadata/private-address checks and redirect validation; each SNI-pinned hop owns a fresh connection pool |

The shared async pool refreshes trust on rebuild and retires old connections
without interrupting response streams. Loopback traffic bypasses proxy mounts.
Outer clients carry separate cookies/auth/headers; sharing transport does not
share application credentials. Short-lived sync and local-control clients do not
reuse the daemon's async pool.

The shared pool has no process-wide cap on active connections; idle keep-alive
connections remain bounded at 20. Long-lived LLM/MCP streams must not consume a
100-connection quota and block unrelated clients. OS resource limits still apply.

Idle sockets stay pooled for 60 seconds (`RUNTIME_KEEPALIVE_EXPIRY_SECONDS`),
not httpx2's default 5 s. An agent step usually follows a tool run of several
seconds, and a new connection to cairnly-gateway costs about 0.5 s of TCP and TLS
round trips over the VPN; cairnly-gateway keeps idle connections for over 70 s.

Streamed model responses go through `cairnly_sdk.http_reuse.drain_on_close` in
`make_llm_http_client`. The OpenAI SDK stops reading at `data: [DONE]` and
closes the response before the end of the chunked body, so HTTPX had to close
the socket: every model request opened a new connection, whatever the pause.
When an event-stream reader closes right after `[DONE]`, the wrapper reads the
remaining bytes (at most 64 KiB within 0.5 s) so the connection returns to the
pool. A close at any other point (Stop, an error, a non-SSE response) is
unchanged and immediate. llm-proxy wraps its upstream provider client the same
way. `tests/network/test_llm_socket_cleanup.py` checks that five OpenAI streams
share one gateway connection over TCP and TLS.
IP-pinned HTTPS requests do not reuse connections: HTTPX keys its sockets by the
URL's IP origin, which cannot establish TLS identity for another hostname sharing
that IP. These short-lived pools use the same trust/proxy configuration and close
when the response closes.

Success is recorded after the body completes. Transport errors during body reads
participate in recovery without replaying partially consumed responses. Caller
cancellation and early close are not recorded as successful requests or network
failures. Retiring a pool still allows other active responses to finish.

Request opening and response-body reads run in owned tasks. Caller cancellation
cancels their AnyIO scope rather than directly cancelling the HTTPcore task:
HTTPcore shields internal cleanup after read timeouts and gateway disconnects,
but those shields cannot stop a direct asyncio `Task.cancel()`. Runtime joins
that cleanup before releasing the request. If headers arrive as cancellation
wins, Runtime closes the response that the caller never received. Reads remain
on demand, without prefetching or an additional stream queue.

Response close and pool retirement each own one cleanup task. They shield that
work from asyncio task cancellation and AnyIO cancel scopes, and join it before
propagating cancellation. Repeated or concurrent close joins the same work;
the response keeps its in-flight reservation until the inner close finishes.
This matters when a health-probe deadline cancels a task that has received its
body but is still closing: releasing only the Runtime counter can leave an
HTTPcore request ACTIVE, retaining its socket after the server closes it.
The probe deadline still cancels request work; returning the result also waits
for cleanup. This does not reclaim sockets already leaked by an older process.

Chat output delivery owns the complete iterator chain: the ChatStream producer
closes `run_turn`, which closes its turn iterator, translated event iterator and
SDK agent event stream. Cleanup runs in the producer task before the turn's
output is marked drained. This also applies when cancellation lands in a full
subscriber queue rather than in the next HTTP read. An explicit user Stop still
persists partial assistant output as `user_stopped` when closing a suspended
iterator; shutdown closure does not become a user Stop.

## Deliberate boundaries

- Scratchpad/browser image upload XHR retains upload-progress and cancellation
  behavior and its existing runtime auth headers. It already uses Chromium.
- Socket.IO/WebSockets and the loopback SSH HTTP/upgrade relay retain protocol
  implementations; Ky cannot replace an HTTP Upgrade tunnel.
- User tools, git/SSH, managed installer subprocesses, and the optional
  third-party DDGS/Primp web-search fallback use their own network stacks. They
  do **not** pass through the shared HTTP clients. Provider-native web search
  travels with the provider LLM request. Third-party model attachment downloads
  can also be library-owned. This change does not globally monkeypatch libraries
  or promise those independent stacks inherit runtime trust/pool recovery.
- Hosted services and unrelated SDK consumers retain their existing transport
  defaults. The runtime injects its policy at its SDK composition points.

## Regression checks

`desktop/tests/desktop-fetch.test.mts` scans Desktop and runtime-bindings for
native fetch calls/captured defaults outside the transport
boundary, including qualified globals. Behavioral tests cover default secrets
requests, late transport configuration, credential scope and routing.

`runtime/tests/network/test_callers.py` checks first-party Python client creation
and exercises SDK session/discovery, MCP reconnect ownership and proxy bypass.
`test_download.py` checks SSRF rejection, redirected target validation, TLS SNI,
and cross-origin credential stripping. Existing transport tests cover pool
recovery and in-flight streams.

`test_http_cleanup.py` runs actual health-probe groups through TCP and TLS
peers, cancelling GET and HEAD probes during response close, both at the group
deadline and when the round is stopped, including retired pools. It verifies
joined cleanup, connection reuse, no retry, empty HTTPcore request ownership,
and no owned sockets after shutdown. It also covers repeated/concurrent close,
AnyIO cancel scopes, cancellation during idle-pool retirement, and cleanup errors
without losing caller cancellation. Eight TCP/TLS regressions interrupt internal
HTTPcore cleanup after a timeout or disconnect, before headers or during a body
read. They check pool ownership and, on Linux, owned socket inodes before pool
shutdown can hide a leak. Two additional TCP/TLS cases cancel as headers arrive
to verify that an unclaimed response is closed.

`test_llm_socket_cleanup.py` exercises real TCP and TLS peers: cancellation
before headers, during idle/body reads and after pool retirement; complete or
unread 504 responses, exhaustion and cancellation during retry backoff; and
gateway disconnects before headers or after partial output. Linux additionally
checks owned socket inodes in `/proc/net/tcp`; a deliberately unclosed raw TCP
response verifies that the observer detects CLOSE-WAIT and that a fresh request
can still succeed. `integration/test_runtime_socket_cleanup.py` runs the real
ChatAgent, model adapter, stop lifecycle and history commit through those peers,
including cancellation under subscriber backpressure with queue sizes 1 and the
production default 256. These fixtures use private Runtime paths and synthetic
credentials. Run both files with the Runtime's normal pytest environment.

Root `make test` runs `make test-http`: network/LLM regressions,
real daemon outage/recovery tests and TypeScript HTTP/toolchain tests.
Native Electron HTTP/artifact tests are opt-in through
`make test-http-native`; the default gate does not invoke them
or require Xvfb. Enabling native CI coverage and provisioning its prerequisites
are deferred to a follow-up branch. The opt-in native runner requires Xvfb,
xauth and Electron's system libraries on headless Linux and fails explicitly
when prerequisites are missing. Node dependencies and the
runtime venv must be installed for these standalone targets (root tests prepare
them through `test-runtime-auth`). Tests run separately from build/package steps.

The native matrix uses isolated profiles, local fixture servers and synthetic
credentials: 301/302/303/307/308 redirects, cookie isolation, JSON/multipart,
compression, streaming and aborts. Artifact tests verify both runtime and managed
tool manifests/bytes, including checksum and installation. Real Python TCP/TLS
tests cover more than 100 open streams and two hostnames resolving to one IP with
a certificate valid for only one. These checks do not establish installed-app
behavior on a real corporate VPN/proxy or native validation on every OS.

## Chat model-request recovery

The shared model HTTP client allows 120 seconds per write operation for request
uploads, accommodating large chat histories over slow links. Connection
establishment is bounded at 10 seconds, pool acquisition at 30 seconds, and
response-read inactivity at 300 seconds. These are per-operation limits, not a
whole-turn deadline. The longer upload allowance reduces premature retries; it
does not increase network throughput or change the five-send retry budget.

Chat Runtime adds a checkpoint at each model graph node. On a transient stream
failure it retries that node (up to four retries, with 2/4/8/8-second backoff), keeping
completed local tool calls and their results. Failed-attempt text, reasoning and
partial tool arguments are removed from the translator and replaced in clients
by `model_request_reset`. Its authoritative content/parts also update reconnect
snapshots; the final persisted UI and model history exclude discarded attempts.
Completed tool history is retained even on exhausted retries or user cancellation.

HTTP transport exhaustion stops recovery rather than reopening its five-attempt
budget. Auth/validation/policy errors remain terminal; context overflow retains
its compaction path, and cancellation never retries. Provider-native tools run
inside an opaque model request: requests configured with native tools are not
replayed, even before their first output, because Runtime cannot prove whether
upstream execution has already happened.

Runtime publishes each request checkpoint in `<data-root>/model-recovery.db`
before its first provider send. This dedicated SQLite database is independent
of the streaming-session database and JSONL chat history. Separate tables hold
request payloads and mutable state; attempt, ownership and status updates do not
rewrite the payload. Transactions use WAL, full synchronous durability and a
10-second busy timeout. Startup releases prior claims under the Runtime storage
lease without resetting attempt counts. Old unshipped JSONL recovery checkpoints
are ignored, not imported. Database corruption fails closed rather than treating
lost execution state as a fresh request. Attempts are reserved before sending;
a crash between reservation and send conservatively consumes that reservation.
Transport, streamed-response, reconnect and restart retries share five sends.

Recovery payloads are deleted when a request completes, is stopped, fails, is
superseded, or reaches a non-replayable tool boundary. Small checkpoint metadata
retains the attempt budget and terminal state. Fallback must be selected before
terminal failure is published. Chat and workspace deletion remove checkpoint
metadata and payloads; identifier-only deletion fences prevent late workers from
recreating them. Startup reads only pending-state checkpoints, and purges any
terminal payloads left by earlier development builds. SQLite secure deletion is
enabled; this is logical application cleanup, not a guarantee of forensic erasure
from filesystem snapshots or backups.


Connection failures trigger a HEAD probe of the same sanitized endpoint through
the Runtime HTTP transport, without credentials or a prompt. Any HTTP response
proves reachability, not authentication. Unreachable requests wait without
consuming sends; network restoration wakes them, with periodic probes as a
fallback. A global offline fact does not cancel other chats or local tools.

The Runtime recovery coordinator claims eligible startup checkpoints and resumes
the same user turn through the normal stream/persistence path without a client
trigger. History/configuration changes invalidate stale recovery. Model completion
is journaled before local tool execution; a crash during a tool is deliberately
not automatically replayed. Cancellation waits for an in-progress checkpoint
publication before retiring it, preventing a late write from reviving stopped work.

If the endpoint is still unreachable after restart, recovery rebuilds the waiting
stream snapshot from the completed checkpoint prefix instead of leaving the old
interrupted-stream error visible. This does not send a model request or consume
an attempt. Chats sharing an endpoint share one reachability probe per scan;
the next scan or reconnect wake always checks again.
Archived chats are ineligible even if history cleanup has not finished. A changed
provider endpoint supersedes the pending request before another send, so changing
the route cannot silently replay the saved prompt to a different destination.
The checkpoint also records the resolved provider and upstream model name;
changing a catalog entry behind the same model ID cannot replay the pending
request against a different model.

After five transiently failed sends, replay-safe gateway requests can switch to
the first available configured fallback different from the current model. The two
ordered slots are empty until the user picks them; a slot naming the current
model is skipped. Duplicate slots do not cause a self-switch. The exhausted
request and planned switch are published in one atomic checkpoint transition.
Runtime retains completed tool results, saves the alternate model as the chat's
selection, and emits a five-second `switching_model` countdown before continuing.
The alternate model gets its own five-attempt budget. Only one automatic switch
is allowed per turn, including after restart; if both models fail, the turn ends
with an error. Cancellation during the countdown prevents the alternate send.
Auth/configuration/policy failures and opaque provider-native tool execution do
not trigger failover. Offline waiting and connectivity probes still consume no
attempts. The Desktop timer card observes Runtime events and reconnect snapshots;
it never initiates the switch itself.

Runtime and runtime-bindings must ship together for live output rollback and
recovery status snapshots. `Waiting for connection…` survives generic heartbeats
and reconnect snapshots; actual model progress clears it. Root `make test`
includes `test-runtime-request-recovery`, covering real agent/tool/persistence,
OpenAI streaming transport, a broken loopback TCP stream, SDK snapshots and shared
client streaming reducers. No native Electron test prerequisite is added.

Durable model recovery applies to platform-managed Cairnly gateway models and
custom providers resolved to the OpenAI-compatible adapter. Anthropic and Gemini
adapters retain their existing HTTP retry behavior. Recovery probes the actual
provider endpoint, independently of gateway/VPN health. Custom recovery stores a
SHA-256 fingerprint of provider identity, endpoint, credentials and model settings
(no plaintext credentials). Live sends and startup recovery check current registry
configuration; changes supersede the pending request. Missing eligibility or an
unsupported adapter cannot resume. Automatic model switching remains
platform-managed only, even if a custom model has a similar name.

### Automatic model fallback preference

Model settings expose **Automatic model fallback**, enabled by default. This is
one Runtime-owned preference for every chat on the selected Runtime (local and
SSH Runtime installations each persist their own setting). GET/PUT
`/api/model-recovery/settings` reads/writes `automatic_model_fallback` and exactly
at most two ordered `fallback_models` (empty by default). Partial updates
preserve other preferences. Preferences live in `model-recovery-settings.json` under the Runtime data root.
Settings show two selectors populated from platform-managed model catalogs;
Runtime rejects unavailable/custom-provider IDs on save and checks availability
again before switching. Incognito chats cannot fall back to regular-only models.

The recovery store reads the preference when planning a model switch, so
it applies to live requests and background recovery without restarting agents.
Disabling it leaves the five-send retry budget intact and prevents new automatic
switches. A switch already committed keeps its selected model. Custom providers
remain excluded from automatic fallback regardless of this setting.

### Model routing and privacy mode

Model names do not select privacy mode. With incognito off, the registry resolves
user-configured providers first and otherwise uses Cairnly Gateway. With incognito
on, it requires an enabled incognito catalog entry, runs it through Cairnly Gateway,
and never falls back to the normal catalog. Context limits, input capabilities,
and automatic fallback eligibility use the same mode-specific catalog; incognito
fallback slots must still pass the incognito catalog eligibility check.

### Proxy-to-Runtime error contract tests

Root `make test` also runs `test-proxy-runtime-errors`. This starts the production
llm-proxy router/service in its own locked Python environment and sends real
loopback HTTP/SSE through Runtime's OpenAI adapter and ChatAgent. Identity,
catalog lookup and upstream generation are synthetic. The matrix covers errors
before response headers and after partial output: connection failures, timeouts,
5xx responses, rate limits, model rejection, missing models, authentication,
permissions, budget, content policy, guardrails and provider configuration.
It checks request counts, fallback selection, rollback of partial output,
persisted switch markers and preservation of completed tool results without
re-executing the tool. Context overflow is checked at the compaction classifier;
the recovery gate separately exercises compaction execution.

When fallback is preferred, HTTP 429 reaches the SDK intact so Runtime can
distinguish rate limiting from a connection failure. Otherwise the transport
retains its rate-limit retry policy. These tests do not exercise deployed Kong
authentication, ingress buffering, live providers or native Desktop rendering.

### Configuration refresh during a turn

Agent invalidation while a turn holds its execution lock queues a rebuild for
the next turn. It does not invalidate the active recovery checkpoint, including
network waiting and the fallback countdown. Repeated refreshes coalesce; normal
completion, failure and cancellation all publish the pending rebuild. Explicit
Stop, history-revision checks and custom-provider credential checks remain
independent. SDK-wrapped local recovery aborts are unwrapped before retry policy
and error reporting so they do not masquerade as network failures.


## Gateway request gzip

The Cairnly gateway adapter learns `cairnly_capabilities.request_gzip` from a successful
`/llm/v1/models` refresh and renews it from `X-Cairnly-Request-Gzip` on chat-completion
responses. The header is `max_encoded_bytes=<bytes>; max_decoded_bytes=<bytes>`
when enabled, or `disabled` otherwise. Supported limits last at most five minutes;
regular completion responses renew them without UI polling or extra catalog
requests. A cold client can learn support from its first plain completion.
Missing/malformed response headers or disabled advertising return it to JSON.
After a long idle/tool phase, an expired client sends one plain request and learns
support again from that response. A failed catalog refresh also clears the
learned capability, so the next large request goes out as plain JSON.

Only buffered JSON POSTs to the configured gateway's `/llm/v1/chat/completions`
are eligible. Runtime offloads gzip level 1 to a worker thread for bodies at
least 64 KiB, and uses gzip only if it saves at least 10% and fits both advertised
limits (locally capped at 8 MiB compressed / 16 MiB expanded). Otherwise the
original JSON is sent. Direct/incognito and custom-provider clients retain their
existing transport. Already encoded and streaming bodies are not recompressed.

Settings > Advanced > "Compress large model requests" is a per-Runtime switch,
on by default (`GET`/`PUT /api/gateway/settings`, stored in
`<data dir>/gateway-settings.json`). Turning it off sends plain JSON from the next
request without a restart; learned gateway support is kept, so turning it back on
applies at once. The upload write budget below applies either way. An unreadable
settings file keeps compression on.

Buffered JSON uploads to this gateway receive a request-local write budget of
`min(300 seconds, 30 seconds + wire_bytes / 16384 bytes_per_second)`. The calculation
uses compressed bytes when compression is applied, and plain bytes otherwise;
a 1 MiB plain body gets 94 seconds. It does not mutate the shared client's timeout.
Connect, read and pool budgets remain unchanged. Streaming/unknown-length request
bodies keep their existing write budget. This allows slow uploads to finish while
retaining a finite deadline; it cannot make a stalled connection recover.

Compression wraps the existing retry transport. Each HTTP invocation prepares
one compressed body and reuses it for transport attempts; node recovery prepares
its next invocation from the durable uncompressed checkpoint. Attempt reservation,
Stop, recovery and HTTP/SSE error handling remain in the existing layers. A gzip
error never adds an uncompressed resend. The proxy and the share BFF (chat and
artifact uploads) use `cairnly_sdk.compression.gunzip_bounded` to validate one
complete gzip member before parsing. Malformed/truncated/trailing input produces
400 and expansion beyond the caller's bound produces 413. The proxy adds decoding
only to the registered completion route, preserving that behavior under router
prefixes. Its response
middleware advertises support on handled completion responses, including HTTP
errors and SSE, without changing model/provider behavior. Plain JSON keeps its
existing validation and limits. SSE response compression is unchanged.

`REQUEST_GZIP_ADVERTISE` defaults to true. Ship the proxy to every instance
before any Desktop release that compresses: released clients never send gzip, so
the default is then safe. Only a pre-release build used during the proxy rollout
can learn support from a new replica and send gzip to an old one, which rejects it
(422) without calling a provider; that turn fails, and the next request is plain
because the old replica sent no capability header. To protect such builds, deploy
the first decoding release with `REQUEST_GZIP_ADVERTISE=false` and remove the
override once every replica and the actual ingress/Kong path are verified.
`REQUEST_GZIP_MAX_ENCODED_BYTES` defaults to 8388608 and
`REQUEST_GZIP_MAX_DECODED_BYTES` to 16777216. Catalog and response headers advertise
the same limits. To stop new compression, disable advertising; responses immediately
clear client support, and expiry covers clients that receive no further responses.
Retain decoder support for already prepared/in-flight requests, including those
waiting for connectivity. Do not roll back to a proxy without decoding support
while those clients can still send gzip.

Root `make test` runs the gzip transport suite once, in
`test-proxy-runtime-errors`, along with shared decoder tests and real loopback
Runtime/proxy recovery cases. The BFF share gate also covers strict decoding.
The loopback fixture forwards the gateway path and stubs external
identity/catalog/model services; it does not prove production Kong/ingress behavior
or native Windows/Linux behavior.

## Gateway request deltas

A tool step re-sends the whole transcript, though only the last few messages are
new: on 1,750 consecutive steps from real chats the new messages were a median
0.7 KB gzipped against an 88 KB gzipped body. When the gateway advertises
`cairnly_capabilities.request_delta`, the Runtime sends a large chat-completion body
as an envelope against a body the gateway already stored. Upstream providers
still receive the full request; only the Runtime→gateway leg changes. History
stays owned by the Runtime, which keeps rewriting it (compaction, dropping
thinking, stripping images), so the gateway never holds a conversation, only
recent request bodies.

Wire format (`cairnly_sdk.request_delta`, shared by both sides):

- Which bodies the proxy keeps is versioned apart from the envelope. A cache
  `v2` proxy keeps every large body of a signed-in user as its conversation's
  base, unasked; with `v1` (proxies before that) `X-Cairnly-Request-Delta: base` on
  a full body asks it to keep that body. A `v2` proxy accepts it as a declaration
  that the client can use a base confirmation; it does not change cache eligibility.
  `X-Cairnly-Conversation: <opaque id>` names the conversation a body belongs to;
  a request without it (other callers, Runtimes before 2026-10-25) is parsed
  and its first non-system message does (`conversation_slot`). A cache-v2
  Runtime always sends it, so the proxy never parses its bodies to find the
  slot: `sha256(chat_id)[:32]` for a chat's own requests, a stable pseudonym,
  not a random nonce, linkable within a chat and never a metrics label.
  Both body description and slot derivation run off the
  Runtime event loop.
- `X-Cairnly-Request-Delta: v1` marks an envelope:
  `{"cairnly_delta": {"base", "keep": [start, end], "sha256", "keys", "messages"}, ...}`.
  The full messages are `messages[:start] + base.messages[start:end] + messages[start:]`;
  `start` is 1 only when just the system message changed. Top-level fields that
  equal the base's (tools, model) are omitted; changed ones (each turn's
  `metadata.trace_id`) are included. `keys` fixes the rebuilt key order. An
  envelope has no top-level `messages`, so a proxy without the route rejects it
  (422) rather than answering a truncated transcript.
- The rebuilt body is serialized like the OpenAI SDK and HTTPX
  (`separators=(",", ":")`, non-ASCII kept). The Runtime only sends an envelope
  when that serialization reproduces its body byte for byte, and the proxy
  rejects a rebuild whose sha256 differs, so the provider sees exactly the
  bytes a full request would have carried.
- A 2xx response carries `X-Cairnly-Request-Delta-Base: <sha256>` once the proxy
  stored the (decoded or rebuilt) body. Only confirmed bodies become bases.

Runtime (`gateway/request_delta.py`, `GatewayDeltaTransport`) wraps the gzip
transport, which wraps the retry transport. It considers buffered JSON POSTs to
the configured gateway's `/llm/v1/chat/completions` of at least 32 KiB and
keeps digests, not bodies. With cache `v2` it sends no `base`, remembers each
conversation's latest confirmed body (up to 64 conversations) and builds an
envelope only on that one. Eligible requests explicitly declare
`X-Cairnly-Request-Delta-Cache: v2` only while selecting bases per conversation.
When support is unknown or the latest catalog/response comes from a v1 proxy,
they omit it and select from the legacy working set. A v2 proxy then stores
that request with legacy retention, even though its response advertises v2.
This selects retention policy; caching remains automatic. A prepared v2
request that lands on an old replica still recovers with one full-body resend.
A chat's own requests carry `X-Cairnly-Conversation`
(a hash of the chat id, Cairnly gateway models only), so chats that open alike
stay apart; subagents and side calls (titles, suggestions) are named by the
transport, under cache `v2` only, after a hash of their first non-system
message. With `v1` it asks for every full body, keeps up to
`min(8, max_bases)` recent bodies and picks the confirmed base that saves the
most bytes. An envelope is sent only if it is at
most half the full body; otherwise the full body goes out as a new base. Retries
resend the prepared envelope. A base is treated as expired 30 seconds before the
advertised sliding TTL; each successful read slides it.
Each store confirmation records a separate Runtime entry. An older in-flight
missing-base response removes only the entry it used, preserving a later
confirmation for the same digest in another conversation.

An envelope always leaves room for one full-body resend. While it is in flight
the shared send budget holds its last attempt back (`held_back`), so the retry
layer may spend at most four; the held attempt then goes to the full body,
gzipped as before, when the envelope:

- gets 409 `delta_base_missing` (Redis eviction, restart, TTL): that base is
  dropped. A 409 `delta_invalid` also clears all bases and stops deltas for five
  minutes;
- gets 400/422 without the `X-Cairnly-Request-Delta` header, which every replica
  with delta support sends on this route: a replica from before deltas during a
  rollout. The missing header already cleared the learned support;
- runs out of retries on transient failures (503s, connection errors), so a
  request still gets five tries in all, as without deltas.

The "retries exhausted" signal counts only attempts actually spent, so it is not
raised early. No envelope is sent for a replay-unsafe request or when fewer than
two attempts remain.

Support is learned like gzip's, from a catalog refresh or the
`X-Cairnly-Request-Delta` response header (`v1; ttl_seconds=<s>; max_bases=<n>` or
`disabled`), but it lasts the advertised TTL, as the bases do. Each turn's
prompt path re-reads the catalog, so a turn after an idle pause relearns support
anyway. A gap inside a turn (a long tool run, an approval, a background wait)
has no such refresh: with a five-minute lifetime its next request went out as a
plain full body, uncompressed too, since gzip support still lasts five minutes.
Every eligible full body carries `base`, even while support is unknown (Runtime
start, expiry, an old replica's or a failed catalog's reset): a gateway without
deltas ignores the header, and one with them confirms the base in the same
response that advertises support, so a gap in support costs one full upload
rather than two. Only `disabled`, a `delta_invalid` suspension or the user's
switch stop that.

Like gzip, deltas have their own per-Runtime opt-out: Settings > Advanced >
"Send only new messages", on by default (`request_delta` in
`<data dir>/gateway-settings.json`, read and changed through the same
`GET`/`PUT /api/gateway/settings`, where a `PUT` may change either switch
alone). Turning it off sends full bodies from the next request, compressed or
not per the other switch; learned gateway support is kept. A settings file from
before this switch keeps deltas on, and the desktop hides the row for a Runtime
that does not report the field.

llm-proxy (`services/request_delta.py`, `RequestDeltaRoute`) extends the gzip
route on `/v1/chat/completions` only: gzip is decoded first, then the envelope
is rebuilt before FastAPI parses the body, so admission, validation, tracing
and provider calls are unchanged. A chat completion of at least 32 KiB
(decoded or rebuilt) from a signed-in user is kept when its client can build
on it: the request declares `X-Cairnly-Request-Delta-Cache: v2` (kept without
asking), or it is a v1 client's `base` request or envelope. Requests with
neither (Desktops from before deltas, other callers, a Runtime with deltas
switched off) and service callers store nothing. Bases live in Redis (the llm
domain's `REDIS_URL`), zlib-compressed, with a sliding
`REQUEST_DELTA_TTL_SECONDS` (default 300, 1800 in the llm-gateway overlays).
All of one user's keys carry the `{<user hash>}` hash tag, so they share a
cluster slot:

- `llm-proxy:request-delta:v3:{<hash of the signed-in user id>}:<sha256>`: one base;
- `…:<user>:slots`: a hash from conversation slot to its newest
  `REQUEST_DELTA_SLOT_BASES` bases (4; `digest:size,…`, newest first). The
  newest serves the next step; the older ones a retry of the request that
  replaced one or a confirmation that missed the grace period, while that
  digest's own sliding TTL remains valid. Saving a different digest does not
  extend older bodies' expiry. v1 requests (`base`/envelope without the
  cache-v2 declaration) use the reserved `legacy` slot: up to
  `REQUEST_DELTA_RETAINED_BASES=32`, bounded by that count and the memory
  guard only, as with !907, while 8 is advertised in the deployed overlays. A
  response advertising v2 does not prove that the client understands
  conversation retention;
- `…:<user>:saved`: the slots' last-save times, which only order eviction;
- `…:<user>:refs`: per digest, `owners owned size`: how many slots list it,
  how many of those are conversation slots, and its compressed size;
- `…:<user>:meta`: `bytes`, the unique compressed bytes conversation slots own.

A user's conversation slots share `REQUEST_DELTA_USER_BUDGET_BYTES` of unique
compressed bodies (32 MiB); the v1 working set is not part of it, so a near-cap
v1 chat keeps its 32 bases instead of the 8 a byte budget would leave (as many
as v1 clients remember, the condition behind the 409s). The same digest
referenced by multiple slots counts once.

A save costs O(slot depth), however many conversations the user has: it reads
and rewrites its own slot's entry, the `refs` of the digests entering or
leaving it, and the running `bytes`. Whole-user work happens only when the
save would put the user over the budget or `REQUEST_DELTA_MAX_SLOTS=128`
(which also bounds metadata for highly compressible bodies). Then the script
reads every slot and evicts, least recently saved first: slots past the cap;
bodies whose keys already expired (each digest checked once with `EXISTS`,
which does not extend its TTL), so a live body is never evicted while an
expired one still counts; older retained bodies, keeping each conversation's
latest base; and, if those latest bodies alone exceed the budget, whole slots.
Below the budget an expired body stays counted until pressure finds it; it
costs budget headroom, not memory, since Redis already freed it. The metadata
keys share one TTL and change together, but `volatile-lru` eviction or a manual
`DEL` can drop one alone: the next save notices (O(1) checks) and rebuilds the
counts from the slots.

Ownership changes, accounting, and deleting bodies with no remaining owner
happen in the same Lua script. The script touches only keys passed in `KEYS`
(Redis Cluster and proxied Redis reject scripts that build key names): the
caller reads its own slot's entry first and passes those base keys. When
pressure would delete a body the caller did not pass, the script writes
nothing and returns `{"keys", digests…}`; the caller calls once more with them.
A base another replica added in between is counted as live and left to its own
TTL by that save. Reads slide body expiry even when optional saving is skipped.
An old save score does not make a still-live body stale. An envelope's rebuilt
body is saved again, so recency follows reads too while storage is open.

Before cache `v2` the proxy kept one list per user, newest saves first. At a
cap of four, the same number it told clients to remember, every request of any
of the user's conversations pushed out the oldest base: on 2026-10-19 about a
third of prod completions were 409 `delta_base_missing` (128/385 and 68/222 on
two pods; 8.7% the next night), because parallel chats and subagents save out
of a client's order, a save that finishes after the grace period is stored but
never confirmed, and a Redis timeout loses one. Retaining 32 while advertising 8
(MR !907) relieved shipped Runtimes; slots isolate conversation depth while
the per-user budget remains shared. A store runs alongside the completion.
Participating requests get the 250 ms confirmation grace; a store that has
not finished by then, or fails, goes unconfirmed. Other requests start no
store and never wait. Rebuilt bodies are bounded by
`REQUEST_GZIP_MAX_DECODED_BYTES`. Plain bodies larger than that limit can still
complete, but are neither stored nor confirmed: a confirmed base must fit the
decoder used on its next load. Corrupt or oversized stored data produces the
same recoverable missing-base response, recorded as `invalid_base` rather than
a Redis connection error.

Capability: the catalog's `request_delta` is `{"version": 1, "ttl_seconds",
"max_bases", "cache": "v2"}`, and responses carry `X-Cairnly-Request-Delta-Cache: v2`
beside an unchanged `X-Cairnly-Request-Delta: v1; ttl_seconds=…; max_bases=…`,
because v1 Runtimes reject any field they do not know. `max_bases` (default 4,
8 deployed) is now only how many recent bases a v1 Runtime remembers. Deploy
the proxy first; after it, check the v1 409 rate. v1 Runtimes keep the same
32-base working set as with !907, outside the conversations' byte budget; the
shared Redis memory guard still applies, and capacity/expiry misses keep the
existing full-body recovery.
During its rollout a Runtime asks (`base`) after any answer without the cache
header and stops after one with it. Each storage layout has its own namespace:
the current one (`v3`, with `refs`/`meta`) loads a base from `v2` (slots only)
and then from the pre-slot keys on a miss, but writes only to its own, so an
older replica's trimming never deletes bodies the newer layout counts. Reads
of old keys slide the body (and the pre-slot per-user index) to the reading
proxy's configured TTL; they do not preserve the old proxy's TTL setting. An
old replica cannot read a base saved in a newer layout: the Runtime resends the
full body once, within its existing five-attempt budget. Rollback has the same
bounded recovery behavior.

Keeping bases means the prompt of every participating request of 32 KiB or
more sits in Redis under that user's scope for up to the TTL (30 minutes
deployed). A cache-v2 Runtime does not ask per request, but it declares the
capability; with deltas switched off (Settings > Advanced) it declares nothing
and nothing is stored.

That Redis instance is shared with other services (the `infra-env-config`
`REDIS_URL`), so bases must never make it evict their keys:

- A Lua script reads `INFO memory` and writes the base in one atomic step,
  refusing it when `used_memory` plus its size would reach
  `REQUEST_DELTA_REDIS_MEMORY_RATIO` (0.6) of `maxmemory` (or
  `REQUEST_DELTA_REDIS_MEMORY_LIMIT_BYTES` when Redis reports none; with
  neither, nothing is stored). Redis runs one script at a time, so concurrent
  saves from every replica see each other's bytes. The dev Redis instance (Redis
  7.0.15) allows `INFO` in scripts; if a Redis refuses it, the save fails and
  nothing is stored.
- A conversation base larger than the user's whole budget is refused. Settings
  validation rejects a `REQUEST_DELTA_USER_BUDGET_BYTES` below
  `REQUEST_DELTA_MAX_BASE_BYTES`, and a `REQUEST_DELTA_PENDING_BYTES` below
  `REQUEST_GZIP_MAX_DECODED_BYTES`: either would silently store no body of an
  allowed size.
- Redis counts an upload's command buffers, about twice its size, as used memory
  before the script can refuse it. So each replica uploads one base at a time and
  keeps none over `REQUEST_DELTA_MAX_BASE_BYTES` (default 1 MiB compressed;
  4 MiB deployed, about 10–12 MB of JSON). At one worker per pod this is
  about 8 MiB for the initial replica, 128 MiB at the HPA's 16-replica maximum,
  or 160 MiB including the configured 25% rollout surge, before counting
  terminating pods still draining. Recheck headroom if workers or scaling
  limits increase; uploads must fit inside the remaining 40% of the 4 GiB instance.
- A cached `INFO` reading (every 15 seconds per replica) skips the upload while
  Redis is clearly full; it never admits a write on its own.
- Before scheduling hashing/compression, optional cache work is bounded by
  `REQUEST_DELTA_PENDING_STORES=32` and
  `REQUEST_DELTA_PENDING_BYTES=67108864` of decoded body bytes per worker.
  The byte limit is not an RSS limit: parsed JSON objects, serialization,
  compression buffers and allocator overhead require additional memory.
  A full queue skips storage
  and serves the completion without a base confirmation. These are cache-work
  limits, not limits on LLM requests. Participating clients retain their 250 ms
  confirmation grace, and streaming heartbeat/retry paths are unchanged. Shutdown cancels
  pending stores before closing Redis.

A refused or skipped store only means the next request is a full body, as before
deltas; bases already stored keep serving envelopes. Reproduced on a real Redis
(16 MB, `volatile-lru`, 40 TTL'd "auth" keys): 16 concurrent 1 MB saves without
these bounds evicted all 40; with them, none.

The service's metrics registry exports `llm_proxy_delta_cache_events_total`
(load hit/not-found/invalid-base/Redis error and store stored/refused/error/backpressure),
`llm_proxy_delta_cache_evictions_total{kind="body|slot", reason}` for eviction
counts (`depth`: routine turnover inside a conversation; `ttl`: references to
already-expired bodies dropped under pressure; `budget` and `max_slots`: live
data evicted to fit, the ones to alert on),
`llm_proxy_delta_cache_seconds` for load/store work,
`llm_proxy_delta_decoded_bytes_avoided_total` (before gzip), and pending
store/byte gauges. Labels contain only fixed operation/result/kind values, never
user IDs, conversation IDs, digests or prompt text. Correlate missing-base
409s with these counters and Redis memory; a deliberate expiry/budget miss
still uses the ordinary full-body resend.

The Runtime records every recovery resend as
`gateway_request_delta_retrying_full_body`, with a bounded `reason`:
`delta_base_missing`, `delta_invalid`, `unsupported_replica`, or
`envelope_retries_exhausted`. This includes recovery within the existing
five-attempt budget; it does not add attempts.

`clients/llm-proxy/scripts/benchmark_request_delta.py` runs the real Runtime
transport and proxy route over loopback HTTP against a synthetic streaming
HTTP provider and disposable Redis. `run` accepts `--master`, `--baseline907`
and `--candidate` source directories plus `--proxy-python`, `--runtime-python`
and an `--output` directory. It repeats identical history-rewrite,
interleaved-chat, concurrent-burst and cache-reset workloads, also exercising
old clients, rollback and mixed proxy pods. It checks message hashes, SSE
completion and heartbeat chunks, and reports upload bytes, 409s and TTFT.
Its loopback latency is not a live provider or production latency measurement.

Sizing, from replaying 10,199 requests (32 days, 87 chats, one heavy user)
through these rules: a stored base is a median 251 KB compressed (p90 655 KB);
an active user holds a mean 1.2 MiB (p99 3.7 MiB) with 4 bases, and 97.7% of
large requests still go as envelopes with a 300-second TTL (98.1% with 600 s or
8 bases). Budget about 1.6 GB per 1,000 users active within the TTL, including
allocator overhead; fewer bases or a shorter TTL trade a little reuse for
memory. Every stored body is one Redis write, so proxy-to-Redis traffic roughly
equals what Runtimes uploaded with gzip alone.

Production capacity (read-only `INFO` from the prod llm-proxy pod, 2026-10-18):
the instance has `maxmemory` 256 MiB, used 48 MiB (19%) with a 114 MiB peak
(44%), policy `volatile-lru`, and most keys are `auth:` sessions with a TTL. Under
the 60% line that leaves roughly 40–106 MiB for bases, about 25–65 users active
within the TTL; beyond that the guard pauses storage and requests go out as full
gzipped bodies. Because the guard reads `maxmemory` on every check, resizing the
instance (for example to 1–2 GB) raises that room without a deploy.

The instance was resized to 4 GiB on 2026-10-19: under the 60% line, after the
114 MiB peak of other tenants, about 2.3 GiB is left for bases (roughly 1,400
users at 1.6 MiB). Memory no longer limits deltas, so the llm-gateway overlays
raise the TTL to 1800 s (bases survive the pause between turns) and the size to
4 MiB (the longest chats, which are the slowest steps); per-conversation slots
under a 32 MiB per-user budget replaced the count cap. Caching every large body
of every signed-in user raises the floor: at worst 70 users at their full
budget fill the room, and the guard then pauses storage rather than evict.

`REQUEST_DELTA_ADVERTISE` defaults to true and stops new bases when false;
envelopes against bases already stored keep rebuilding until they expire. Ship
the proxy before a Desktop release that sends deltas. A replica without the
route ignores the header and fails an envelope with 422, never calling a
provider; the Runtime then resends the full body once (see above), so a mixed
rollout costs one extra request, not a failed turn.

Tests: `packages/cairnly-sdk/tests/test_request_delta_codec.py` (byte-identical rebuilds, malformed and
mismatched envelopes), `clients/llm-proxy/tests/test_request_delta.py` (provider
input identical to a full request, per-user isolation, TTL sliding and expiry,
conversation slots, the per-user byte budget, parallel conversations, kill
switch, Redis failure, the shared-memory guard; the save script itself against
a real `redis-server` when one is installed), `tests/llm/test_request_delta.py`
(fallback, retries, history rewrites, system-prompt change, budget, expiry,
idle pauses, cold starts, old gateways, cache v2, parallel conversations, the
mixed v1/v2 rollout) and a `delta` column in the loopback proxy↔Runtime
matrix, all in `test-proxy-runtime-errors`.
