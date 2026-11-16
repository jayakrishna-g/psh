# Event-Driven Runtime Architecture

> Status: **Design proposal** — for discussion, not yet implemented.
> Goal: make the runtime **deterministic, decoupled, observable, and functional all the time**
> by routing *facts* through typed event streams and modelling *stateful resources* as
> explicit state machines, while keeping *commands* (request/response) as ordinary awaited calls.

---

## 1. Goals & non-goals

**Goals**

1. **Determinism** — ordering, sequencing, and "what happened" are explicit and reproducible.
2. **Decoupling** — producers don't know their consumers. Socket.IO is *one subscriber*, not the API.
3. **Single source of truth for state** — each stateful resource has exactly one writer (a state machine). No more check-then-act races on raw fields.
4. **Observability** — every transition is an event; the event log *is* the audit trail and the error-report context.
5. **Testability** — feed events, assert projections/transitions. No socket or network needed.

**Non-goals**

- This is **not** a generic message broker or an RPC mechanism. The bus carries **events (facts)**, never **commands (requests for action that need a reply)**.
- Not event-sourcing *everything*. We event-source the **chat turn** (optional, Phase 3) because it buys resume + durability; other domains stay snapshot+events.
- Not introducing a heavyweight reactive framework. See §11 (RxPY verdict).

---

## 2. Core principles (the design rules)

These are the rules every subsystem must follow. They are what make "event-driven" *more* deterministic instead of less.

