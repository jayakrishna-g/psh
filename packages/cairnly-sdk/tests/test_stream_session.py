from __future__ import annotations

import asyncio

import pytest

from cairnly_sdk.client.session import (
    FileStreamSessionStore,
    InMemoryStreamSessionStore,
    PendingInteractionKind,
    StreamSessionState,
    StreamStatus,
    apply_event,
    state_to_snapshot,
)


class ManualTimer:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def test_subagent_snapshot_preserves_waiting_and_rolls_back_only_partial_model_text():
    state = StreamSessionState(chat_id="chat", stream_id="stream")
    def child(kind, **payload):
        apply_event(state, "sub_agent_event", {"task_id": "child", "kind": kind, **payload})

    child("task_started", description="Read the file", parent_tool_call_id="parent")
    prefix = "Completed step 😀. "
    child("text_delta", text=prefix)
    child("tool_call_start", tool_call_id="read", tool_name="read_file", args='{"path":"file"}')
    child("tool_result", tool_call_id="read", result="contents")
    child("request_started")
    child("text_delta", text="Incomplete response")
    child("request_rollback")
    child("task_status", status="waiting_for_connection", message="Waiting for network…")
    snapshot = state_to_snapshot(StreamSessionState.model_validate(state.model_dump()))
    task = snapshot["sub_agent_tasks"]["child"]
    assert task["status"] == "waiting_for_connection"
    assert task["text"] == prefix
    # Reconnect clients slice JavaScript strings using UTF-16 offsets.
    assert task["requestTextLength"] == len(prefix.encode("utf-16-le")) // 2
    assert task["toolCalls"][0]["result"] == "contents"
    assert task["parentToolCallId"] == "parent"
    child("task_aborted")
    assert state_to_snapshot(state)["sub_agent_tasks"]["child"]["status"] == "aborted"


def test_subagent_snapshot_matches_live_reducer_edge_cases():
    # Mirrors runtime-bindings/tests/streaming/sub-agent.test.ts.
    state = StreamSessionState(chat_id="chat", stream_id="stream")

    def child(kind, **payload):
        apply_event(state, "sub_agent_event", {"task_id": "child", "kind": kind, **payload})

    child("text_delta", text="early")
    child("task_started", description="Read", parent_tool_call_id="parent-call")
    child("tool_call_start", tool_call_id="read", tool_name="read_file", args='{"path":"a"}')
    child("tool_call_start", tool_call_id="read")
    child("tool_call_args_delta", tool_call_id="late", tool_name="grep", args='{"q"')
    child("task_status", status="retrying", retry_attempt=2, max_retries=4)
    task = state_to_snapshot(state)["sub_agent_tasks"]["child"]
    assert task["parentToolCallId"] == "parent-call"
    assert [(c["toolCallId"], c["name"], c["args"]) for c in task["toolCalls"]] == [
        ("read", "read_file", '{"path":"a"}'),
        ("late", "grep", '{"q"'),
    ]
    assert (task["status"], task["retryAttempt"], task["maxRetries"]) == ("retrying", 2, 4)
    assert "statusMessage" not in task
    child("request_started")
    task = state_to_snapshot(state)["sub_agent_tasks"]["child"]
    assert task["status"] == "running"
    assert "retryAttempt" not in task and "maxRetries" not in task


@pytest.mark.asyncio
async def test_in_memory_stream_store_expires_only_terminal_sessions() -> None:
    timer = ManualTimer()
    store = InMemoryStreamSessionStore(
        terminal_ttl_seconds=5,
        max_terminal_sessions=10,
        timer=timer,
    )
    active = StreamSessionState(stream_id="active", chat_id="chat-active")
    terminal = StreamSessionState(stream_id="terminal", chat_id="chat-terminal")

    await store.create(active)
    await store.create(terminal)
    await store.mark_terminal(terminal.chat_id)

    timer.advance(6)

    assert await store.load(active.chat_id) is active
    assert await store.load(terminal.chat_id) is None


