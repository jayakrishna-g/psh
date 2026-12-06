# Chat Turn Interruption Recovery — Design

> **Status:** Design / proposed · **Audience:** Local-runtime team · **Last updated:** 2026-07-01

## 1. Problem

The chat lifecycle persists **per turn**, not per step, and any pending
user-interaction lives only in memory. Two failure modes follow when a turn is
interrupted while it is blocked on the user:

1. **Dangling tool calls.** A turn stopped/crashed while `WAITING_FOR_APPROVAL`
   leaves the pydantic-ai history ending in a `ModelResponse` whose deferred
   `ToolCallPart`s never got a `ToolReturnPart`. Replaying that on the next turn
   ships an unmatched `tool_use` to the model → provider 400.
2. **Lost interaction.** When the app shuts down while a turn awaits approval or
   MCP elicitation, the in-memory `asyncio.Future` is abandoned, the lifecycle
   snapshot is never rehydrated (a rebuilt `ChatAgent` starts `UNBUILT`), and a
   late client response is dropped silently (`resolve_approval` returns `False`
   for an unknown `request_id`). The turn cannot resume; the user must re-prompt.

**Problem 1 is already fixed** (see [chat-turn-interruption-sealing](#7-related)):
`seal_dangling_tool_calls` in
[`history_codec.py`](../../apps/runtime/local_runtime/persistence/chat/history_codec.py)
backfills a `ToolReturnPart` for each unresolved call on both the write
path ([`chat_turns._write_error_turn`](../../apps/runtime/local_runtime/persistence/chat/chat_turns.py)),
where it says how the call ended (stopped while running and after how long, not
started, or not approved), and the read path
([`load_for_agent`](../../apps/runtime/local_runtime/persistence/chat/history_codec.py)),
where nothing says and the result covers either case. The next prompt also
carries a note on why the turn ended
([`turn_notes.py`](../../apps/runtime/local_runtime/persistence/chat/turn_notes.py)).
That guarantees history is **always valid and replayable** — but the interrupted
turn is *abandoned*, not *resumed*. This note covers resumption (Problem 2).

## 2. Goals & non-goals

**Goals**

- A turn interrupted while `WAITING_FOR_APPROVAL` is **re-surfaced** to the client
  on restart and can be **resumed** to completion.
- No new "stuck" states: any chat left waiting resolves to either a resumed turn
  or a cleanly sealed `IDLE`.
- Reuse the existing deferred-approval machinery; no bespoke run serialization.

**Non-goals**

- Resuming a raw MCP elicitation that blocks *inside* a still-executing tool
  (see §5 — not a resumable boundary; correctness-only recovery only).
- Surviving a crash *mid-tool-execution* (no clean suspend point exists there;
  Fix 1's sealing already keeps that case correct).

## 3. Key insight

pydantic-ai resumes a deferred approval purely from **`message_history` (ending
in the deferred tool calls) + `deferred_tool_results`** — this is exactly what
the live loop already does in
[`turn/runner.py`](../../apps/runtime/local_runtime/chat/turn/runner.py) where it
sets `run_kwargs["deferred_tool_results"] = deferred_results` alongside
`message_history=run_message_history`.

So we do **not** need to serialize the in-memory run object. If we persist the
in-progress history (including the deferred `ToolCallPart`s) at the moment we
enter `WAITING_FOR_APPROVAL`, we can reconstruct the resume purely from disk.

`WAITING_FOR_APPROVAL` is a *clean, resumable boundary* because pydantic-ai
suspends the run via `DeferredToolRequests`. This is the property we exploit.

## 4. Design

Three pieces: **checkpoint → reconcile → resume.**

### 4.1 Checkpoint at the WAITING boundary

Today persistence only happens at turn end. Add a mid-turn checkpoint where the
loop enters approval (after `approval_requested()`, before `await
request_approval(...)`):

```python
await self._lifecycle_controller.approval_requested()
await self._turn_persistence.checkpoint_pending_approval(
    chat_id=self.chat_id,
    model_messages=run_result_messages[pre_turn_count:],  # incl. deferred calls
    request_id=pending_request_id,
    wire_tool_calls=wire_calls,          # to re-render the client prompt
    user_message_id=user_msg_id,
)
try:
    deferred_results = await request_approval(pending_deferred, permissions=...)
finally:
    await self._turn_persistence.clear_pending_approval(self.chat_id)
```

This writes two things:

- The **in-progress model messages** (so history-on-disk ends in the deferred
  calls, exactly what resume needs). These are *not* committed as a finished
  turn — they go to a `pending` sidecar segment so a normal `read_agent_history`
  for a fresh turn does not see a half-written turn.
- A durable **`pending_approval` record**: `{request_id, wire_tool_calls,
  user_message_id, created_at}` — enough to re-emit the client prompt.

Storage: a single-line `pending_interaction.json` alongside the chat's JSONL, or
a `kind: "pending_approval"` sidecar line. It is deleted on resolution (`finally`)
and on turn completion, so its mere presence signals "this chat was interrupted
while waiting."

### 4.2 Reconcile on restart / chat open

When `SessionManager` builds the agent, check for the sidecar:

```python
async def _reconcile_pending_interaction(self, agent) -> None:
    pending = await self._message_store.read_pending_approval(agent.chat_id)
    if pending is None:
        return
    await agent.resume_pending_approval(pending)   # re-emits approval_request,
                                                    # re-enters WAITING_FOR_APPROVAL
```

`resume_pending_approval` re-emits the `approval_request` wire event (re-registering
a future in `_PENDING` keyed by the **original `request_id`**) and drives the
lifecycle `IDLE → STREAMING → WAITING_FOR_APPROVAL` so the reported state matches
reality. The client re-renders the pending prompt — *"recover back here."*

### 4.3 Resume on response

When the user answers, load the checkpointed history (ends in the deferred calls),
build `DeferredToolResults` via the existing
[`approval._build_results`](../../apps/runtime/local_runtime/harness/tools/approval.py),
and re-enter the normal loop:

```python
history = await self._message_store.read_agent_history(...)   # incl. deferred calls
results = _build_results(reconstructed_requests, response)
async for event in self._agent.run_stream_events(
    None, message_history=history, deferred_tool_results=results,
):
    ...
```

No new execution machinery — it is the path that already exists, fed from disk
instead of memory. On completion the turn is committed normally and the sidecar
is cleared.

### 4.4 Fallback: correctness-only

If the user never returns, or resume fails, the reconciler calls **Fix 1's
`seal_dangling_tool_calls`** on the checkpoint and commits a stopped turn. The
chat lands in a clean `IDLE` with valid history; the user simply re-prompts.
This is the floor — we never leave a chat stuck in `WAITING_FOR_APPROVAL`.

## 5. Elicitation caveat

`WAITING_FOR_APPROVAL` (safecmd approval, `ask_user_question`) is resumable
because pydantic-ai suspends the run at a `DeferredToolRequests` boundary. Raw
**MCP elicitation** ([`_elicitation.elicit`](../../apps/runtime/local_runtime/harness/tools/_elicitation.py))
awaits *inside a still-executing tool function* — there is no suspend point, so
it cannot be resumed without re-running the tool. Two options:

1. **Preferred:** route input-needing tools through the deferred/approval
   mechanism (as `ask_user_question` already does), so they inherit
   checkpoint-and-resume for free.
2. For genuine mid-tool MCP elicitation: **correctness-only** recovery via the
   graceful shutdown drain (rollout step 6). One sharp edge to know: the SDK
   elicitation callback
   ([`ElicitationHandler.callback`](../../packages/cairnly-sdk/cairnly_sdk/mcp/elicitation.py)) **catches
   `CancelledError` and returns `action="cancel"`** — it swallows the cancellation
   and lets the tool continue rather than propagating the stop. So a turn blocked
   *inside* `elicit()` may not fully stop within the drain window (the tool returns
   `cancel` and the run continues until the timeout bounds it). Making that path
   stop cleanly would mean re-raising in the callback — a shared-SDK behavior change
   deliberately left out of this correctness-only pass. Note there are no in-repo
   callers of the blocking `elicit()`; `ask_user_question`/safecmd use the deferred
   path, so this only affects third-party MCP servers that elicit mid-tool.

## 6. State machine impact

No new states. `WAITING_FOR_APPROVAL` already exists in
[`states.py`](../../apps/runtime/local_runtime/chatlifecycle/states.py).
Restart reconciliation re-drives the existing
`IDLE → STREAMING → WAITING_FOR_APPROVAL` transitions rather than restoring state
directly, keeping the machine the single source of truth. The lifecycle snapshot
stays report-only; the **sidecar record** — not the snapshot — is the durable
source of truth for a pending interaction.

## 7. Rollout

1. **[done]** Sealing (Fix 1) — history is always valid/replayable.
2. **[done]** Checkpoint write + `PendingApproval` sidecar store
   (`write/read/clear/find_pending_approval`).
3. **[done]** Resume machinery — `ChatAgent.resume_turn` /
   `SessionManager.resume_pending_approval`, triggered from
   `handle_approval_response` when the in-memory future is gone (resolved by
   `find_pending_approval` on the reconnect path).
4. **[done]** Shutdown-safe checkpoint lifecycle — the sidecar survives a
   shutdown cancel (kept on `CancelledError` when not a user stop) and is cleared
   on live resolve / user stop / terminal error / completion.
5. **[done]** Fresh-renderer re-surface — `get_chat` returns `pending_approval`
   (`ChatRecord.pending_approval`, from the sidecar); the desktop renderer seeds it
   on chat load so the approval card re-renders, and responding drives the existing
   resume path.
6. **[done]** Graceful shutdown drain — `SessionManager.drain_active_turns` holds
   new turns, `request_stop`s every in-flight turn, and awaits their stopped-turn
   persistence (bounded) before `close_all`, called from the lifespan `finally`.
   In-flight turns (streaming, approval-paused) now persist a clean stopped turn,
   saved as `interrupted` (the app stopped it, not the user), instead of being
   hard-cancelled. This is the correctness-only recovery for
   MCP-elicitation shutdown (Option A) — see the caveat in §5.
7. Route elicitation-style tools through the deferred mechanism (§5.1) — remaining
   (true resume; only relevant to third-party MCP-server-initiated elicitation).

### Implemented — key sites

- `schemas/storage.py::PendingApproval` — the sidecar contract.
- `persistence/chat/message_store.py` — `write/read/clear/find_pending_approval`,
  `dump_messages` / `load_messages`; sidecar cleared in `delete_chat`.
- `harness/tools/approval.py` — `request_approval(request_id=, on_published=)`;
  `build_deferred_results_from_calls` reconstructs `DeferredToolResults` from the
  persisted tool-call tail.
- `chat/turn/runner.py` — `checkpoint_pending` at the WAITING boundary
  (`TurnRunner._wait_for_approval`); `chat/turn/seed.py` —
  `TurnSeeder.from_approval` assembles `committed + deferred_tail`;
  `ChatAgent.resume_turn` seeds the turn from it (skips `prepare_turn`,
  `deferred_tool_results` + `message_history`, no new prompt).
- `chat/sessions.py` — `_stream_agent_turn` (shared plane), `resume_pending_approval`,
  `locate_pending_approval`.
- `main.py::handle_approval_response` — resume fallback when the future is gone.
- `chat/http_router.py::get_chat` + `schemas/chat.py::PendingApprovalView` /
  `ChatRecord.pending_approval` — surface a suspended approval on reload.
- `client-core` **and** `runtime-bindings` (CLI/VS Code) — `PendingApproval`/
  `PendingApprovalCall` moved to `types.ts` (re-exported from `stream-manager.ts`);
  `normalizeChatRecord` preserves `pending_approval`; `hydrateFromRecord` seeds it
  into stream state when no live stream. Desktop `ApprovalSheet` already renders
  from `usePendingApproval`, so the card reappears — no component change needed.
- `stream-manager.respondToApproval` (both packages) attaches a live handler
  (`attachPostResumeHandler`) when none exists before sending the decision — a
  chat reopened after a restart has no active stream, so without this the resumed
  turn's events (text/tool/done) would be broadcast to a client with no handler
  and the UI would freeze mid-resume.

### Tested

- `tests/integration/test_approval_flow.py::test_resume_after_restart_completes_suspended_turn`
  — checkpoint → simulated restart (futures cleared) → fresh agent resumes from
  disk → tool executes → turn completes → sidecar consumed.
- `tests/persistence/test_message_store.py::test_pending_approval_sidecar_round_trip`
  — write/read/find/clear round-trip incl. `deferred_messages` decode.
- `tests/chat/test_pending_approval_view.py` — `get_chat`'s resolver turns the
  sidecar into a `PendingApprovalView` (and yields `None` when absent).

### Known limitation (still open)

- **Elicitation resume (§5).** Raw in-tool MCP `elicit()` is not a resumable
  boundary; route those tools through the deferred/approval mechanism to inherit
  resume. Web client (non-desktop) renderer wiring, if any, is untracked here.
- **Compaction during resume.** Reactive context-compaction mid-resume re-reads
  committed history and would drop the uncommitted deferred tail. Rare; Fix 1
  keeps history valid regardless.

## 8. Testing

- **Unit:** checkpoint writes the sidecar + pending segment; `clear` removes it;
  reconcile with no sidecar is a no-op.
- **Integration (resume):** drive a turn to `WAITING_FOR_APPROVAL`, drop the
  agent (simulate restart), rebuild via `SessionManager`, assert the
  `approval_request` is re-emitted with the original `request_id`; answer it;
  assert the turn completes and history is balanced.
- **Integration (fallback):** same setup, but reconcile with resume disabled;
  assert a sealed stopped turn and `IDLE`.
- **Regression:** the Fix 1 sealing tests in
  `tests/persistence/test_chat_turn_persistence.py` and
  `tests/persistence/test_history_codec.py` continue to pass.

## Related

- Fix 1 (landed): dangling-tool-call sealing —
  `seal_dangling_tool_calls`, `chat_turns._write_error_turn`,
  `history_codec.load_for_agent`.
- `docs/flows/desktop-runtime.md` — runtime/lifecycle overview.