| # | Principle | Why |
|---|---|---|
| P1 | **Events vs Commands.** The bus carries facts (`mcp.server_connected`). Requests that need a reply (approval, elicitation, "build me an agent") stay **awaited calls / futures**, never fire-and-forget events. | Overusing pub/sub for commands is exactly how event systems become non-deterministic spaghetti. |
| P2 | **One envelope, one sequence.** Every event is a `RuntimeEvent(type, domain, scope_key, sequence, timestamp)` (already exists). `sequence` is **per-scope monotonic**, assigned at the publish boundary. | Ordering, resume, idempotency, and dedup all key off `(scope_key, sequence)`. |
| P3 | **State machines are the only writer of their state.** All reads go through the machine; all writes are transitions that emit events. | Kills the check-then-act races (e.g. raw `self._state` reads in `chat/agent.py`). |
| P4 | **Subscribers are isolated and idempotent.** One slow/failing subscriber cannot corrupt the stream or other subscribers. Re-delivery is safe. | Reliability; enables retries and replay. |
| P5 | **Critical vs best-effort subscribers are explicit.** Persistence is *critical* (the turn isn't "done" until it commits). Logging/metrics are *best-effort*. | Prevents "client shows done → refresh loses the message." |
| P6 | **Backpressure on the hot path.** Data-plane subscribers have bounded queues with an explicit overflow policy (block / coalesce / drop-oldest). | A push stream must not let a slow client OOM the process or reorder tokens. |
| P7 | **Cross-domain reactions live in named process managers (sagas),** not scattered in producers. | "When network goes OFFLINE, pause chats" has *one* home, not five `if` branches. |

---

## 3. Two planes

Not everything is the same bus. There are two fundamentally different shapes:

| | **Control plane** — Runtime Event Bus | **Data plane** — ChatStream |
|---|---|---|
| Carries | facts: lifecycle, mcp, network, auth, workspace, telemetry | a single chat turn's token/tool/usage events |
| Frequency | low (Hz) | high (kHz bursts of token deltas) |
| Ordering | loose (per-scope) | **strict** (token order is correctness) |
| Backpressure | not needed | **required** |
| Lifetime | process-lifetime, multi-domain | ephemeral, **one per active turn** |
| Delivery | sync fan-out, exception-isolated | per-subscriber ordered queue + drain task |
| Subscribers | many, best-effort + a few process managers | socket-io, persistence (critical), usage, logging |
| Implementation | **one** ~40-line typed callback bus (§7) | purpose-built `asyncio.Queue` fan-out (§6) |

> **One control bus, many domains** — not many buses. `RuntimeEvent.domain` + `scope_key` already let subscribers filter. Adding a domain is adding event types, not infrastructure.

### Architecture overview

```mermaid
flowchart LR
    subgraph SM["State machines (single writers)"]
        CL[ChatLifecycle\nper chat]
        MCP[MCP connection\nper server]
        NET[Network\nglobal]
        AUTH[Auth/session\nglobal]
    end

    subgraph CP["Control-plane bus (RuntimeEvent: domain/scope/sequence)"]
        BUS(((Runtime Event Bus)))
    end

    WATCH[watchfiles loop] -- workspace.* --> BUS
    SM -- transitions --> BUS

    BUS --> LOG[logging / error-report\nsubscriber]
    BUS --> UI1[socket-io control\nsubscriber]
    BUS --> PM[Process managers / sagas\nNetwork·Auth·McpInvalidation·Eviction]
    PM -- commands --> SM

    subgraph DP["Data plane (per active turn)"]
        AGENT[ChatAgent.run_turn\nPydantic-AI stream] --> CS((ChatStream))
        CS --> SOCK[socket-io stream subscriber]
        CS --> PERS[persistence subscriber\nCRITICAL]
        CS --> USE[usage/telemetry\nbest-effort]
    end

    PERS -- committed --> CL
```

---

## 4. State machine inventory

Today there is **one** machine (`ChatLifecycle`). The reorg already built a reusable framework in `state_machines/core/`. Several stateful resources are currently modelled as ad-hoc fields/sets/polling loops and should become machines. Each machine is the **single writer** of its state and publishes a transition event per edge.

| Machine | Scope | Replaces (today) | States (sketch) |
|---|---|---|---|
| **ChatLifecycle** *(exists)* | per chat | — | unbuilt · preparing · idle · streaming · waiting_for_approval · stopped · persisting · error · suspended · stale · closed |
| **McpConnection** *(new)* | per (workspace, server) | `connected_aliases` set + imperative `connect_all`/`disconnect_servers` in `workspace.py` | disconnected · connecting · connected · degraded · failed · (backoff) |
| **Network** *(new)* | global | background health check in `main.py:308` + `gateway_reachable()` polling | online · degraded · gateway_unreachable · offline |
| **Auth/Session** *(new)* | global (per user) | implicit token state in `auth/facade.py` | unauthenticated · authenticated · refreshing · expired |
| **Registry residency** *(optional)* | per chat | the `idle/stale` half of ChatLifecycle + the polling `_sweep_task` | folds into ChatLifecycle; registry *reacts* to events (see §8) |

### McpConnection (the highest-value new machine)

MCP servers are flaky external processes; today their state is a hand-tracked `set` and connect/disconnect are imperative with no retry/backoff model. A per-server machine makes reconnection deterministic and lets the agent *react* (invalidate, surface a banner) instead of discovering failure mid-tool-call.

```mermaid
stateDiagram-v2
    [*] --> disconnected
    disconnected --> connecting: connect_requested
    connecting --> connected: handshake_ok
    connecting --> failed: handshake_error
    connected --> degraded: ping_timeout
    degraded --> connected: ping_ok
    degraded --> failed: error_threshold
    failed --> connecting: backoff_elapsed
    connected --> disconnected: disconnect_requested
    failed --> disconnected: disconnect_requested
```

Events: `mcp.server_connected/degraded/failed/disconnected` (domain `mcp`, scope `workspace_id:alias`). Subscribers: agent-invalidation saga (rebuild affected agents), socket-io (UI badge), telemetry.

### Network (hysteresis is the determinism lever)

```mermaid
stateDiagram-v2
    [*] --> online
    online --> degraded: probe_slow (N times)
    degraded --> online: probe_ok (N times)
    degraded --> gateway_unreachable: gateway_fail (N times)
    gateway_unreachable --> online: gateway_ok (N times)
    online --> offline: link_down
    offline --> online: link_up + probe_ok
```

The machine **debounces flap**: require *N consecutive* signals before transitioning. Drivers: existing health probe + `httpx` transport errors + (optionally) macOS `nw_path_monitor`.

---

## 5. Event taxonomy (control plane)

All on **one** bus; subscribers filter by `domain` / `scope_key`.

| Domain | Example event types | Producer | Key subscribers |
|---|---|---|---|
| `chatlifecycle` | `transition` (from→to, event) | ChatLifecycle machine | socket-io, registry-eviction saga, telemetry |
| `mcp` | `server_connected`, `server_degraded`, `server_failed`, `server_disconnected` | McpConnection machine | mcp-invalidation saga, socket-io, telemetry |
| `network` | `transition` (online/offline/…) | Network machine | network saga (pause chats), socket-io overlay |
| `auth` | `session_changed`, `token_refreshed`, `session_lost` | Auth machine | auth saga (cancel turns, notify), gateway client |
| `workspace` | `config_changed`, `skills_changed`, `instructions_changed`, `mcp_config_changed` | watchfiles loop | agent-invalidation, socket-io (Plan 1) |
| `skill_install` *(opt)* | `started`, `progress`, `installed`, `failed` | skill installer (as a job) | socket-io progress, watch coordination |
| `usage` | `context_usage`, `turn_usage` | capabilities / turn | segment-context writer, telemetry |
| `log` | `record` (level, event, fields) | everywhere | error-report subscriber, file/stdout sink |

Event payloads are pydantic models under `schemas/` (already the convention), each extending `RuntimeEvent`.

---

## 6. ChatStream — data-plane design (Plan 2)

**Problem today:** two parallel event paths.
- *Pull*: `agent.run_turn()` yields wire dicts → `sessions.py` → socket-io.
- *Push*: capabilities call `emit_stream_event` / `emit_plan_saved` / `emit_subagent` / `emit_context_usage`, resolved through **six ambient contextvar emitters** bound per-turn (`sessions.py:215-222`, `harness/capabilities/core/events.py`). Some use fire-and-forget `loop.create_task` (`emit_context_usage_nowait`) → reordering.

**Target:** one `ChatStream` per turn. The producer (the turn) publishes typed events; subscribers consume ordered, backpressured queues. The contextvar zoo collapses to **one** stream handle.

### Interface sketch

```python
class ChatStream:                       # one instance per turn, scope = chat_id
    def publish(self, event: TurnEvent) -> None: ...        # producer side, sync, ordered
    def subscribe(self, *, critical: bool,
                  overflow: Overflow) -> "Subscription": ...  # returns an async-iterable queue
    async def aclose(self, outcome: TurnOutcome) -> None: ...  # awaits all CRITICAL subs drained

class Subscription:                     # one bounded asyncio.Queue + one drain task
    def __aiter__(self) -> AsyncIterator[TurnEvent]: ...
```

`TurnEvent` is a typed union (replaces the stringly-typed wire dicts):
`TextDelta · ToolCall · ToolResult · PlanSaved · SubagentEvent · ContextUsage · CompactionStarted/Progress/Finished · Committed · Error · Done`.

### The four contracts (P5/P6)

1. **Ordering** — one ordered queue per subscriber, one drain task each. **Never** `create_task` per event.
2. **Backpressure** — bounded queues. Policy per subscriber:
   - socket-io: **coalesce** adjacent `TextDelta`s under pressure, never drop; block if still full.
   - persistence: unbounded-but-critical (it must see every event); apply natural backpressure to the producer.
   - usage/telemetry: **drop-oldest** OK.
3. **Critical barrier** — `aclose()` awaits all `critical=True` subscribers draining. Lifecycle → IDLE and the client's `Done` are gated on this. A critical subscriber failure ⇒ turn → ERROR.
4. **Stop/cancel** — `request_stop` halts the producer, then `aclose(outcome=Stopped)` flushes/finalizes. Interlocks with the lifecycle fixes (see §10).

### Lifecycle convergence

In the event world, lifecycle transitions are *driven by stream outcomes*, not poked imperatively from 15 sites in `agent.py`:
`Committed` → `persist_succeeded`; `Error` → `persist_failed`; `Stopped` → `stop_requested`+`stop_ready_to_persist`. One place, deterministic. (Guard against the check-then-act races — all reads via the machine, P3.)

### Migration without a big-bang

Keep `run_turn` as producer, but **publish to the stream** instead of yielding. Provide a generator adapter: *the existing async generator becomes one subscriber draining a queue*, so socket-io keeps working unchanged. Then peel persistence → usage → logging into their own subscribers, one PR each, A/B-able.

### Optional end-state: event-source the turn (Phase 3)

Append every `TurnEvent` to a **durable per-turn log** *before* fan-out. Then:
- socket-io streams from the log ⇒ reconnect/resume "just works" (dovetails with the existing stream-resume store).
- persistence is a **projection** over the log, not a special path.
- crash recovery = replay.
This makes streaming deterministic *by construction* and closes the fsync durability gap flagged in the persistence review. Bigger lift — design the envelope now so it's possible later.

---

## 7. Control-plane bus design (replaces RxPY)

A ~40-line typed callback bus. Synchronous fan-out (deterministic), exception-isolated, with the existing latest-snapshot + per-scope sequence.

```python
class RuntimeEventBus(Generic[EventT]):
    def publish(self, event: EventT) -> EventT          # assigns sequence+timestamp, fans out NOW
    def subscribe(self, handler, *, domain=None, scope=None) -> Subscription
    def latest(self, domain, scope_key) -> EventT | None  # snapshot, O(1) dict lookup
```

- **Sync fan-out** under no lock during handler calls (snapshot the handler list, call in order). No `Subject`, no `create_task`, no thread-safety question, no GC-able tasks.
- **Async subscribers** (rare): the bus owns a single `asyncio.Queue` + drain task per async subscriber — still ordered, still no detached tasks.
- **Exception isolation** stays (P4): a handler raising is logged, others proceed.

This is *simpler and more deterministic than RxPY* while supporting the now-many subscribers. (See §11.)

---

## 8. Process managers / sagas (P7)

Cross-domain reactions get a named home instead of being smeared across producers.

| Saga | Listens | Commands |
|---|---|---|
| **NetworkSaga** | `network.transition → offline` | pause/queue active chat turns; on `→ online`, resume; tell gateway client to stop retrying into the void |
| **AuthSaga** | `auth.session_lost` | cancel in-flight turns, surface re-auth, hold new turns |
| **McpInvalidationSaga** | `mcp.server_failed/connected` | invalidate/rebuild affected `ChatAgent`s (`_invalidated`), notify UI |
| **WorkspaceSaga** (Plan 1) | `workspace.config_changed/skills_changed` | invalidate agents in that workspace, notify UI |
| **RegistryEvictionSaga** | `chatlifecycle.transition → suspended/stale` | drop heavy state / evict — **replaces the polling sweep** |

> **Registry simplification:** today `chat/registry.py` *polls* (`_sweep_task`) and `workspace/registry.py` uses `call_later` — two hand-rolled TTL+evict implementations, one of them polling. Target: a single TTL/LRU utility (`cachetools` `TTLCache`/`LRUCache`) for the *caching* mechanics, with **eviction driven by lifecycle events** via this saga. Idle→SUSPENDED becomes a timer the machine owns, not a sweep loop.

---

## 9. Logging & error reporting via subscriptions

Endorsed — with one caveat.

- **Telemetry/info as a bus subscriber:** great. Async, batched, non-blocking; an `ErrorReportSubscriber` can buffer recent events per `scope_key` and ship a coherent timeline on failure (the envelope's `sequence` keeps it ordered).
- **Caveat (durability):** best-effort async logging *loses the logs you most want* — the crash itself. So errors must **also** hit a synchronous/flushed path: a `sys.excepthook` + flush-on-exit, or write-through for `level >= error`. Async for telemetry, durable for failures.
- Keep `structlog` as the formatting/sink layer; the bus is the *fan-out*, not a replacement for the logger.

---

## 10. How this fixes current issues

This architecture isn't only new capability — it retires several open problems from the prior reviews:

| Prior finding | Resolved by |
|---|---|
| **ERROR-state dead-end** (chat bricks; `error_recovered` never called) | Lifecycle driven by stream outcomes (§6) with an explicit recovery edge; land the fix in Phase 0 *before* Plan 2 leans on it. |
| **Check-then-act races on `self._state`** | P3 — all reads via the machine; stop/suspend decisions under the lifecycle lock. |
| **RxPY over-provisioned / fire-and-forget GC risk / thread-safety** | §7 callback bus; data plane uses owned drain tasks. |
| **`_compatibility_events` 130-line map duplicating specs** | Delete; callers fire intent events through the controller (Phase 0). |
| **3 packages for one chatlifecycle concept** | Collapse into one package while touching it in Phase 0. |
| **JSONL bodies not fsync'd vs durable index** | Event-sourced turn log (Phase 3) + fsync on commit. |
| **Six emitter contextvars + dual path** | One `ChatStream` (§6). |
| **Two hand-rolled registry sweepers** | One TTL cache + RegistryEvictionSaga (§8). |
| **`connected_aliases` ad-hoc set** | McpConnection machine (§4). |

---

## 11. RxPY verdict (reconciled)

An earlier review recommended dropping `reactivex` (one subscriber at the time). Going *more* event-driven seems to reverse that — but it does not:

- **Control plane:** a typed callback bus (§7) is simpler and more deterministic than `reactivex` even with many subscribers — no `Subject` thread-safety, no detached `create_task`.
- **Data plane:** RxPY for Python has **no real blocking backpressure** (its operators *drop/batch*, which you cannot do to tokens) and awkward asyncio integration. We need owned `asyncio.Queue` fan-out instead.

**Conclusion: neither plane wants RxPY.** Drop `reactivex>=4.0.4`.

---

## 12. Migration plan (phased, incremental, each shippable)

**Phase 0 — prerequisites (correctness first).**
- Fix ERROR-state recovery + the check-then-act races.
- Collapse the 3 chatlifecycle packages; delete `_compatibility_events`.
- Swap the RxPY bus for the §7 callback bus (behavior-preserving).

**Phase 1 — control-plane domains (low risk, high decoupling).**
- *Plan 1*: `workspace.*` events from the watch loop; WorkspaceSaga replaces `main.py` `_emit_workspace_config_changed`/`_emit_watch_change`/`_emit_mcp_error`.
- McpConnection machine + McpInvalidationSaga.
- Network machine + NetworkSaga (Plan 3).
- Auth machine + AuthSaga.

**Phase 2 — ChatStream (Plan 2), behind the generator adapter.**
- Introduce `ChatStream`; make the existing generator one subscriber.
- Move socket-io, then persistence (critical), then usage, then logging onto it.
- Delete the six emitter contextvars.

**Phase 3 — event-source the turn (optional).**
- Durable per-turn log; persistence-as-projection; resume from log; fsync.

**Cross-cutting (any phase):** RegistryEvictionSaga + `cachetools`; logging-as-subscription + durable error path.

---

## 13. Anti-patterns to avoid

- ❌ **Commands over the bus.** Approval / elicitation / "build agent" stay awaited calls (P1). The bus is for facts.
- ❌ **`create_task` per event** on the data plane (reordering, GC loss).
- ❌ **Persistence as best-effort** (P5).
- ❌ **Event cycles** (A→B→A). Sagas must be idempotent and guard on `(scope, sequence)`.
- ❌ **Dropping tokens** under backpressure (coalesce or block, never drop the data plane).
- ❌ **Two sources of truth** for one state (the `_compatibility_events` mistake).

---

## 14. Open decisions

1. **One ChatStream per turn or per chat?** (Per-turn is simpler; per-chat enables multi-tab fan-out without re-subscribe.)
2. **Event-source the turn now or later?** (Affects the `TurnEvent` envelope design — decide the envelope now regardless.)
3. **macOS `nw_path_monitor` vs probe-only** for the Network machine.
4. **Saga hosting** — one asyncio task per saga, or a shared dispatcher?
5. **Backpressure numbers** — queue bounds + coalescing window for socket-io.

---

*Appendix: this doc assumes the existing `state_machines/core/` framework, the `RuntimeEvent` envelope in `schemas/events.py`, and the `schemas/` pydantic convention. It supersedes the ad-hoc emitter-contextvar mechanism and the RxPY bus.*