@pytest.mark.asyncio
async def test_in_memory_stream_store_bounds_terminal_reconnect_snapshots() -> None:
    store = InMemoryStreamSessionStore(
        terminal_ttl_seconds=300,
        max_terminal_sessions=2,
    )
    states = [
        StreamSessionState(stream_id=f"stream-{index}", chat_id=f"chat-{index}")
        for index in range(3)
    ]

    for state in states:
        await store.create(state)
        await store.mark_terminal(state.chat_id)

    assert await store.load("chat-0") is None
    assert await store.load("chat-1") is states[1]
    assert await store.load("chat-2") is states[2]


@pytest.mark.asyncio
async def test_in_memory_stream_store_parallel_chat_lifecycles_are_isolated() -> None:
    store = InMemoryStreamSessionStore()
    chat_a = StreamSessionState(stream_id="stream-a", chat_id="chat-a")
    chat_b = StreamSessionState(stream_id="stream-b", chat_id="chat-b")

    await asyncio.gather(store.create(chat_a), store.create(chat_b))
    chat_a.assistant_content = "only a"
    chat_b.assistant_content = "only b"
    await asyncio.gather(store.save(chat_a), store.save(chat_b))
    await asyncio.gather(store.cancel(chat_a.chat_id), store.mark_terminal(chat_b.chat_id))

    loaded_a, loaded_b = await asyncio.gather(
        store.load(chat_a.chat_id),
        store.load(chat_b.chat_id),
    )
    assert loaded_a is chat_a
    assert loaded_a.status is StreamStatus.error
    assert loaded_a.error == "Cancelled"
    assert loaded_a.assistant_content == "only a"
    assert loaded_b is chat_b
    assert loaded_b.status is StreamStatus.done
    assert loaded_b.error is None
    assert loaded_b.assistant_content == "only b"


def test_pending_deferred_captures_and_clears_all_kinds() -> None:
    state = StreamSessionState(stream_id="s", chat_id="c")

    # approval — captured, status awaiting_client, survives the snapshot
    apply_event(
        state, "approval_request",
        {"request_id": "r1", "tool_calls": [{"tool_call_id": "t1", "tool_name": "write_file"}]},
    )
    assert state.pending_deferred is not None
    assert state.pending_deferred.kind is PendingInteractionKind.approval
    assert state.pending_deferred.request_id == "r1"
    assert state.status is StreamStatus.awaiting_client
    snap = state_to_snapshot(state)
    assert snap["pending_deferred"]["kind"] == "approval"
    # tool_calls is top-level (not nested under payload) so every transport —
    # live event, snapshot, get_chat — exposes it identically to the client.
    assert snap["pending_deferred"]["tool_calls"][0]["tool_call_id"] == "t1"

    # resolved → the next tool_result clears it (regression: never leaks)
    apply_event(state, "tool_result", {"call_id": "t1", "name": "write_file", "output": "ok"})
    assert state.pending_deferred is None
    assert state_to_snapshot(state)["pending_deferred"] is None

    # elicitation — captured with its own kind + status
    apply_event(state, "elicitation_request", {"elicitation_id": "e1", "message": "?"})
    assert state.pending_deferred.kind is PendingInteractionKind.elicitation
    assert state.status is StreamStatus.eliciting
    # terminal event clears it too
    apply_event(state, "done", {})
    assert state.pending_deferred is None


def test_pending_deferred_survives_sibling_tool_results() -> None:
    """With parallel tool calls, a SIBLING tool finishing must not wipe a
    still-pending interaction — only the resolving call's result clears it."""
    state = StreamSessionState(stream_id="s", chat_id="c")

    # A sibling's result does not clear a live elicitation (no call linkage).
    apply_event(state, "elicitation_request", {"elicitation_id": "e1", "message": "?"})
    apply_event(state, "tool_result", {"call_id": "other", "name": "read_file", "output": "x"})
    assert state.pending_deferred is not None, "sibling result wiped a live elicitation"
    apply_event(state, "done", {})
    assert state.pending_deferred is None

    # An approval clears only on ITS tool call's result.
    apply_event(
        state, "approval_request",
        {"request_id": "r1", "tool_calls": [{"tool_call_id": "t-approved", "tool_name": "execute"}]},
    )
    apply_event(state, "tool_result", {"call_id": "unrelated", "name": "read_file", "output": "x"})
    assert state.pending_deferred is not None, "unrelated result wiped a pending approval"
    apply_event(state, "tool_result", {"call_id": "t-approved", "name": "execute", "output": "ok"})
    assert state.pending_deferred is None


def test_stream_session_tracks_compactions_in_snapshot() -> None:
    state = StreamSessionState(stream_id="stream-1", chat_id="chat-1")

    apply_event(
        state,
        "compaction",
        {
            "summary": "Older turns summarized.",
            "tokens_summarized": "42",
            "segment_seq": 2,
            "context_tokens_estimate": 2048,
            "context_window": 32000,
        },
    )

    snapshot = state_to_snapshot(state)
    assert snapshot["compactions"] == [
        {
            "summary": "Older turns summarized.",
            "tokens_summarized": 42,
            "segment_seq": 2,
            "context_tokens_estimate": 2048,
            "context_window": 32000,
        }
    ]


def test_stream_session_tracks_usage_in_snapshot() -> None:
    state = StreamSessionState(stream_id="stream-1", chat_id="chat-1")

    apply_event(
        state,
        "usage",
        {"input_tokens": "1000", "output_tokens": 50, "total_tokens": 1050},
    )

    snapshot = state_to_snapshot(state)
    assert snapshot["last_usage"] == {
        "input_tokens": 1000,
        "output_tokens": 50,
        "total_tokens": 1050,
    }


def test_stream_session_tracks_context_usage_in_snapshot() -> None:
    state = StreamSessionState(stream_id="stream-1", chat_id="chat-1")

    apply_event(
        state,
        "context_usage",
        {"context_tokens_estimate": "2048", "context_window": 32000},
    )

    snapshot = state_to_snapshot(state)
    assert snapshot["last_usage"] is None
    assert snapshot["last_context_usage"] == {
        "context_tokens_estimate": 2048,
        "context_window": 32000,
    }


def test_stream_session_preserves_provider_and_context_usage_separately() -> None:
    state = StreamSessionState(stream_id="stream-1", chat_id="chat-1")

    apply_event(
        state,
        "usage",
        {"input_tokens": "1000", "output_tokens": 50, "total_tokens": 1050},
    )
    apply_event(
        state,
        "compaction_finished",
        {
            "context_tokens_estimate": "512",
            "context_window": 32000,
            "context_fraction": "0.016",
            "compact_threshold": 0.85,
            "will_compact": False,
            "source": "post_turn_history",
        },
    )

    snapshot = state_to_snapshot(state)
    assert snapshot["last_usage"] == {
        "input_tokens": 1000,
        "output_tokens": 50,
        "total_tokens": 1050,
    }
    assert snapshot["last_context_usage"] == {
        "context_tokens_estimate": 512,
        "context_window": 32000,
        "context_fraction": 0.016,
        "compact_threshold": 0.85,
        "will_compact": False,
        "source": "post_turn_history",
    }


def test_stream_session_ignores_zero_context_from_compaction_events() -> None:
    state = StreamSessionState(stream_id="stream-1", chat_id="chat-1")

    apply_event(
        state,
        "context_usage",
        {"context_tokens_estimate": "1255", "context_window": 32000},
    )
    apply_event(
        state,
        "compaction_finished",
        {"context_tokens_estimate": 0, "context_window": 32000},
    )

    snapshot = state_to_snapshot(state)
    assert snapshot["last_context_usage"] == {
        "context_tokens_estimate": 1255,
        "context_window": 32000,
    }


def test_stream_session_ignores_zero_live_context_over_active_context() -> None:
    state = StreamSessionState(stream_id="stream-1", chat_id="chat-1")

    apply_event(
        state,
        "context_usage",
        {"context_tokens_estimate": "1255", "context_window": 32000},
    )
    apply_event(
        state,
        "context_usage",
        {
            "context_tokens_estimate": 0,
            "context_window": 32000,
            "source": "pydantic_summarization",
        },
    )

    snapshot = state_to_snapshot(state)
    assert snapshot["last_context_usage"] == {
        "context_tokens_estimate": 1255,
        "context_window": 32000,
    }


@pytest.mark.asyncio
async def test_file_stream_store_marks_stale_active_stream_interrupted(tmp_path) -> None:
    state = StreamSessionState(
        stream_id="stream-1",
        chat_id="chat-1",
        assistant_content="partial output",
        created_at=1,
    )
    state.compactions.append({"summary": "Compacted.", "segment_seq": 1})

    writer = FileStreamSessionStore(tmp_path)
    await writer.create(state)

    reader = FileStreamSessionStore(tmp_path)
    loaded = await reader.load("chat-1")

    assert loaded is not None
    assert loaded.status == StreamStatus.error
    assert loaded.error == FileStreamSessionStore.INTERRUPTED_ERROR
    assert loaded.assistant_content == "partial output"
    assert loaded.compactions == [{"summary": "Compacted.", "segment_seq": 1}]


def test_model_switch_countdown_survives_snapshot_and_processing_heartbeat():
    state = StreamSessionState(chat_id="fallback")
    apply_event(state, "status", {
        "status": "switching_model", "message": "Switching models",
        "from_model": "cairnly-coding", "to_model": "cairnly-work", "wait_seconds": 3,
    })
    apply_event(state, "status", {"status": "processing"})
    snapshot = state_to_snapshot(state)
    assert snapshot["recovery_status"]["to_model"] == "cairnly-work"
    assert snapshot["recovery_status"]["wait_seconds"] == 3
    apply_event(state, "text_delta", {"text": "Recovered"})
    assert state_to_snapshot(state)["recovery_status"] is None


def test_completed_model_switch_survives_snapshot_without_repeating_countdown():
    state = StreamSessionState(chat_id='switch')
    event = {'status':'model_switched','switch_id':'switch-1','from_model':'cairnly-coding','to_model':'cairnly-work','message':'Switched model to cairnly-work'}
    apply_event(state, 'status', event)
    apply_event(state, 'status', event)
    apply_event(state, 'text_delta', {'text':'Continuing'})
    snapshot = state_to_snapshot(state)
    assert len(snapshot['model_switches']) == 1
    assert snapshot['model_switches'][0]['to_model'] == 'cairnly-work'
    assert snapshot['recovery_status'] is None


def test_auto_review_snapshot_tracks_concurrent_reviews_and_clears_on_done():
    state = StreamSessionState(chat_id="reviews")
    for review_id in ("one", "two"):
        apply_event(state, "auto_review", {"review_id": review_id, "phase": "started", "tool_name": "execute"})
    apply_event(state, "auto_review", {"review_id": "one", "phase": "finished"})
    assert state_to_snapshot(state)["active_auto_reviews"] == {"two": "execute"}
    apply_event(state, "done", {})
    assert state_to_snapshot(state)["active_auto_reviews"] == {}


def test_a_second_turn_in_one_stream_starts_a_fresh_snapshot() -> None:
    """Goal mode runs several turns in one stream. The first turn's committed
    parts spell text as `text`; a delta appended to them raised KeyError and
    the server closed the stream mid-run."""

    state = StreamSessionState(stream_id="s1", chat_id="c1", submission_id="sub")
    apply_event(state, "prompt_committed", {"submission_id": "sub", "user_message_id": "u1"})
    apply_event(state, "text_delta", {"text": "Round 1."})
    apply_event(state, "committed_message", {"message": {
        "content": "Round 1.", "content_parts": [{"type": "text", "text": "Round 1."}],
    }})

    apply_event(state, "prompt_committed", {"submission_id": "sub", "user_message_id": "u2"})
    apply_event(state, "text_delta", {"text": "Round 2."})

    assert state.user_message_id == "u2"
    assert state.assistant_content == "Round 2."
    assert state.assistant_parts == [{"type": "text", "content": "Round 2."}]


def test_a_delta_after_committed_parts_never_raises() -> None:
    state = StreamSessionState(stream_id="s1", chat_id="c1")
    apply_event(state, "committed_message", {"message": {
        "content": "x", "content_parts": [{"type": "text", "text": "x"}, {"type": "reasoning", "text": "r"}],
    }})

    apply_event(state, "reasoning_delta", {"text": "more"})
    apply_event(state, "text_delta", {"text": "y"})

    assert state.assistant_parts[-2:] == [
        {"type": "reasoning", "content": "more"},
        {"type": "text", "content": "y"},
    ]


def test_a_runtime_events_goal_survives_the_wire_and_leaves_digests_alone() -> None:
    """Goal mode's Resume turn travels as a PromptMessage, so the round it
    starts has to survive validation -- while a wakeup's digest, computed
    before the field existed, must not change."""

    import hashlib
    import json

    from cairnly_sdk.client.ws_protocol import PromptMessage

    goal = {"round": 1, "max_rounds": 24, "step": "resume", "instruction": "two tests fail"}
    resumed = PromptMessage(chat_id="c1", prompt="<runtime_context/>", runtime_event={
        "kind": "goal", "event_id": "goal_1", "summary": "Goal resumed", "goal": goal,
    })
    assert resumed.runtime_event is not None and resumed.runtime_event.goal == goal

    wakeup = PromptMessage(chat_id="c1", prompt="<runtime_context/>", runtime_event={
        "kind": "task_notification", "event_id": "wake_1", "summary": "Task done",
    })
    legacy = wakeup.model_dump(mode="json", exclude={"submission_id", "enqueue", "queue_id"})
    legacy["runtime_event"].pop("goal")
    expected = hashlib.sha256(json.dumps(
        legacy, ensure_ascii=False, separators=(",", ":"), sort_keys=True,
    ).encode("utf-8")).hexdigest()
    assert wakeup.submission_payload_hash() == expected


@pytest.mark.parametrize(
    "part",
    [
        # As a live event carries it.
        {"type": "tool_call", "id": "call-1", "state": "running"},
        # As a persisted turn carries it, after a reset or a committed message.
        {"type": "tool-call", "toolCallId": "call-1", "state": "running"},
        # And the two spellings crossed, which either side may produce.
        {"type": "tool-call", "id": "call-1", "state": "running"},
        {"type": "tool_call", "toolCallId": "call-1", "state": "running"},
    ],
)
def test_a_tool_call_part_is_recognised_in_either_spelling(part):
    """An elicitation's owner has to be findable in both part shapes.

    The live stream spells it `tool_call`/`id` and a persisted turn spells it
    `tool-call`/`toolCallId`. Keying on one of them left a form with no owner
    after any `model_request_reset` or `committed_message`, and then neither
    the clearing nor the status guard could act -- which is how a stale
    `eliciting` status survived the turn that owned it (#357).
    """

    from cairnly_sdk.client.session import _is_tool_call_part, _part_call_id

    assert _is_tool_call_part(part) is True
    assert _part_call_id(part) == "call-1"


def test_a_part_that_is_not_a_tool_call_owns_nothing():
    from cairnly_sdk.client.session import _is_tool_call_part

    assert _is_tool_call_part({"type": "text", "id": "x"}) is False
    assert _is_tool_call_part({"id": "x"}) is False


@pytest.mark.parametrize(
    ("parts", "answered"),
    [
        # A live stream: the owners carry a state, and it is read.
        (
            [
                {"type": "tool_call", "id": "call-1", "state": "running"},
                {"type": "tool_call", "id": "call-2", "state": "running"},
            ],
            False,
        ),
        (
            [
                {"type": "tool_call", "id": "call-1", "state": "completed"},
                {"type": "tool_call", "id": "call-2", "state": "running"},
            ],
            False,
        ),
        (
            [
                {"type": "tool_call", "id": "call-1", "state": "completed"},
                {"type": "tool_call", "id": "call-2", "state": "completed"},
            ],
            True,
        ),
        # After a reset or a committed message: the persisted shape, with no
        # state on any part.
        (
            [
                {"type": "tool-call", "toolCallId": "call-1"},
                {"type": "tool-call", "toolCallId": "call-2"},
            ],
            False,
        ),
        # One restored part still marked running is enough to read the rest.
        (
            [
                {"type": "tool-call", "toolCallId": "call-1"},
                {"type": "tool-call", "toolCallId": "call-2", "state": "running"},
            ],
            False,
        ),
        # And the parts replaced by nothing at all.
        ([], False),
    ],
)
def test_a_reset_does_not_let_a_sibling_answer_a_live_form(parts, answered):
    """A missing state is lost information, not a finished call.

    The owners are found in either spelling, but a part restored from a
    committed message carries no `state`, so "none of them is running" came
    back true of a form whose tools were still going. The first sibling
    result then cleared a form the user was still looking at.

    A form held too long is recoverable -- a terminal event clears it, which
    is what already happens to one raised with nothing in flight. A form
    dropped while it is on screen is not.
    """

    from cairnly_sdk.client.session import (
        PendingInteraction,
        PendingInteractionKind,
        StreamSessionState,
        _elicitation_is_answered,
    )

    state = StreamSessionState(chat_id="c1")
    state.assistant_parts = list(parts)
    state.pending_deferred = PendingInteraction(
        kind=PendingInteractionKind.elicitation,
        tool_calls=[
            {"tool_call_id": "call-1", "tool_name": "a"},
            {"tool_call_id": "call-2", "tool_name": "b"},
        ],
    )

    assert _elicitation_is_answered(state, "call-1") is answered


def test_a_siblings_result_never_overwrites_a_pending_interaction(
) -> None:
    """One question, one answer, for every kind of interaction.

    The status hold used to be decided by kind. An approval always held; a
    form held only when it named the calls in flight when it was raised. So a
    form raised with nothing in flight -- `tool_calls == []` -- let the next
    sibling's result overwrite the status with `streaming` while
    `pending_deferred` still named the form, and that pair is what
    `_can_resume_after_restart` reads to decide whether a stream a dead
    process left behind is still answerable.

    Both kinds now answer "is anything pending", which is also what the
    `model_request_reset` branch asks.
    """

    for event, payload in (
        ("approval_request", {"request_id": "r1", "tool_calls": []}),
        ("elicitation_request", {"elicitation_id": "e1", "message": "pick one"}),
    ):
        state = StreamSessionState(stream_id="s", chat_id="c")
        apply_event(state, event, payload)
        assert state.pending_deferred is not None
        assert state.pending_deferred.tool_calls == []

        apply_event(state, "tool_call", {"call_id": "sibling", "name": "bash"})
        before = state.status
        apply_event(state, "tool_result", {"call_id": "sibling", "output": "ok"})

        assert state.status is not StreamStatus.streaming, event
        assert state.status is before, event
        assert state.pending_deferred is not None, event


def test_an_interaction_no_result_can_resolve_is_cleared_by_the_terminal_event(
) -> None:
    """Holding the status pins nothing, which is what makes the hold safe.

    An approval naming no tool call cannot be cleared by any result -- the
    clearing block matches a result's `call_id` against the calls the
    interaction named, and an empty list matches nothing. `done` and `error`
    clear unconditionally, and they always arrive.
    """

    for terminal in ("done", "error"):
        state = StreamSessionState(stream_id="s", chat_id="c")
        apply_event(state, "approval_request", {"request_id": "r1", "tool_calls": []})
        assert state.status is StreamStatus.awaiting_client

        apply_event(state, terminal, {})

        assert state.pending_deferred is None, terminal
